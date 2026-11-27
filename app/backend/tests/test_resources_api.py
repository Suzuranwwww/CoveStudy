"""Phase 3 · 学习舱资料库全链路隔离测试（工单 `T3.1a`）。

隔离铁律（红线 `T-05`）：所有媒体、字幕与 PDF 全部现场生成在 `tmp_path`，
数据库由 `conftest.isolated_db` 指向临时库，**绝不触碰真实 `data/ai_study.db` 与真实媒体目录**。

覆盖范围：
1. 视频 / PDF / 网页登记、重复路径去重、非法后缀 / 不存在文件 / 非法协议拦截、同目录字幕自动发现；
2. `Range` 分片严格返回 `206` + `Content-Range`，网页资料 400，原文件移走后 404 中文提示；
3. `.srt` → `text/vtt` 实时转换（`WEBVTT` 头 + 小数点时间戳）；
4. 字幕时间窗抽取与硬截断、无字幕安全返回、PDF 文本页 / 扫描页 / 文件缺失三种分支；
5. 断点进度保存、时间戳与页码笔记 CRUD 及自动锚点标签；
6. 删除保护双断言（删目标只解绑、删资料不删磁盘原文件）；
7. 数据导出包含两张新表且零明文密钥。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

# 4KB 假视频字节（真实内容无关，只用于精确比对 Range 分片边界）
VIDEO_BYTES = bytes(range(256)) * 16

SRT_TEXT = """1
00:00:10,000 --> 00:00:13,500
这几分钟我们讲洛必达法则的三个前提条件

2
00:01:02,340 --> 00:01:05,120
第一个前提是分子分母同时趋于零

3
00:05:00,000 --> 00:05:04,000
第二个前提是在去心邻域内可导
"""


# --------------------------------------------------------------------------------------
# 一、现场生成测试素材（全部落在 tmp_path）
# --------------------------------------------------------------------------------------

def _write_video(tmp_path: Path, name: str = "lesson.mp4", payload: bytes = VIDEO_BYTES) -> Path:
    """写一个假视频文件（只校验字节与分片，不依赖真实编码器）。"""
    path = tmp_path / name
    path.write_bytes(payload)
    return path


def _write_srt(tmp_path: Path, name: str = "lesson.srt", text: str = SRT_TEXT) -> Path:
    """写一份真实 `.srt` 字幕（UTF-8 + 逗号时间戳）。"""
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return path


def _ts(seconds: float) -> str:
    """把秒数格式化为 SRT 时间戳 `HH:MM:SS,mmm`。"""
    total_ms = int(round(seconds * 1000))
    hours, remainder = divmod(total_ms, 3_600_000)
    mins, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def _write_long_srt(tmp_path: Path, count: int = 80, step: float = 5.0, name: str = "long.srt") -> Path:
    """写一份 80 句的长字幕，用于验证「最多 60 条」与「≤ 1800 字」两条硬约束。"""
    blocks: list[str] = []
    for index in range(count):
        start = index * step
        blocks.append(str(index + 1))
        blocks.append(f"{_ts(start)} --> {_ts(start + step - 0.5)}")
        blocks.append("这是一句用于验证上下文硬截断的长字幕，包含足够多的文字以触发截断逻辑。" * 2)
        blocks.append("")
    path = tmp_path / name
    path.write_text("\n".join(blocks), encoding="utf-8")
    return path


def _add_text_page(writer: PdfWriter, text: str) -> None:
    """向 PDF 追加一页真实可抽取的文本页（Helvetica 标准字体 + 内容流）。"""
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject()
    font[NameObject("/Type")] = NameObject("/Font")
    font[NameObject("/Subtype")] = NameObject("/Type1")
    font[NameObject("/BaseFont")] = NameObject("/Helvetica")
    font_ref = writer._add_object(font)
    resources = DictionaryObject()
    fonts = DictionaryObject()
    fonts[NameObject("/F1")] = font_ref
    resources[NameObject("/Font")] = fonts
    page[NameObject("/Resources")] = resources
    stream = DecodedStreamObject()
    stream.set_data(f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1"))
    page[NameObject("/Contents")] = writer._add_object(stream)


def _write_pdf(tmp_path: Path, pages: list[str | None]) -> Path:
    """生成多页 PDF：字符串为文本页，`None` 为纯空白页（模拟扫描件）。"""
    writer = PdfWriter()
    for item in pages:
        if item is None:
            writer.add_blank_page(width=612, height=792)
        else:
            _add_text_page(writer, item)
    path = tmp_path / "book.pdf"
    with open(path, "wb") as handle:
        writer.write(handle)
    return path


# --------------------------------------------------------------------------------------
# 二、资料登记：白名单校验、标题推导与去重
# --------------------------------------------------------------------------------------

def test_create_video_auto_discovers_sibling_subtitle(client, tmp_path):
    """视频登记应自动发现同目录 `.srt`，标题取去后缀文件名。"""
    video = _write_video(tmp_path)
    subtitle = _write_srt(tmp_path)

    resp = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video)})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["title"] == "lesson"
    assert data["resource_type"] == "video"
    assert Path(data["source_path"]).resolve() == video.resolve()
    assert Path(data["subtitle_path"]).resolve() == subtitle.resolve()
    assert data["has_subtitle"] is True
    assert data["file_exists"] is True
    assert data["note_count"] == 0


def test_create_video_rejects_unsupported_suffix_and_missing_file(client, tmp_path):
    """非法后缀与不存在的文件都必须返回 400 通俗中文提示。"""
    bogus = tmp_path / "note.txt"
    bogus.write_text("not a video", encoding="utf-8")

    bad_suffix = client.post("/api/resources", json={"resource_type": "video", "source_path": str(bogus)})
    assert bad_suffix.status_code == 400
    assert "暂不支持" in bad_suffix.json()["detail"]

    missing = client.post("/api/resources", json={"resource_type": "video", "source_path": str(tmp_path / "none.mp4")})
    assert missing.status_code == 400
    assert "未找到" in missing.json()["detail"]


def test_create_pdf_reads_total_pages_and_starts_at_page_one(client, tmp_path):
    """PDF 登记应用 pypdf 读出总页数，初始进度为第 1 页。"""
    pdf = _write_pdf(tmp_path, ["Page one about linear algebra", None, "Page three about eigenvalues"])

    resp = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(pdf)})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["title"] == "book"
    assert data["total_value"] == 3.0
    assert data["progress_value"] == 1.0
    assert data["subtitle_path"] == ""
    assert data["file_exists"] is True

    missing = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(tmp_path / "no.pdf")})
    assert missing.status_code == 400


def test_create_web_rejects_dangerous_protocol(client):
    """网页资料只接受 http(s)，必须拦截 `javascript:` / `file:` 等协议。"""
    ok = client.post("/api/resources", json={"resource_type": "web", "source_path": "https://example.com/course/1"})
    assert ok.status_code == 200
    assert ok.json()["title"] == "example.com"
    assert ok.json()["file_exists"] is True

    for bad_url in ("javascript:alert(1)", "file:///tmp/secret.txt", "ftp://example.com/a"):
        bad = client.post("/api/resources", json={"resource_type": "web", "source_path": bad_url})
        assert bad.status_code == 400, bad_url
        assert "http" in bad.json()["detail"]


def test_create_resource_with_unknown_goal_returns_404(client, tmp_path):
    """关联不存在的学习目标必须 404 中文提示。"""
    video = _write_video(tmp_path)
    resp = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(video), "goal_id": 9999},
    )
    assert resp.status_code == 404
    assert "学习目标不存在" in resp.json()["detail"]


def test_duplicate_source_is_upserted_not_duplicated(client, db, tmp_path):
    """相同路径重复登记应刷新最近打开时间并同步新字段，绝不产生两份。"""
    goal_id = db.create_goal("2026 考研数学")
    video = _write_video(tmp_path)
    subtitle = _write_srt(tmp_path)

    first = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video), "title": "旧标题"})
    assert first.status_code == 200
    resource_id = first.json()["id"]

    second = client.post(
        "/api/resources",
        json={
            "resource_type": "video",
            "source_path": str(video),
            "title": "第 03 讲 · 洛必达法则",
            "goal_id": goal_id,
            "subtitle_path": str(subtitle),
        },
    )
    assert second.status_code == 200, second.text
    data = second.json()
    assert data["id"] == resource_id
    assert data["title"] == "第 03 讲 · 洛必达法则"
    assert data["goal_id"] == goal_id
    assert data["goal_title"] == "2026 考研数学"
    assert data["goal_color"] == db.DEFAULT_GOAL_COLOR
    assert len(client.get("/api/resources").json()) == 1


def test_list_resources_filters_by_type_and_goal(client, db, tmp_path):
    """列表接口支持按资料类型与学习目标过滤。"""
    goal_id = db.create_goal("雅思听力")
    video = _write_video(tmp_path)
    pdf = _write_pdf(tmp_path, ["Listening transcript page"])

    client.post("/api/resources", json={"resource_type": "video", "source_path": str(video), "goal_id": goal_id})
    client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(pdf)})

    assert len(client.get("/api/resources").json()) == 2
    assert len(client.get("/api/resources", params={"resource_type": "pdf"}).json()) == 1
    only_goal = client.get("/api/resources", params={"goal_id": goal_id}).json()
    assert len(only_goal) == 1 and only_goal[0]["resource_type"] == "video"


# --------------------------------------------------------------------------------------
# 三、HTTP 206 流式播放与 WebVTT 字幕
# --------------------------------------------------------------------------------------

def test_stream_returns_206_for_range_request(client, tmp_path):
    """`Range: bytes=0-1023` 必须严格返回 206，且 Content-Range 与字节内容精确一致。"""
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    resp = client.get(f"/api/resources/{resource_id}/stream", headers={"Range": "bytes=0-1023"})
    assert resp.status_code == 206
    assert resp.headers["content-range"] == f"bytes 0-1023/{len(VIDEO_BYTES)}"
    assert resp.headers["accept-ranges"] == "bytes"
    assert resp.headers["content-type"].startswith("video/mp4")
    assert resp.content == VIDEO_BYTES[:1024]

    # 未带 Range 时完整返回 200，证明进度条首帧与拖动都可用
    full = client.get(f"/api/resources/{resource_id}/stream")
    assert full.status_code == 200
    assert full.content == VIDEO_BYTES


def test_stream_rejects_web_resource_and_missing_file(client, tmp_path):
    """网页资料返 400；原文件被移走后返 404 中文提示。"""
    web_id = client.post(
        "/api/resources", json={"resource_type": "web", "source_path": "https://example.com/lesson"}
    ).json()["id"]
    web_resp = client.get(f"/api/resources/{web_id}/stream")
    assert web_resp.status_code == 400
    assert "浏览器" in web_resp.json()["detail"]

    video = _write_video(tmp_path, name="movable.mp4")
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]
    video.unlink()

    missing = client.get(f"/api/resources/{resource_id}/stream")
    assert missing.status_code == 404
    assert "原文件未找到" in missing.json()["detail"]


def test_subtitle_is_converted_to_webvtt(client, tmp_path):
    """`.srt` 必须在内存中转为标准 WebVTT：有头部、时间戳用小数点。"""
    video = _write_video(tmp_path)
    _write_srt(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    resp = client.get(f"/api/resources/{resource_id}/subtitle")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/vtt")
    body = resp.text
    assert body.startswith("WEBVTT")
    assert "00:00:10.000 --> 00:00:13.500" in body
    assert "00:00:10,000" not in body
    assert "这几分钟我们讲洛必达法则的三个前提条件" in body
    # SRT 序号行不应出现在 WebVTT 中
    assert not re.search(r"^(1|2|3)\s*$", body, flags=re.MULTILINE)


def test_subtitle_missing_returns_404(client, tmp_path):
    """无外挂字幕的视频请求字幕接口应返 404 中文提示，而不是 500。"""
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    resp = client.get(f"/api/resources/{resource_id}/subtitle")
    assert resp.status_code == 404
    assert "字幕" in resp.json()["detail"]


# --------------------------------------------------------------------------------------
# 四、0 Token 上下文抽取
# --------------------------------------------------------------------------------------

def test_context_video_extracts_window_segments(client, tmp_path):
    """时间窗应筛出相交字幕，返回带时间标签的结构化片段。"""
    video = _write_video(tmp_path)
    _write_srt(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    resp = client.get(f"/api/resources/{resource_id}/context", params={"at": 12, "window": 90})
    assert resp.status_code == 200
    data = resp.json()
    assert data["has_text"] is True
    assert data["is_scanned_hint"] is False
    assert data["page"] is None and data["total_pages"] is None
    assert data["at"] == 12.0
    labels = [item["label"] for item in data["segments"]]
    assert labels == ["00:10", "01:02"]
    assert "外挂字幕" in data["source_label"]
    assert "共 2 句" in data["source_label"]


def test_context_video_truncates_segments_and_text(client, tmp_path):
    """字幕超过 60 条时最多返回 60 条，纯文本硬控 ≤ 1800 字。"""
    video = _write_video(tmp_path)
    _write_long_srt(tmp_path, count=80, name="lesson.srt")
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    data = client.get(f"/api/resources/{resource_id}/context", params={"at": 100, "window": 300}).json()
    assert len(data["segments"]) == 60
    assert len(data["text"]) <= 1800
    assert data["has_text"] is True


def test_context_video_without_subtitle_is_safe(client, tmp_path):
    """无字幕时正常返回 `has_text=False`，绝不报错。"""
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]

    resp = client.get(f"/api/resources/{resource_id}/context", params={"at": 30})
    assert resp.status_code == 200
    data = resp.json()
    assert data["has_text"] is False
    assert data["text"] == ""
    assert data["segments"] == []


def test_context_pdf_text_page_and_scanned_page(client, tmp_path):
    """PDF 文本页正常抽取并标注邻页；空白扫描页必须置 `is_scanned_hint=True`。"""
    pdf = _write_pdf(
        tmp_path,
        [
            "Page one linear algebra basics for eigenvalue decomposition",
            "Page two eigenvalue decomposition details and matrix diagonalization",
            None,
        ],
    )
    resource_id = client.post(
        "/api/resources", json={"resource_type": "pdf", "source_path": str(pdf)}
    ).json()["id"]

    text_page = client.get(f"/api/resources/{resource_id}/context", params={"at": 2, "window": 1}).json()
    assert text_page["has_text"] is True
    assert text_page["is_scanned_hint"] is False
    assert text_page["page"] == 2 and text_page["total_pages"] == 3
    assert "Page two eigenvalue decomposition details" in text_page["text"]
    assert "[第 1 页]" in text_page["text"]

    scanned = client.get(f"/api/resources/{resource_id}/context", params={"at": 3, "window": 0}).json()
    assert scanned["is_scanned_hint"] is True
    assert scanned["has_text"] is False
    assert scanned["page"] == 3
    assert "扫描" in scanned["source_label"]

    # 页码越界必须钳位到 1..total_pages
    clamped = client.get(f"/api/resources/{resource_id}/context", params={"at": 99, "window": 0}).json()
    assert clamped["page"] == 3


def test_context_pdf_missing_file_degrades_gracefully(client, tmp_path):
    """PDF 原文件被移走后必须优雅降级，绝不抛 500。"""
    pdf = _write_pdf(tmp_path, ["Some text page for degrade test"])
    resource_id = client.post(
        "/api/resources", json={"resource_type": "pdf", "source_path": str(pdf)}
    ).json()["id"]
    pdf.unlink()

    resp = client.get(f"/api/resources/{resource_id}/context", params={"at": 1})
    assert resp.status_code == 200
    data = resp.json()
    assert data["has_text"] is False
    assert data["is_scanned_hint"] is True
    assert "未找到" in data["source_label"]


def test_context_unknown_resource_returns_404(client):
    """不存在的资料 id 必须 404 中文提示。"""
    resp = client.get("/api/resources/424242/context")
    assert resp.status_code == 404


# --------------------------------------------------------------------------------------
# 五、断点进度与笔记 CRUD
# --------------------------------------------------------------------------------------

def test_progress_save_updates_value_and_timestamp(client, tmp_path):
    """断点保存只改进度与总时长，不动标题与目标归属。"""
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video), "title": "第一讲"}
    ).json()["id"]

    resp = client.put(f"/api/resources/{resource_id}/progress", json={"progress_value": 872.5, "total_value": 2700})
    assert resp.status_code == 200
    data = resp.json()
    assert data["progress_value"] == 872.5
    assert data["total_value"] == 2700.0
    assert data["title"] == "第一讲"
    assert data["last_opened_at"]

    assert client.put("/api/resources/9999/progress", json={"progress_value": 1}).status_code == 404


def test_notes_crud_and_auto_anchor_labels(client, db, tmp_path):
    """时间戳/页码笔记 CRUD，标签为空时后端自动格式化，锚点变动自动重算。"""
    goal_id = db.create_goal("线代强化")
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(video), "goal_id": goal_id},
    ).json()["id"]

    time_note = client.post(
        f"/api/resources/{resource_id}/notes",
        json={"content": "洛必达三个前提", "anchor_value": 872.5},
    )
    assert time_note.status_code == 200, time_note.text
    time_data = time_note.json()
    assert time_data["anchor_type"] == "time"
    assert time_data["anchor_label"] == "14:33"
    assert time_data["goal_id"] == goal_id

    page_note = client.post(
        f"/api/resources/{resource_id}/notes",
        json={"content": "第 12 页公式有坑", "anchor_type": "page", "anchor_value": 12},
    )
    assert page_note.status_code == 200
    assert page_note.json()["anchor_label"] == "第 12 页"

    listed = client.get(f"/api/resources/{resource_id}/notes").json()
    assert [item["id"] for item in listed] == [page_note.json()["id"], time_data["id"]]

    # 锚点变动且未显式给标签 → 自动升级为 HH:MM:SS
    updated = client.put(f"/api/notes/{time_data['id']}", json={"anchor_value": 3725, "content": "改到 1 小时后"})
    assert updated.status_code == 200
    assert updated.json()["anchor_label"] == "01:02:05"
    assert updated.json()["content"] == "改到 1 小时后"

    assert client.delete(f"/api/notes/{page_note.json()['id']}").status_code == 200
    assert client.get(f"/api/resources/{resource_id}/notes").json()[0]["id"] == time_data["id"]
    assert client.delete(f"/api/notes/{page_note.json()['id']}").status_code == 404


def test_notes_require_existing_resource(client):
    """资料不存在时笔记接口必须 404，而不是写入孤儿数据。"""
    assert client.get("/api/resources/8888/notes").status_code == 404
    assert client.post("/api/resources/8888/notes", json={"content": "孤儿笔记"}).status_code == 404


# --------------------------------------------------------------------------------------
# 六、删除保护双断言
# --------------------------------------------------------------------------------------

def test_delete_goal_unbinds_but_keeps_resource_and_notes(client, db, tmp_path):
    """删目标后资料与笔记必须仍在、`goal_id` 变 None，磁盘原文件完好。"""
    goal_id = db.create_goal("2026 考研数学")
    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(video), "goal_id": goal_id},
    ).json()["id"]
    note_id = client.post(
        f"/api/resources/{resource_id}/notes",
        json={"content": "删目标也不能丢笔记", "anchor_value": 60},
    ).json()["id"]

    assert client.delete(f"/api/goals/{goal_id}").status_code == 200

    detail = client.get(f"/api/resources/{resource_id}")
    assert detail.status_code == 200
    assert detail.json()["goal_id"] is None
    assert detail.json()["goal_title"] == ""

    notes = client.get(f"/api/resources/{resource_id}/notes").json()
    assert len(notes) == 1
    assert notes[0]["id"] == note_id
    assert notes[0]["goal_id"] is None
    assert video.is_file()


def test_delete_resource_clears_db_but_keeps_original_file(client, db, tmp_path):
    """删资料只清数据库记录与笔记，磁盘上的原始视频 / 字幕必须 100% 完好。"""
    video = _write_video(tmp_path)
    subtitle = _write_srt(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video)}
    ).json()["id"]
    client.post(f"/api/resources/{resource_id}/notes", json={"content": "待删除资料的笔记"})

    resp = client.delete(f"/api/resources/{resource_id}")
    assert resp.status_code == 200
    assert resp.json() == {"deleted": True, "id": resource_id}

    assert client.get(f"/api/resources/{resource_id}").status_code == 404
    assert client.get(f"/api/resources/{resource_id}/notes").status_code == 404
    assert db.get_all_resources() == []
    assert db.get_all_resource_notes() == []
    assert video.is_file() and video.read_bytes() == VIDEO_BYTES
    assert subtitle.is_file()


# --------------------------------------------------------------------------------------
# 七、局部更新与数据导出
# --------------------------------------------------------------------------------------

def test_update_resource_supports_unbind_clear_and_relocate(client, db, tmp_path):
    """`goal_id: null` 解绑、`subtitle_path: ""` 清除字幕、`source_path` 重定位重新校验。"""
    goal_id = db.create_goal("概率论")
    video = _write_video(tmp_path)
    _write_srt(tmp_path)
    resource_id = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(video), "goal_id": goal_id},
    ).json()["id"]

    unbound = client.put(f"/api/resources/{resource_id}", json={"goal_id": None, "subtitle_path": ""})
    assert unbound.status_code == 200
    assert unbound.json()["goal_id"] is None
    assert unbound.json()["subtitle_path"] == ""
    assert unbound.json()["has_subtitle"] is False

    moved_dir = tmp_path / "moved"
    moved_dir.mkdir()
    moved = moved_dir / "lesson-moved.mp4"
    moved.write_bytes(VIDEO_BYTES)
    relocated = client.put(f"/api/resources/{resource_id}", json={"source_path": str(moved)})
    assert relocated.status_code == 200
    assert Path(relocated.json()["source_path"]).resolve() == moved.resolve()
    assert relocated.json()["file_exists"] is True

    bad_relocate = client.put(f"/api/resources/{resource_id}", json={"source_path": str(moved_dir / "ghost.mp4")})
    assert bad_relocate.status_code == 400
    assert "未找到" in bad_relocate.json()["detail"]


def test_export_includes_study_resources_and_notes(client, tmp_path):
    """数据导出必须包含两张新表，且继续零明文 `api_key`。"""
    secret = "sk-should-never-leak-123456"
    client.put(
        "/api/settings",
        json={"llm": {"profiles": [{"id": "p1", "name": "测试配置", "model": "deepseek-chat", "api_key": secret}]}},
    )

    video = _write_video(tmp_path)
    resource_id = client.post(
        "/api/resources", json={"resource_type": "video", "source_path": str(video), "title": "导出用视频"}
    ).json()["id"]
    client.post(f"/api/resources/{resource_id}/notes", json={"content": "导出用笔记", "anchor_value": 30})

    resp = client.get("/api/data/export")
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["study_resources"][0]["title"] == "导出用视频"
    assert payload["resource_notes"][0]["content"] == "导出用笔记"
    dumped = resp.text
    assert secret not in dumped
    assert re.search(r'"api_key"\s*:\s*"[^"]+"', dumped) is None


@pytest.mark.parametrize("bad_payload", [
    {"resource_type": "video"},
    {"resource_type": "video", "source_path": ""},
])
def test_create_payload_validation_returns_chinese_422(client, bad_payload):
    """缺失必填项时返回中文 422 提示（红线：绝不裸抛英文堆栈）。"""
    resp = client.post("/api/resources", json=bad_payload)
    assert resp.status_code == 422
    assert "参数校验未通过" in resp.json()["detail"]


# --------------------------------------------------------------------------------------
# 八、T3.1c 配套讲义绑定、全篇总结缓存、删资料联动清理与 PDF 区间 0 Token 抽取
# --------------------------------------------------------------------------------------

def test_handout_bind_query_unbind_and_validation(client, tmp_path):
    """视频绑定/切换/解绑配套 PDF 讲义全链路，以及非法类型/不存在目标的中文错误拦截。"""
    video = _write_video(tmp_path, name="calc_01.mp4")
    pdf1 = _write_pdf(tmp_path, ["Handout one calculus fundamentals and limits"])
    pdf2_path = tmp_path / "book2.pdf"
    writer = PdfWriter()
    _add_text_page(writer, "Handout two Taylor expansion formulas and remainder")
    with open(pdf2_path, "wb") as handle:
        writer.write(handle)

    vid_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video)}).json()["id"]
    pdf1_id = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(pdf1)}).json()["id"]
    pdf2_id = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(pdf2_path)}).json()["id"]

    # 1. 初始未绑定
    empty = client.get(f"/api/resources/{vid_id}/handout")
    assert empty.status_code == 200
    assert empty.json() == {"resource_id": vid_id, "handout_id": None, "handout": None}

    # 2. 绑定 PDF 1 并回查
    bound1 = client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": pdf1_id})
    assert bound1.status_code == 200, bound1.text
    assert bound1.json()["handout_id"] == pdf1_id
    assert bound1.json()["handout"]["id"] == pdf1_id
    assert bound1.json()["handout"]["resource_type"] == "pdf"

    queried = client.get(f"/api/resources/{vid_id}/handout")
    assert queried.status_code == 200
    assert queried.json()["handout_id"] == pdf1_id

    # 3. 切换绑定为 PDF 2，再传 null 解绑
    bound2 = client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": pdf2_id})
    assert bound2.status_code == 200
    assert bound2.json()["handout_id"] == pdf2_id

    unbound = client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": None})
    assert unbound.status_code == 200
    assert unbound.json()["handout_id"] is None
    assert unbound.json()["handout"] is None

    # 4. 非法校验：主资料不是 video（400）、目标不是 pdf（400）、目标不存在（404）、主资料不存在（404）
    assert client.put(f"/api/resources/{pdf1_id}/handout", json={"handout_id": pdf2_id}).status_code == 400
    assert client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": vid_id}).status_code == 400
    video2 = _write_video(tmp_path, name="calc_02.mp4")
    vid2_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video2)}).json()["id"]
    assert client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": vid2_id}).status_code == 400
    assert client.put(f"/api/resources/{vid_id}/handout", json={"handout_id": 99999}).status_code == 404
    assert client.get("/api/resources/99999/handout").status_code == 404


def test_delete_resource_cleans_handout_bindings_and_summary_cache(client, db, tmp_path):
    """删除视频或配套 PDF 均联动清理 `cabin.handout_bindings` 与 `cabin.summary.<id>`，绝不留孤儿数据。"""
    from app.backend.services import resource_service

    v1 = _write_video(tmp_path, name="v1.mp4")
    v2 = _write_video(tmp_path, name="v2.mp4")
    p1 = _write_pdf(tmp_path, ["Handout one text content for binding cleanup test"])
    p2_path = tmp_path / "p2.pdf"
    writer = PdfWriter()
    _add_text_page(writer, "Handout two text content for binding cleanup test")
    with open(p2_path, "wb") as handle:
        writer.write(handle)

    v1_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(v1)}).json()["id"]
    v2_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(v2)}).json()["id"]
    p1_id = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(p1)}).json()["id"]
    p2_id = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(p2_path)}).json()["id"]

    client.put(f"/api/resources/{v1_id}/handout", json={"handout_id": p1_id})
    client.put(f"/api/resources/{v2_id}/handout", json={"handout_id": p2_id})
    resource_service.save_summary_cache(resource_id=p1_id, summary_markdown="### 课程总览\nPDF 1 缓存")
    resource_service.save_summary_cache(resource_id=v2_id, summary_markdown="### 课程总览\n视频 2 缓存")

    # 1. 删除被绑定的 PDF 1 → v1 的讲义查询静默返空，p1 的总结缓存被清，v2->p2 完好
    assert client.delete(f"/api/resources/{p1_id}").status_code == 200
    assert client.get(f"/api/resources/{v1_id}/handout").json() == {
        "resource_id": v1_id,
        "handout_id": None,
        "handout": None,
    }
    assert db.get_setting(f"cabin.summary.{p1_id}", "") == ""
    assert client.get(f"/api/resources/{v2_id}/handout").json()["handout_id"] == p2_id
    assert p1.is_file()

    # 2. 删除视频 2 → v2 的绑定项与总结缓存一并清空，p2 与原文件仍完好
    assert client.delete(f"/api/resources/{v2_id}").status_code == 200
    assert db.get_setting(f"cabin.summary.{v2_id}", "") == ""
    assert db.get_setting("cabin.handout_bindings", "") == ""
    assert client.get(f"/api/resources/{p2_id}").status_code == 200
    assert v2.is_file() and p2_path.is_file()


def test_summary_cache_get_and_delete(client, tmp_path):
    """全篇总结本地缓存查询与清空：未生成返 null，写入后可读，清空后再查返 null。"""
    from app.backend.services import resource_service

    video = _write_video(tmp_path)
    res_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video)}).json()["id"]

    assert client.get(f"/api/resources/{res_id}/summary").json() is None

    resource_service.save_summary_cache(
        resource_id=res_id,
        summary_markdown="### 课程总览\n本课系统讲解极限与洛必达法则。",
        span_label="00:00 ~ 12:00",
        mode_label="短视频一步全篇总结",
        context_used="9 格全片分镜图 + 外挂字幕",
        total_tokens=420,
        latency_ms=1350,
    )

    cached = client.get(f"/api/resources/{res_id}/summary")
    assert cached.status_code == 200
    body = cached.json()
    assert body["resource_id"] == res_id
    assert "洛必达法则" in body["summary_markdown"]
    assert body["total_tokens"] == 420
    assert body["updated_at"]

    deleted = client.delete(f"/api/resources/{res_id}/summary")
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "resource_id": res_id}
    assert client.get(f"/api/resources/{res_id}/summary").json() is None

    assert client.get("/api/resources/99999/summary").status_code == 404
    assert client.delete("/api/resources/99999/summary").status_code == 404


def test_pdf_pages_text_range_clamp_30_pages_and_degrade(client, tmp_path):
    """PDF 区间抽取：钳位最多 30 页、硬控 ≤ 6000 字、准确记录扫描页、损坏/缺文件不抛 500。"""
    pages: list[str | None] = []
    for idx in range(1, 36):
        if idx in (2, 4):
            pages.append(None)  # 空白页模拟扫描件
        else:
            pages.append(f"Chapter section page {idx} discusses matrix rank and linear transformations in detail.")
    pdf = _write_pdf(tmp_path, pages)
    pdf_id = client.post("/api/resources", json={"resource_type": "pdf", "source_path": str(pdf)}).json()["id"]

    resp = client.get(f"/api/resources/{pdf_id}/pdf-pages-text", params={"start_page": 1, "end_page": 35})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["start_page"] == 1
    assert data["end_page"] == 30
    assert data["total_pages"] == 35
    assert data["extracted_pages"] == 30
    assert data["scanned_pages"] == [2, 4]
    assert data["has_text"] is True
    assert "[第 1 页]" in data["text"]
    assert "[第 30 页]" in data["text"]
    assert "[第 31 页]" not in data["text"]
    assert len(data["text"]) <= 6000

    # 视频资料调用 PDF 区间接口返回 400 中文提示
    video = _write_video(tmp_path)
    vid_id = client.post("/api/resources", json={"resource_type": "video", "source_path": str(video)}).json()["id"]
    bad = client.get(f"/api/resources/{vid_id}/pdf-pages-text")
    assert bad.status_code == 400
    assert "PDF" in bad.json()["detail"]

    # 原 PDF 被移走后优雅降级，绝不抛 500
    pdf.unlink()
    degraded = client.get(f"/api/resources/{pdf_id}/pdf-pages-text", params={"start_page": 1, "end_page": 5})
    assert degraded.status_code == 200
    assert degraded.json()["has_text"] is False
    assert degraded.json()["total_pages"] == 0
    assert "未找到" in degraded.json()["source_label"]


# --------------------------------------------------------------------------------------
# 九、T3.2a 网页净化规则预设库与域名自定义覆盖（0 改表）
# --------------------------------------------------------------------------------------

def test_purify_presets_returns_seven_builtin_rules(client):
    """`GET /api/resources/purify-presets` 必须返回契约 2.1 / 3.2 节 7 套内置预设且无自定义覆盖。"""
    resp = client.get("/api/resources/purify-presets")
    assert resp.status_code == 200, resp.text
    data = resp.json()

    assert [item["domain"] for item in data["presets"]] == [
        "bilibili.com",
        "icourse163.org",
        "fenbi.com",
        "youtube.com",
        "pan.quark.cn",
        "sihaigongkao.com",
        "generic",
    ]
    assert data["custom_rules"] == {}

    for item in data["presets"]:
        assert item["is_builtin"] is True
        assert item["has_custom_override"] is False
        assert item["name"].strip()
        assert item["description"].strip()
        assert item["css"].strip()

    by_domain = {item["domain"]: item for item in data["presets"]}
    assert "B站" in by_domain["bilibili.com"]["name"]
    assert "#comment" in by_domain["bilibili.com"]["css"]
    assert "#related" in by_domain["youtube.com"]["css"]
    assert "慕课" in by_domain["icourse163.org"]["name"]
    assert "粉笔" in by_domain["fenbi.com"]["name"]
    assert "夸克网盘" in by_domain["pan.quark.cn"]["name"]
    assert "纯净看课模式" in by_domain["pan.quark.cn"]["name"]
    assert "vip-promo" in by_domain["pan.quark.cn"]["css"]
    assert "四海公考" in by_domain["sihaigongkao.com"]["name"]
    assert "纯净听课模式" in by_domain["sihaigongkao.com"]["name"]
    assert "kefu-float" in by_domain["sihaigongkao.com"]["css"]
    assert ".ad" in by_domain["generic"]["css"]
    # 新增 2 套必须排在 generic 之前（通用兜底永远最后）
    assert [item["domain"] for item in data["presets"]][-1] == "generic"


def test_purify_preset_route_not_shadowed_by_resource_id(client):
    """致命路由顺序验证：`purify-presets` 绝不能被当成整数 resource_id 解析成 422。"""
    resp = client.get("/api/resources/purify-presets")
    assert resp.status_code == 200
    # 资料详情接口依然正常工作（不存在时中文 404，而不是路由丢失）
    assert client.get("/api/resources/999999").status_code == 404


def test_purify_preset_override_save_normalize_and_reset(client, db):
    """保存覆盖：域名小写化并去 `www.`，列表即时反映；清空即恢复内置预设。"""
    saved = client.put(
        "/api/resources/purify-presets/WWW.BiliBili.com",
        json={"css": ".custom-only { display: none }"},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json() == {
        "domain": "bilibili.com",
        "css": ".custom-only { display: none }",
        "is_custom": True,
    }
    assert db.get_setting("cabin.purify_rules", "") != ""

    listed = client.get("/api/resources/purify-presets").json()
    first = listed["presets"][0]
    assert first["domain"] == "bilibili.com"
    assert first["has_custom_override"] is True
    assert first["css"] == ".custom-only { display: none }"
    assert listed["custom_rules"] == {"bilibili.com": ".custom-only { display: none }"}

    # 非内置域名（如腾讯课堂）同样可保存自定义覆盖
    extra = client.put("/api/resources/purify-presets/ke.qq.com", json={"css": ".promo{display:none}"})
    assert extra.status_code == 200
    assert extra.json()["is_custom"] is True

    # 清空（含纯空白）即删除覆盖并恢复内置预设
    cleared = client.put("/api/resources/purify-presets/bilibili.com", json={"css": "   "})
    assert cleared.status_code == 200
    assert cleared.json() == {"domain": "bilibili.com", "css": "", "is_custom": False}

    restored = client.get("/api/resources/purify-presets").json()
    assert restored["presets"][0]["has_custom_override"] is False
    assert "#comment" in restored["presets"][0]["css"]
    assert "bilibili.com" not in restored["custom_rules"]
    assert restored["custom_rules"] == {"ke.qq.com": ".promo{display:none}"}

    # 清空从未保存过的域名必须幂等成功
    idempotent = client.put("/api/resources/purify-presets/netflix.com", json={"css": ""})
    assert idempotent.status_code == 200
    assert idempotent.json() == {"domain": "netflix.com", "css": "", "is_custom": False}


@pytest.mark.parametrize(
    "bad_domain",
    [
        "bili bili.com",
        "bilibili.com:8080",
        "中文域名.com",
        "a_b.com",
        "user@mail.com",
    ],
)
def test_purify_preset_invalid_domain_returns_400(client, bad_domain):
    """非法域名（含空格 / 端口 / 中文 / 下划线 / @）必须 400 中文提示。"""
    resp = client.put(f"/api/resources/purify-presets/{bad_domain}", json={"css": ".ad{display:none}"})
    assert resp.status_code == 400, resp.text
    detail = resp.json()["detail"]
    assert "域名" in detail
    assert any("\u4e00" <= ch <= "\u9fff" for ch in detail)


def test_purify_preset_rejects_path_like_domain_at_service_layer(db):
    """带路径的域名（路由层无法承载斜杠）由服务层严格拦截并抛中文错误。"""
    from app.backend.services import resource_service

    with pytest.raises(ValueError) as exc_info:
        resource_service.save_purify_domain_rule("https://bilibili.com/video/BV1", "x")
    assert "域名" in str(exc_info.value)


def test_purify_preset_css_length_and_domain_cap_guards(db):
    """单域名 CSS ≤ 4000 字、最多 50 条域名的硬约束由服务层兜底。"""
    from app.backend.services import resource_service

    with pytest.raises(ValueError) as exc_info:
        resource_service.save_purify_domain_rule("bilibili.com", "x" * 4001)
    assert "4000" in str(exc_info.value)

    for index in range(50):
        resource_service.save_purify_domain_rule(f"site{index}.com", ".ad{display:none}")

    with pytest.raises(ValueError) as cap_exc:
        resource_service.save_purify_domain_rule("overflow.com", ".ad{display:none}")
    assert "50" in str(cap_exc.value)

    # 已存在的域名原地更新不受上限影响
    assert resource_service.save_purify_domain_rule("site0.com", ".ad{display:none}")["is_custom"] is True
    assert len(resource_service.list_purify_presets()["custom_rules"]) == 50


def test_create_web_auto_prepends_https_for_bare_domain_while_blocking_bad_inputs(client):
    """裸域名省略协议时自动补全 `https://`（本地补 `http://`），非法裸词与危险协议依然 400 拦截。"""
    resp = client.post(
        "/api/resources",
        json={"resource_type": "web", "source_path": "www.bilibili.com/video/BV1xx411c7mD"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["source_path"] == "https://www.bilibili.com/video/BV1xx411c7mD"
    assert resp.json()["title"] == "www.bilibili.com"

    local_resp = client.post(
        "/api/resources",
        json={"resource_type": "web", "source_path": "localhost:8080/course"},
    )
    assert local_resp.status_code == 200, local_resp.text
    assert local_resp.json()["source_path"] == "http://localhost:8080/course"

    for invalid in ("not-a-domain", "bilibili.com/with space", "javascript:alert(1)", "file:///etc/hosts"):
        bad = client.post("/api/resources", json={"resource_type": "web", "source_path": invalid})
        assert bad.status_code == 400, invalid

