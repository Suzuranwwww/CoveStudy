"""桌面壳贴边伴学条、净化学习窗、外部软件无感并排与窗口状态控制纯单元测试（严禁弹出真实窗口）。

覆盖范围：
1. 显示器工作区 `rcWork` 矩形转换（天然扣除底部/顶部/左侧任务栏与多屏负坐标）；
2. 最大化还原位置尺寸安全夹紧（跨分辨率、离屏兜底与最小宽高约束）；
3. 最大化态顶栏拖出还原的指针跟随比例计算；
4. 八向边缘缩放标识到 Win32 HitTest 常量（`10~17`）的精确映射；
5. `compute_dock_rect` / `compute_purify_window_rect` / `build_purify_inject_js` / `validate_purify_url` 纯函数；
6. `WindowControlApi` 17 个公开桥接接口、贴边进入/左右切边/精准还原/置顶切换与动态最小尺寸回调；
7. 单实例 WebView2 净化学习窗创建、复用跳转、CSS 热更新、关闭联动清理与 `align_with_dock` 双屏联动；
8. T3.2c 外部窗口过滤 / 无缝并排矩形 / 抓窗纯黑防截屏拦截 / JPEG 压缩 / UIPI 权限拒绝中文提示。
"""

from __future__ import annotations

import inspect
import json
import re
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

# 基于当前文件相对路径解析 app/ 目录，严守红线 N-01（零硬编码盘符）
APP_DIR = Path(__file__).resolve().parents[2]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

import desktop_launcher as dl  # noqa: E402

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _state(
    *,
    maximized: bool = False,
    docked: bool = False,
    dock_side: str = "right",
    always_on_top: bool = False,
) -> dict[str, object]:
    """构造完整的 5 字段桌面壳状态断言基准。"""
    return {
        "frameless": True,
        "maximized": maximized,
        "docked": docked,
        "dock_side": dock_side,
        "always_on_top": always_on_top,
    }


def _notified_state(window: "_FakeWindow") -> dict[str, object]:
    """从最后一次广播脚本中解析出前端收到的状态对象。"""
    script = window.evaluated_scripts[-1]
    return json.loads(script.split("detail: ", 1)[1].rsplit(" }", 1)[0])


class _FakeWindow:
    """模拟 pywebview Window 对象（不触发任何 GUI / WinForms 调用）。"""

    def __init__(self, x: int = 120, y: int = 80, width: int = 1440, height: int = 920) -> None:
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.minimized_count = 0
        self.destroyed_count = 0
        self.evaluated_scripts: list[str] = []
        self.dialog_calls: list[dict[str, object]] = []
        self.dialog_result: object = None
        self.dialog_error: Exception | None = None

    def minimize(self) -> None:
        self.minimized_count += 1

    def destroy(self) -> None:
        self.destroyed_count += 1

    def evaluate_js(self, script: str) -> None:
        self.evaluated_scripts.append(script)

    def create_file_dialog(
        self,
        dialog_type: object,
        *,
        allow_multiple: bool = False,
        file_types: tuple[str, ...] = (),
    ) -> object:
        self.dialog_calls.append(
            {
                "dialog_type": dialog_type,
                "allow_multiple": allow_multiple,
                "file_types": file_types,
            }
        )
        if self.dialog_error is not None:
            raise self.dialog_error
        return self.dialog_result


class _FakeWin32Backend:
    """模拟 Win32 窗口适配器，用于纯内存验证所有桌面窗口控制分支。"""

    def __init__(
        self,
        *,
        hwnd: int | None = 0x12345,
        window_rect: dl.WindowRect | None = None,
        work_area: dl.WindowRect | None = None,
        cursor_pos: tuple[int, int] = (960, 24),
        zoomed: bool = False,
    ) -> None:
        self.hwnd = hwnd
        self.window_rect = window_rect or dl.WindowRect(120, 80, 1440, 920)
        self.work_area = work_area or dl.WindowRect(0, 0, 1920, 1032)  # 扣除 48px 任务栏
        self.cursor_pos = cursor_pos
        self.zoomed = zoomed
        self.valid_hwnds: set[int] = {int(hwnd)} if hwnd else set()
        self.corner_history: list[tuple[int, bool]] = []
        self.topmost_history: list[tuple[int, bool]] = []
        self.nc_actions: list[tuple[int, int]] = []
        self.chrome_installed: list[tuple[int, int, int]] = []
        self.min_size_provider = None
        self.restore_zoom_calls = 0
        # T3.2c 外部软件并排与抓窗截屏
        self.external_windows: list[dict[str, object]] = []
        self.snap_calls: list[tuple[int, dl.WindowRect]] = []
        self.snap_error = ""
        self.iconic = False
        self.iconic_checked: list[int] = []
        self.grab_image: object = None
        self.grab_calls: list[dl.WindowRect] = []

    def is_valid_hwnd(self, hwnd: int | None) -> bool:
        if not hwnd:
            return False
        return int(hwnd) in self.valid_hwnds

    def find_hwnd(self, _window: object, _expected_title: str) -> int | None:
        return self.hwnd

    def set_corner_preference(self, hwnd: int, rounded: bool) -> bool:
        self.corner_history.append((int(hwnd), bool(rounded)))
        return True

    def get_monitor_work_area(self, _hwnd: int) -> dl.WindowRect | None:
        return self.work_area

    def get_window_rect(self, _hwnd: int) -> dl.WindowRect | None:
        return self.window_rect

    def set_window_rect(self, _hwnd: int, rect: dl.WindowRect) -> bool:
        self.window_rect = rect
        return True

    def is_zoomed(self, _hwnd: int) -> bool:
        return self.zoomed

    def restore_native_zoom(self, _hwnd: int) -> bool:
        self.zoomed = False
        self.restore_zoom_calls += 1
        return True

    def minimize_window(self, _hwnd: int | None, window: object) -> bool:
        if window is not None and hasattr(window, "minimize"):
            window.minimize()
            return True
        return False

    def get_cursor_pos(self) -> tuple[int, int] | None:
        return self.cursor_pos

    def install_frameless_chrome(
        self,
        hwnd: int,
        _window: object,
        min_width: int,
        min_height: int,
        min_size_provider=None,
    ) -> bool:
        self.chrome_installed.append((int(hwnd), int(min_width), int(min_height)))
        self.min_size_provider = min_size_provider
        return True

    def set_topmost(self, hwnd: int, topmost: bool) -> bool:
        self.topmost_history.append((int(hwnd), bool(topmost)))
        return True

    def begin_nc_action(self, hwnd: int, hit_test_code: int, _window: object) -> bool:
        self.nc_actions.append((int(hwnd), int(hit_test_code)))
        return True

    # ---------------- T3.2c 外部软件并排与抓窗截屏 ----------------

    def enumerate_top_level_windows(self) -> list[dict[str, object]]:
        return [dict(item) for item in self.external_windows]

    def snap_target_hwnd(self, target_hwnd: int, rect: dl.WindowRect) -> tuple[bool, str]:
        self.snap_calls.append((int(target_hwnd), rect))
        if self.snap_error:
            return False, self.snap_error
        return True, ""

    def is_iconic(self, hwnd: int) -> bool:
        self.iconic_checked.append(int(hwnd))
        return self.iconic

    def grab_rect_image(self, rect: dl.WindowRect) -> object:
        self.grab_calls.append(rect)
        return self.grab_image


class _FakeEvent:
    """模拟 pywebview 事件槽（支持 `+=` 注册与 `fire()` 触发）。"""

    def __init__(self) -> None:
        self.handlers: list = []

    def __iadd__(self, handler):
        self.handlers.append(handler)
        return self

    def fire(self, *_args: object) -> None:
        for handler in list(self.handlers):
            handler()


class _FakePurifyWindow:
    """模拟净化学习子窗（记录 URL、注入脚本与销毁次数，零 GUI）。"""

    def __init__(self, title: str, url: str, **kwargs: object) -> None:
        self.title = title
        self.url = url
        self.kwargs = dict(kwargs)
        self.loaded = _FakeEvent()
        self.closed = _FakeEvent()
        self.events = SimpleNamespace(loaded=self.loaded, closed=self.closed)
        self.destroyed = False
        self.loaded_urls: list[str] = []
        self.scripts: list[str] = []
        self.destroy_count = 0
        self.restore_count = 0

    def load_url(self, url: str) -> None:
        self.url = url
        self.loaded_urls.append(url)

    def evaluate_js(self, script: str) -> None:
        self.scripts.append(script)

    def get_current_url(self) -> str:
        return self.url

    def restore(self) -> None:
        self.restore_count += 1

    def destroy(self) -> None:
        self.destroyed = True
        self.destroy_count += 1
        self.closed.fire()


class _PurifyFactory:
    """可注入的净化窗工厂（替代 `webview.create_window`，支持异常与空返回分支）。"""

    def __init__(self, *, error: Exception | None = None, return_none: bool = False) -> None:
        self.calls: list[dict[str, object]] = []
        self.created: list[_FakePurifyWindow] = []
        self.error = error
        self.return_none = return_none

    def __call__(self, title: str, url: str, **kwargs: object) -> _FakePurifyWindow | None:
        self.calls.append({"title": title, "url": url, **kwargs})
        if self.error is not None:
            raise self.error
        if self.return_none:
            return None
        window = _FakePurifyWindow(title, url, **kwargs)
        self.created.append(window)
        return window


def test_compute_work_area_rect_handles_taskbar_and_multimonitor() -> None:
    """验证 rcWork 在底部任务栏、左侧任务栏及负坐标副屏下均精确计算。"""
    bottom_bar = dl.compute_work_area_rect(0, 0, 1920, 1032)
    assert bottom_bar == dl.WindowRect(0, 0, 1920, 1032)
    assert bottom_bar.bottom == 1032

    left_bar = dl.compute_work_area_rect(64, 0, 2560, 1440)
    assert left_bar == dl.WindowRect(64, 0, 2496, 1440)

    secondary_left = dl.compute_work_area_rect(-1920, 40, 0, 1080)
    assert secondary_left == dl.WindowRect(-1920, 40, 1920, 1040)
    assert secondary_left.right == 0

    degenerate = dl.compute_work_area_rect(100, 100, 100, 90)
    assert degenerate.width == 1
    assert degenerate.height == 1


def test_clamp_restore_rect_respects_work_area_and_min_size() -> None:
    """验证最大化还原矩形在跨屏缩放、越界与缺省状态下均保持可见且不小于最小宽高。"""
    work = dl.WindowRect(0, 0, 1920, 1032)

    normal = dl.WindowRect(180, 90, 1440, 900)
    assert dl.clamp_restore_rect(normal, work) == normal

    # 模拟从 4K 副屏切回 1080p 主屏：尺寸收缩至工作区，坐标拉回屏内
    oversized = dl.WindowRect(2800, 1400, 2400, 1300)
    clamped_over = dl.clamp_restore_rect(oversized, work)
    assert clamped_over == dl.WindowRect(0, 0, 1920, 1032)

    # 模拟过小历史尺寸：自动抬升至 MIN_WIDTH x MIN_HEIGHT
    tiny = dl.WindowRect(100, 100, 600, 400)
    clamped_tiny = dl.clamp_restore_rect(tiny, work)
    assert clamped_tiny.width == dl.MIN_WIDTH
    assert clamped_tiny.height == dl.MIN_HEIGHT

    # 无历史矩形时默认居中
    centered = dl.clamp_restore_rect(None, work, default_width=1440, default_height=920)
    assert centered == dl.WindowRect(240, 56, 1440, 920)


def test_compute_drag_restore_rect_follows_cursor_ratio() -> None:
    """验证最大化状态下拖拽顶栏还原后，窗口按鼠标横向比例紧贴指针下方。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    saved = dl.WindowRect(100, 100, 1200, 800)

    restored_mid = dl.compute_drag_restore_rect(960, 24, work, saved, work)
    assert restored_mid.width == 1200
    assert restored_mid.height == 800
    assert restored_mid.x == 360  # 960 - 1200 * 0.5
    assert restored_mid.y == 0    # max(work.y=0, 24 - 24)

    # 靠近最右侧拖拽时不得超出右边界
    restored_right = dl.compute_drag_restore_rect(1850, 30, work, saved, work)
    assert restored_right.right <= work.right
    assert restored_right.x >= work.x


def test_resolve_resize_hittest_all_eight_edges_and_invalid() -> None:
    """验证八向边缘标识与标准 Win32 HitTest 码一一对应。"""
    expected = {
        "w": 10,
        "e": 11,
        "n": 12,
        "nw": 13,
        "ne": 14,
        "s": 15,
        "sw": 16,
        "se": 17,
    }
    for edge, code in expected.items():
        assert dl.resolve_resize_hittest(edge) == code
        assert dl.resolve_resize_hittest(f"  {edge.upper()} ") == code

    for bad in ("", "center", "top", "invalid", None):
        assert dl.resolve_resize_hittest(bad) is None


# --------------------------------------------------------------------------------------
# 一、贴边伴学条与净化学习窗纯函数（契约 1.1 节）
# --------------------------------------------------------------------------------------

def test_dock_constants_match_contract() -> None:
    """契约 1.1 节常量必须一字不差。"""
    assert dl.DOCK_DEFAULT_WIDTH == 380
    assert dl.DOCK_MIN_WIDTH == 340
    assert dl.DOCK_MAX_WIDTH == 520
    assert dl.DOCK_MIN_HEIGHT == 520
    assert dl.HWND_TOPMOST == -1
    assert dl.HWND_NOTOPMOST == -2


def test_compute_dock_rect_clamps_width_and_never_covers_taskbar() -> None:
    """贴边矩形严格基于 rcWork，宽度夹紧在 340~min(520, 半屏)，绝不遮挡任务栏。"""
    work = dl.WindowRect(0, 0, 1920, 1032)

    right = dl.compute_dock_rect(work)
    assert right == dl.WindowRect(1540, 0, 380, 1032)
    assert right.right == work.right
    assert right.bottom <= work.bottom

    left = dl.compute_dock_rect(work, side="left")
    assert left == dl.WindowRect(0, 0, 380, 1032)

    assert dl.compute_dock_rect(work, width=100).width == dl.DOCK_MIN_WIDTH
    assert dl.compute_dock_rect(work, width=9999).width == dl.DOCK_MAX_WIDTH
    # 非法宽度安全回落默认值
    assert dl.compute_dock_rect(work, width="wide").width == dl.DOCK_DEFAULT_WIDTH  # type: ignore[arg-type]

    # 小屏：上限被 work_area.width // 2 夹紧
    small = dl.WindowRect(0, 0, 800, 560)
    assert dl.compute_dock_rect(small, width=520).width == 400

    # 未知方向回落右侧贴边
    assert dl.compute_dock_rect(work, side="top-left").x == work.right - dl.DOCK_DEFAULT_WIDTH

    # 左侧任务栏：贴边条必须从 rcWork.left 开始，绝不压住任务栏
    left_bar = dl.WindowRect(64, 0, 2496, 1440)
    dock = dl.compute_dock_rect(left_bar, side="left")
    assert dock.x == 64
    assert dock.width == dl.DOCK_DEFAULT_WIDTH

    # 负坐标副屏：右侧贴边 x 正确落在负坐标区
    secondary = dl.WindowRect(-1920, 40, 1920, 1040)
    assert dl.compute_dock_rect(secondary).x == -dl.DOCK_DEFAULT_WIDTH


def test_compute_purify_window_rect_floating_and_docked_side_by_side() -> None:
    """未贴边居中偏左约占 72%；已贴边精准贴合另一侧实现零缝隙双屏。"""
    work = dl.WindowRect(0, 0, 1920, 1032)

    floating = dl.compute_purify_window_rect(work)
    assert floating.width == 1180
    assert floating.height == 820
    assert floating.x >= work.x
    assert floating.x < (work.width - floating.width) // 2  # 居中偏左
    assert floating.right <= work.right
    assert floating.bottom <= work.bottom

    # 主窗贴右：净化窗占满左侧剩余工作区，右边缘与贴边条零缝隙相接
    docked_right = dl.compute_purify_window_rect(work, docked=True, dock_side="right", dock_width=380)
    assert docked_right == dl.WindowRect(0, 0, 1540, 1032)
    assert docked_right.right == 1540

    # 主窗贴左：净化窗从贴边条右侧开始，右边缘贴合工作区
    docked_left = dl.compute_purify_window_rect(work, docked=True, dock_side="left", dock_width=380)
    assert docked_left.x == 380
    assert docked_left.width == 1540
    assert docked_left.right == work.right

    # 超宽屏宽度上限 1180；极窄屏贴边时宽度下限 640
    huge = dl.WindowRect(0, 0, 3840, 2160)
    assert dl.compute_purify_window_rect(huge).width == 1180
    tiny = dl.WindowRect(0, 0, 700, 500)
    assert dl.compute_purify_window_rect(tiny, docked=True, dock_width=380).width == 640


def test_build_purify_inject_js_is_escaped_idempotent_and_removable() -> None:
    """注入脚本必须走 json.dumps 安全转义、唯一 style 标签、零 innerHTML，空串即移除。"""
    css = '.ad, .right-container { display: none !important; }\n'
    script = dl.build_purify_inject_js(css)
    assert dl.PURIFY_STYLE_ELEMENT_ID in script
    assert 'el.textContent = css' in script
    assert "document.createElement('style')" in script
    assert "innerHTML" not in script
    assert json.dumps(css, ensure_ascii=False) in script
    # 幂等：同一 CSS 不重复写 textContent
    assert "el.textContent !== css" in script

    # 恶意内容不得裸拼接破坏脚本（`<` 被转义为 \u003c，杜绝提前闭合标签）
    tricky = '.x::after{content:"</style><script>alert(1)</script>"}'
    tricky_script = dl.build_purify_inject_js(tricky)
    assert "</style>" not in tricky_script
    assert "<script>" not in tricky_script
    assert "\\u003c" in tricky_script

    # 空串 → 移除唯一 style，实现一键开关净化热还原
    empty_script = dl.build_purify_inject_js("")
    assert 'var css = "";' in empty_script
    assert "removeChild" in empty_script
    assert dl.build_purify_inject_js(None) == dl.build_purify_inject_js("")  # type: ignore[arg-type]


def test_validate_purify_url_allows_http_and_blocks_pseudo_protocols() -> None:
    """仅放行带合法主机名的 http(s)，其余伪协议一律中文 `ValueError`。"""
    assert (
        dl.validate_purify_url("  https://www.bilibili.com/video/BV1xx411c7mD  ")
        == "https://www.bilibili.com/video/BV1xx411c7mD"
    )
    assert dl.validate_purify_url("http://127.0.0.1:8501/api/health") == "http://127.0.0.1:8501/api/health"
    assert dl.validate_purify_url("https://www.icourse163.org/course/WHU-100") .startswith("https://")

    for bad in (
        "javascript:alert(1)",
        "JavaScript:alert(document.cookie)",
        "file:///tmp/secret.ini",
        "data:text/html,<h1>hijack</h1>",
        "vbscript:msgbox(1)",
        "",
        "   ",
        "https://",
        "ftp://example.com/a.mp4",
        "https://exa mple.com/a",
    ):
        with pytest.raises(ValueError) as exc_info:
            dl.validate_purify_url(bad)
        assert _CJK_RE.search(str(exc_info.value)), bad

    too_long = "https://example.com/" + "a" * dl.PURIFY_URL_MAX_CHARS
    with pytest.raises(ValueError):
        dl.validate_purify_url(too_long)


# --------------------------------------------------------------------------------------
# 二、WindowControlApi 公开接口与基础窗口控制
# --------------------------------------------------------------------------------------

def test_window_control_api_exposes_exactly_seventeen_bridge_methods() -> None:
    """暴露给 pywebview 的公开成员仅包含契约 1.3 节约定的 17 个方法，不泄露内部字段。"""
    api = dl.WindowControlApi(window=_FakeWindow(), backend=_FakeWin32Backend())
    public_names = {name for name in dir(api) if not name.startswith("_")}
    assert public_names == {
        # 原有 7 个
        "get_state",
        "minimize",
        "toggle_maximize",
        "start_drag",
        "start_resize",
        "close",
        "pick_local_file",
        # 贴边 3 个
        "enter_dock_mode",
        "exit_dock_mode",
        "set_always_on_top",
        # 单实例净化学习窗 4 个
        "open_purify_window",
        "apply_purify_css",
        "close_purify_window",
        "get_purify_window_state",
        # 外部软件无感并排与抓窗截屏 3 个
        "list_external_windows",
        "snap_external_window",
        "capture_external_window",
    }
    assert len(public_names) == 17
    for name in public_names:
        assert inspect.ismethod(getattr(api, name))


def test_toggle_maximize_uses_work_area_and_restores_saved_rect() -> None:
    """核心防坑验证：最大化必须严格使用扣除任务栏的 rcWork，二次调用精准还原并恢复圆角。"""
    initial = dl.WindowRect(160, 72, 1380, 860)
    work_area = dl.WindowRect(0, 0, 2560, 1392)  # 2K 屏扣除 48px 任务栏（含高 DPI 物理像素）
    backend = _FakeWin32Backend(window_rect=initial, work_area=work_area)
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=backend)

    assert api.get_state() == _state()

    # 第一次切换：最大化至 rcWork，不遮挡任务栏，圆角切为平角
    res_max = api.toggle_maximize()
    assert res_max == {"maximized": True}
    assert backend.window_rect == work_area
    assert backend.corner_history[-1] == (backend.hwnd, False)
    assert api.get_state() == _state(maximized=True)

    # 第二次切换：精准还原为先前正常尺寸与位置，并恢复 Win11 圆角
    res_restore = api.toggle_maximize()
    assert res_restore == {"maximized": False}
    assert backend.window_rect == initial
    assert backend.corner_history[-1] == (backend.hwnd, True)
    assert api.get_state() == _state()


def test_native_zoom_and_external_snap_state_sync() -> None:
    """验证原生 OS 最大化（如 Win+Up）及外力半屏贴边后的状态自动同步。"""
    work_area = dl.WindowRect(0, 0, 1920, 1032)
    initial = dl.WindowRect(200, 80, 1400, 880)
    backend = _FakeWin32Backend(window_rect=initial, work_area=work_area, zoomed=True)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    assert api.get_state() == _state(maximized=True)
    assert api.toggle_maximize() == {"maximized": False}
    assert backend.restore_zoom_calls == 1
    assert backend.zoomed is False

    # 进入自定义最大化后再模拟用户按 Win+Left 将窗口贴到左半屏
    assert api.toggle_maximize() == {"maximized": True}
    backend.window_rect = dl.WindowRect(0, 0, 960, 1032)
    assert api.get_state() == _state()
    assert backend.corner_history[-1] == (backend.hwnd, True)


def test_start_drag_and_eight_way_resize_guards() -> None:
    """验证正常态与最大化态的原生拖动与八向边缘缩放行为边界。"""
    work_area = dl.WindowRect(0, 0, 1920, 1032)
    normal = dl.WindowRect(180, 60, 1300, 820)
    backend = _FakeWin32Backend(window_rect=normal, work_area=work_area, cursor_pos=(960, 26))
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=backend)

    # 正常态拖动与八向缩放均应触发 Win32 WM_NCLBUTTONDOWN
    assert api.start_drag() is True
    assert backend.nc_actions[-1] == (backend.hwnd, dl.HTCAPTION)

    for edge, expected_code in dl.RESIZE_EDGE_HITTEST.items():
        assert api.start_resize(edge) is True
        assert backend.nc_actions[-1] == (backend.hwnd, expected_code)

    assert api.start_resize("unknown") is False

    # 最大化态下严禁边缘缩放
    assert api.toggle_maximize() == {"maximized": True}
    action_count_before = len(backend.nc_actions)
    assert api.start_resize("se") is False
    assert len(backend.nc_actions) == action_count_before

    # 最大化态下拖动顶栏：先平滑还原到鼠标下方，再进入原生拖动
    assert api.start_drag() is True
    assert api.get_state() == _state()
    assert backend.window_rect.width == normal.width
    assert backend.window_rect.height == normal.height
    assert backend.nc_actions[-1] == (backend.hwnd, dl.HTCAPTION)


def test_minimize_close_and_shown_lifecycle() -> None:
    """验证最小化、优雅关闭及 shown 钩子触发原生圆角与子类化安装。"""
    backend = _FakeWin32Backend()
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=backend)

    api._on_window_shown()
    assert backend.chrome_installed == [(backend.hwnd, dl.MIN_WIDTH, dl.MIN_HEIGHT)]
    assert backend.min_size_provider is not None

    assert api.minimize() is True
    assert win.minimized_count == 1

    assert api.close() is True
    assert win.destroyed_count == 1

    # 无窗口实例时安全返回 False / None，不抛异常
    detached = dl.WindowControlApi(window=None, backend=_FakeWin32Backend(hwnd=None))
    assert detached.start_drag() is False
    assert detached.start_resize("e") is False
    assert detached.close() is False
    assert detached.pick_local_file("video") == {"path": None}


def test_pick_local_file_filters_selection_cancel_and_exception(tmp_path: Path) -> None:
    """验证原生本地文件选择桥接器对视频/PDF/字幕过滤器、选中、取消与异常降级的全分支。"""
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=_FakeWin32Backend())

    sample_video = str(tmp_path / "lesson_01.mp4")
    sample_pdf = str(tmp_path / "notes.pdf")
    sample_srt = str(tmp_path / "lesson_01.srt")

    # 1. 视频选择（pywebview 通常返回元组）
    win.dialog_result = (sample_video,)
    assert api.pick_local_file("video") == {"path": sample_video}
    assert win.dialog_calls[-1]["allow_multiple"] is False
    assert any("*.mp4" in item for item in win.dialog_calls[-1]["file_types"])  # type: ignore[operator]

    # 2. PDF 选择（兼容列表返回）
    win.dialog_result = [sample_pdf]
    assert api.pick_local_file("pdf") == {"path": sample_pdf}
    assert any("*.pdf" in item for item in win.dialog_calls[-1]["file_types"])  # type: ignore[operator]

    # 3. 字幕选择（兼容字符串返回）
    win.dialog_result = sample_srt
    assert api.pick_local_file("subtitle") == {"path": sample_srt}
    assert any("*.srt" in item for item in win.dialog_calls[-1]["file_types"])  # type: ignore[operator]

    # 4. 用户取消选择（None 或空元组）返回 {"path": None}
    win.dialog_result = None
    assert api.pick_local_file("video") == {"path": None}
    win.dialog_result = ()
    assert api.pick_local_file("pdf") == {"path": None}

    # 5. 未知 kind 安全回落视频过滤器，弹窗内部异常优雅捕获不崩溃
    win.dialog_error = RuntimeError("dialog boom")
    assert api.pick_local_file("unknown") == {"path": None}
    assert any("*.mp4" in item for item in win.dialog_calls[-1]["file_types"])  # type: ignore[operator]


# --------------------------------------------------------------------------------------
# 三、贴边伴学态：进入 / 左右切边 / 精准还原 / 置顶切换 / 动态最小尺寸
# --------------------------------------------------------------------------------------

def test_enter_dock_mode_clamps_topmost_and_broadcasts_full_state() -> None:
    """进入贴边必须贴紧 rcWork 右缘、置顶、置圆角并广播全部 5 个状态字段。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    normal = dl.WindowRect(160, 72, 1380, 860)
    backend = _FakeWin32Backend(window_rect=normal, work_area=work)
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=backend)

    state = api.enter_dock_mode()
    assert state == _state(docked=True, always_on_top=True)
    assert backend.window_rect == dl.WindowRect(1540, 0, 380, 1032)
    assert backend.topmost_history[-1] == (backend.hwnd, True)
    assert backend.corner_history[-1] == (backend.hwnd, True)

    notified = _notified_state(win)
    assert notified == {
        "frameless": True,
        "maximized": False,
        "docked": True,
        "dock_side": "right",
        "always_on_top": True,
    }


def test_enter_dock_mode_left_right_switch_never_overwrites_pre_dock_rect() -> None:
    """左右切边不得覆盖首次记录的原大窗坐标，退出时精准还原。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    normal = dl.WindowRect(160, 72, 1380, 860)
    backend = _FakeWin32Backend(window_rect=normal, work_area=work)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    api.enter_dock_mode(width=420, side="right")
    assert backend.window_rect == dl.WindowRect(work.right - 420, 0, 420, 1032)

    left_state = api.enter_dock_mode(side="left")
    assert left_state["dock_side"] == "left"
    assert backend.window_rect == dl.WindowRect(0, 0, 380, 1032)

    restored = api.exit_dock_mode()
    # 退出后记录最近一次贴边方向（便于再次贴边时沿用），置顶与贴边标记必须复位
    assert restored == _state(dock_side="left")
    assert backend.window_rect == normal
    assert backend.topmost_history[-1] == (backend.hwnd, False)

    # 幂等：未贴边时再次退出不改动任何窗口
    assert api.exit_dock_mode() == _state(dock_side="left")
    assert backend.window_rect == normal


def test_exit_dock_mode_restores_maximized_before_docking() -> None:
    """进入贴边前处于最大化时，退出贴边必须恢复工作区最大化而非普通尺寸。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    backend = _FakeWin32Backend(window_rect=dl.WindowRect(200, 80, 1400, 880), work_area=work)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    assert api.toggle_maximize() == {"maximized": True}
    assert backend.window_rect == work

    assert api.enter_dock_mode()["docked"] is True
    assert api.get_state() == _state(docked=True, always_on_top=True)

    state = api.exit_dock_mode()
    assert state == _state(maximized=True)
    assert backend.window_rect == work
    assert backend.corner_history[-1] == (backend.hwnd, False)


def test_toggle_maximize_leaves_dock_mode_first() -> None:
    """贴边态下点最大化必须先平滑退出贴边（取消置顶 + 还原大窗）再最大化。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    normal = dl.WindowRect(180, 60, 1300, 820)
    backend = _FakeWin32Backend(window_rect=normal, work_area=work)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    api.enter_dock_mode()
    assert api.get_state()["docked"] is True

    assert api.toggle_maximize() == {"maximized": True}
    state = api.get_state()
    assert state["docked"] is False
    assert state["always_on_top"] is False
    assert backend.window_rect == work


def test_set_always_on_top_toggles_without_dock_mode() -> None:
    """置顶可独立切换（不进入贴边），并同步广播状态。"""
    backend = _FakeWin32Backend()
    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=backend)

    on_state = api.set_always_on_top(True)
    assert on_state == _state(always_on_top=True)
    assert backend.topmost_history[-1] == (backend.hwnd, True)
    assert _notified_state(win)["always_on_top"] is True

    off_state = api.set_always_on_top(False)
    assert off_state == _state(always_on_top=False)
    assert backend.topmost_history[-1] == (backend.hwnd, False)


def test_dynamic_min_size_provider_switches_between_normal_and_dock() -> None:
    """动态最小尺寸回调：正常 1080x720，贴边瞬间收紧到 340x520，彻底防系统拉宽贴边窗。"""
    backend = _FakeWin32Backend()
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    api._on_window_shown()
    provider = backend.min_size_provider
    assert provider is not None
    assert provider() == (dl.MIN_WIDTH, dl.MIN_HEIGHT)
    assert api._current_min_size() == (dl.MIN_WIDTH, dl.MIN_HEIGHT)

    api.enter_dock_mode()
    assert provider() == (dl.DOCK_MIN_WIDTH, dl.DOCK_MIN_HEIGHT)

    api.exit_dock_mode()
    assert provider() == (dl.MIN_WIDTH, dl.MIN_HEIGHT)


def test_dock_mode_skipped_when_work_area_unavailable() -> None:
    """无窗口句柄 / 拿不到工作区时安全跳过贴边，绝不抛异常。"""
    api = dl.WindowControlApi(window=None, backend=_FakeWin32Backend(hwnd=None))
    assert api.enter_dock_mode() == _state()
    assert api.exit_dock_mode() == _state()
    assert api.set_always_on_top(True) == _state(always_on_top=True)


# --------------------------------------------------------------------------------------
# 四、单实例 WebView2 净化学习窗
# --------------------------------------------------------------------------------------

def test_open_purify_window_creates_single_instance_and_reuses_on_jump() -> None:
    """首次打开创建唯一子窗；二次打开复用同一窗口仅跳转，绝不重复弹窗。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    backend = _FakeWin32Backend(work_area=work)
    factory = _PurifyFactory()
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend, purify_factory=factory)

    created = api.open_purify_window(
        "https://www.bilibili.com/video/BV1xx411c7mD",
        title="高数第 1 讲",
        purify_css=".right-container{display:none}",
        resource_id=7,
    )
    assert created["ok"] is True
    assert created["open"] is True
    assert created["purify_enabled"] is True
    assert created["resource_id"] == 7
    assert created["title"] == "高数第 1 讲 · 学习版 Via"
    assert created["error"] == ""

    assert len(factory.calls) == 1
    call = factory.calls[0]
    assert call["url"] == "https://www.bilibili.com/video/BV1xx411c7mD"
    assert call["width"] == 1180
    assert call["height"] == 820
    assert call["frameless"] is False  # 带原生标题栏
    assert 0 <= call["x"] and int(call["x"]) + int(call["width"]) <= work.width  # type: ignore[arg-type]

    assert api.get_purify_window_state() == {
        "open": True,
        "url": "https://www.bilibili.com/video/BV1xx411c7mD",
        "title": "高数第 1 讲 · 学习版 Via",
        "purify_enabled": True,
        "resource_id": 7,
    }

    # 跳集：复用同一窗口实例
    second = api.open_purify_window(
        "https://www.bilibili.com/video/BV2yy411c7mE",
        title="高数第 2 讲",
        purify_css="",
        resource_id=7,
    )
    assert len(factory.calls) == 1
    assert second["open"] is True
    assert second["purify_enabled"] is False

    window = factory.created[0]
    assert window.loaded_urls == ["https://www.bilibili.com/video/BV2yy411c7mE"]
    assert window.restore_count == 1  # 尽力置前
    assert "removeChild" in window.scripts[-1]  # 空 CSS 走移除分支

    # 用户跳集后页面重新加载 → events.loaded 自动重注入最新 CSS
    api.apply_purify_css(".ad{display:none}")
    window.scripts.clear()
    window.loaded.fire()
    assert len(window.scripts) == 1 and ".ad{display:none}" in window.scripts[0]


def test_apply_purify_css_hot_updates_and_restores_original_page() -> None:
    """CSS 热更新无需刷新；传空串立刻还原原页面。"""
    factory = _PurifyFactory()
    api = dl.WindowControlApi(
        window=_FakeWindow(),
        backend=_FakeWin32Backend(),
        purify_factory=factory,
    )

    api.open_purify_window("https://www.youtube.com/watch?v=abc", purify_css=".related{display:none}")
    window = factory.created[0]

    hot = api.apply_purify_css(".related{display:none}\n#comments{display:none}")
    assert hot == {"ok": True, "open": True, "purify_enabled": True}
    assert "#comments" in window.scripts[-1]

    off = api.apply_purify_css("")
    assert off == {"ok": True, "open": True, "purify_enabled": False}
    assert "removeChild" in window.scripts[-1]

    # 窗口未打开时热更新安全空转
    api.close_purify_window()
    assert api.apply_purify_css(".ad{display:none}") == {
        "ok": True,
        "open": False,
        "purify_enabled": True,
    }


def test_close_purify_window_and_main_close_cleanup_orphans() -> None:
    """关闭净化窗幂等；主窗 close 必须先销毁净化子窗，绝不留孤儿窗口。"""
    factory = _PurifyFactory()
    main = _FakeWindow()
    api = dl.WindowControlApi(
        window=main,
        backend=_FakeWin32Backend(),
        purify_factory=factory,
    )

    api.open_purify_window("https://www.icourse163.org/course/WHU-100")
    first = factory.created[0]
    assert api.close_purify_window() == {"ok": True, "open": False}
    assert first.destroy_count == 1
    assert api.get_purify_window_state()["open"] is False

    # 幂等：二次关闭不再重复销毁
    assert api.close_purify_window() == {"ok": True, "open": False}
    assert first.destroy_count == 1

    # 主窗关闭联动清理存活净化子窗
    api.open_purify_window("https://www.icourse163.org/course/WHU-200")
    second = factory.created[1]
    assert api.close() is True
    assert second.destroy_count == 1
    assert main.destroyed_count == 1
    assert api.get_purify_window_state()["open"] is False


def test_open_purify_window_align_with_dock_creates_side_by_side_layout() -> None:
    """`align_with_dock=True` 未贴边时自动进入贴边，并在左侧剩余工作区双屏并排。"""
    work = dl.WindowRect(0, 0, 1920, 1032)
    normal = dl.WindowRect(160, 72, 1380, 860)
    backend = _FakeWin32Backend(window_rect=normal, work_area=work)
    factory = _PurifyFactory()
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend, purify_factory=factory)

    result = api.open_purify_window("https://www.bilibili.com/video/BV3", align_with_dock=True)
    assert result["ok"] is True

    state = api.get_state()
    assert state["docked"] is True
    assert state["dock_side"] == "right"
    assert backend.window_rect == dl.WindowRect(1540, 0, 380, 1032)

    call = factory.calls[0]
    assert call["x"] == 0
    assert call["width"] == 1540
    assert call["height"] == 1032
    assert int(call["x"]) + int(call["width"]) == backend.window_rect.x  # type: ignore[arg-type]

    # 已贴边时再次 align 不重复切换方向
    api.open_purify_window("https://www.bilibili.com/video/BV4", align_with_dock=True)
    assert len(factory.calls) == 1
    assert api.get_state()["dock_side"] == "right"


def test_open_purify_window_rejects_dangerous_url_without_touching_factory() -> None:
    """非法网址直接返回中文错误，绝不创建任何窗口。"""
    factory = _PurifyFactory()
    api = dl.WindowControlApi(
        window=_FakeWindow(),
        backend=_FakeWin32Backend(),
        purify_factory=factory,
    )

    for bad in ("javascript:alert(1)", "file:///tmp/secret.ini", "data:text/html,<h1>x</h1>"):
        result = api.open_purify_window(bad)
        assert result["ok"] is False
        assert result["open"] is False
        assert _CJK_RE.search(str(result["error"]))
    assert factory.calls == []
    assert api.get_purify_window_state()["open"] is False


def test_open_purify_window_degrades_when_webview_missing_or_crashed() -> None:
    """WebView2 缺失或创建异常时返回中文友好错误，主窗口与贴边态不受影响。"""
    missing = _PurifyFactory(return_none=True)
    api = dl.WindowControlApi(
        window=_FakeWindow(),
        backend=_FakeWin32Backend(),
        purify_factory=missing,
    )
    result = api.open_purify_window("https://www.fenbi.com/spa/web")
    assert result["ok"] is False
    assert result["open"] is False
    assert "WebView2" in result["error"]
    assert api.get_purify_window_state()["open"] is False

    crashed = _PurifyFactory(error=RuntimeError("boom"))
    api2 = dl.WindowControlApi(
        window=_FakeWindow(),
        backend=_FakeWin32Backend(),
        purify_factory=crashed,
    )
    result2 = api2.open_purify_window("https://www.fenbi.com/spa/web")
    assert result2["ok"] is False
    assert _CJK_RE.search(result2["error"])
    assert api2.get_purify_window_state()["open"] is False


def test_purify_window_reports_latest_url_after_user_jumps_episode() -> None:
    """净化窗存活时状态读取必须回传用户跳集后的真实 URL（供一键记入笔记）。"""
    factory = _PurifyFactory()
    api = dl.WindowControlApi(
        window=_FakeWindow(),
        backend=_FakeWin32Backend(),
        purify_factory=factory,
    )
    api.open_purify_window(
        "https://www.bilibili.com/video/BV1",
        title="线性代数",
        purify_css=".ad{display:none}",
        resource_id=11,
    )
    window = factory.created[0]
    window.url = "https://www.bilibili.com/video/BV1?p=3"  # 用户在窗内跳到第 3 集

    state = api.get_purify_window_state()
    assert state["url"] == "https://www.bilibili.com/video/BV1?p=3"
    assert state["resource_id"] == 11
    assert state["purify_enabled"] is True

    # 用户手动关窗（events.closed）后引用自动清理
    window.destroy()
    assert api.get_purify_window_state()["open"] is False


def test_file_drop_extracts_full_paths_and_broadcasts_custom_event(tmp_path: Path) -> None:
    """验证原生 WebView2 拖放路径提取与向前端广播 `ai-study-file-drop` 自定义事件。"""
    video_path = str(tmp_path / "lesson_01.mp4")
    srt_path = str(tmp_path / "lesson_01.srt")

    extracted = dl._extract_dropped_paths(
        {
            "dataTransfer": {
                "files": [
                    {"name": "lesson_01.mp4", "pywebviewFullPath": video_path},
                    {"name": "dup.mp4", "pywebviewFullPath": video_path},
                    {"name": "empty.txt", "pywebviewFullPath": "  "},
                    {"name": "lesson_01.srt", "pywebviewFullPath": srt_path},
                ]
            }
        }
    )
    assert extracted == [video_path, srt_path]
    assert dl._extract_dropped_paths({"dataTransfer": {}}) == []
    assert dl._extract_dropped_paths(None) == []

    win = _FakeWindow()
    api = dl.WindowControlApi(window=win, backend=_FakeWin32Backend())
    api._on_files_dropped(
        {"dataTransfer": {"files": [{"name": "lesson_01.mp4", "pywebviewFullPath": video_path}]}}
    )
    assert len(win.evaluated_scripts) == 1
    assert "ai-study-file-drop" in win.evaluated_scripts[0]
    assert "lesson_01.mp4" in win.evaluated_scripts[0]


# --------------------------------------------------------------------------------------
# 四、T3.2c 外部软件无感并排与抓窗截屏（契约 1.1 / 1.2 / 1.3 节）
# --------------------------------------------------------------------------------------

def _external_entry(
    hwnd: int,
    title: str,
    *,
    process_name: str = "chrome.exe",
    pid: int = 5000,
    visible: bool = True,
    minimized: bool = False,
    width: int = 1280,
    height: int = 800,
) -> dict[str, object]:
    """构造一条 `EnumWindows` 原始窗口记录。"""
    return {
        "hwnd": hwnd,
        "title": title,
        "process_name": process_name,
        "pid": pid,
        "visible": visible,
        "minimized": minimized,
        "width": width,
        "height": height,
    }


def _gradient_image(width: int = 2560, height: int = 1440) -> Image.Image:
    """构造一张非纯黑的高频彩图（真实可编码 JPEG，绝不联网 / 绝不落盘）。"""
    img = Image.new("RGB", (width, height), (250, 250, 250))
    pixels = img.load()
    for y in range(0, height, 4):
        for x in range(0, width, 4):
            pixels[x, y] = (x % 256, y % 256, (x + y) % 256)
    return img


def test_external_window_constants_match_contract() -> None:
    """契约 1.1 节常量必须一字不差。"""
    assert dl.CAPTURE_MAX_LONG_EDGE == 1280
    assert dl.CAPTURE_MAX_DATA_URL_CHARS == 1_550_000
    assert dl.BLACK_FRAME_MEAN_THRESHOLD == 2.5
    assert dl.BLACK_FRAME_STD_THRESHOLD == 2.0
    assert dl._IGNORED_PROCESS_NAMES == frozenset(
        {
            "explorer.exe",
            "shellexperiencehost.exe",
            "searchhost.exe",
            "startmenuexperiencehost.exe",
            "applicationframehost.exe",
            "textinputhost.exe",
            "lockapp.exe",
        }
    )
    assert dl._IGNORED_WINDOW_TITLES == frozenset(
        {"program manager", "windows input experience", "default ime", "msctfime ui"}
    )


def test_filter_external_window_entries_drops_self_shell_and_tiny_windows() -> None:
    """过滤自身 PID、空标题、系统保留标题与进程、最小化 / 不可见、极小浮窗，并按显示顺序去重。"""
    raw = [
        _external_entry(0x11, "四海公考 · 资料分析直播课", pid=6001),
        _external_entry(0x12, "   ", pid=6002),                                  # 空标题
        _external_entry(0x13, "Program Manager", process_name="explorer.exe"),   # 系统保留标题
        _external_entry(0x14, "搜索", process_name="SearchHost.exe"),            # 系统壳进程
        _external_entry(0x15, "本软件主窗", pid=4242),                           # 自身进程
        _external_entry(0x16, "最小化的课程", minimized=True),                    # 最小化
        _external_entry(0x17, "隐藏的课程", visible=False),                       # 不可见
        _external_entry(0x18, "小浮窗", width=180, height=600),                   # 宽过小
        _external_entry(0x19, "矮浮窗", width=900, height=120),                   # 高过小
        _external_entry(0x1A, "四海公考 · 资料分析直播课", pid=6001),             # 同进程同标题去重
        _external_entry(0x1B, "夸克网盘 · 第 3 讲", process_name="msedge.exe", pid=6003),
        "not-a-dict",
        {"hwnd": 0, "title": "无效句柄"},
    ]

    filtered = dl.filter_external_window_entries(raw, own_pid=4242)

    assert [item["hwnd"] for item in filtered] == [0x11, 0x1B]
    assert filtered[0] == {
        "hwnd": 0x11,
        "title": "四海公考 · 资料分析直播课",
        "process_name": "chrome.exe",
        "pid": 6001,
    }
    assert filtered[1]["process_name"] == "msedge.exe"
    assert dl.filter_external_window_entries([], own_pid=1) == []
    assert dl.filter_external_window_entries(None, own_pid=1) == []  # type: ignore[arg-type]


def test_filter_external_window_entries_caps_at_thirty_items() -> None:
    """可绑定窗口清单最多 30 条，防止下拉浮层无限膨胀。"""
    raw = [_external_entry(0x1000 + idx, f"直播课窗口 {idx}", pid=7000 + idx) for idx in range(45)]
    filtered = dl.filter_external_window_entries(raw, own_pid=1)
    assert len(filtered) == 30
    assert filtered[0]["hwnd"] == 0x1000
    assert filtered[-1]["hwnd"] == 0x1000 + 29


def test_compute_external_snap_rect_is_seamless_with_dock() -> None:
    """外部软件矩形严格基于 rcWork 与伴学条无缝并排，绝不遮挡任务栏。"""
    work = dl.WindowRect(0, 0, 1920, 1032)

    right = dl.compute_external_snap_rect(work)
    assert right == dl.WindowRect(0, 0, 1540, 1032)
    assert right.right == dl.compute_dock_rect(work).x
    assert right.bottom <= work.bottom

    left = dl.compute_external_snap_rect(work, dock_side="left")
    assert left == dl.WindowRect(380, 0, 1540, 1032)
    assert left.x == dl.compute_dock_rect(work, side="left").right
    assert left.right == work.right

    # 超宽自定义宽度被夹紧在 520，剩余宽度仍 ≥ 480
    wide = dl.compute_external_snap_rect(work, dock_width=9999)
    assert wide.width == 1920 - dl.DOCK_MAX_WIDTH
    assert wide.x == 0

    # 极小宽度回落 340 下限
    narrow = dl.compute_external_snap_rect(work, dock_width=10)
    assert narrow.width == 1920 - dl.DOCK_MIN_WIDTH

    # 4K 副屏负坐标工作区
    secondary = dl.WindowRect(-2560, 0, 2560, 1400)
    assert dl.compute_external_snap_rect(secondary) == dl.WindowRect(-2560, 0, 2180, 1400)


def test_encode_captured_pil_image_blocks_black_frame() -> None:
    """纯黑画面（系统级防截屏）直接拦截：ok=False、black_screen_blocked=True、附契约中文提示。"""
    blocked = dl.encode_captured_pil_image(Image.new("RGB", (1600, 900), (0, 0, 0)))
    assert blocked == {
        "ok": False,
        "black_screen_blocked": True,
        "data_url": "",
        "width": 0,
        "height": 0,
        "size_kb": 0,
        "error": (
            "该外部软件可能开启了系统级防截屏保护（抓到的画面为纯黑），已阻止发送以免白白消耗 Token。"
            "建议开启「实时听课」或直接口述提问。"
        ),
    }

    # 近黑但不满足双阈值（有明显亮部）时不得误杀
    near_black = Image.new("RGB", (1600, 900), (0, 0, 0))
    near_black.paste((200, 200, 200), (0, 0, 200, 120))
    allowed = dl.encode_captured_pil_image(near_black)
    assert allowed["ok"] is True
    assert allowed["black_screen_blocked"] is False


def test_encode_captured_pil_image_scales_and_compresses_to_contract_limits() -> None:
    """正常画面等比缩至长边 ≤1280 并编码为 ≤1.55M 字符的 JPEG Data URL。"""
    result = dl.encode_captured_pil_image(_gradient_image())
    assert result["ok"] is True
    assert result["black_screen_blocked"] is False
    assert result["data_url"].startswith("data:image/jpeg;base64,")
    assert max(result["width"], result["height"]) == dl.CAPTURE_MAX_LONG_EDGE
    assert result["height"] == 720  # 2560×1440 等比缩至 1280×720
    assert 0 < len(result["data_url"]) <= dl.CAPTURE_MAX_DATA_URL_CHARS
    assert result["size_kb"] == int(round(len(result["data_url"]) / 1024))
    assert result["error"] == ""

    # 小图不放大
    small = dl.encode_captured_pil_image(_gradient_image(320, 200))
    assert (small["width"], small["height"]) == (320, 200)

    # 非 PIL / 空输入绝不崩溃
    broken = dl.encode_captured_pil_image(None)
    assert broken["ok"] is False and broken["black_screen_blocked"] is False
    assert re.search(r"[\u4e00-\u9fff]", broken["error"])
    assert dl.encode_captured_pil_image(object())["ok"] is False


def test_list_external_windows_filters_through_pure_function() -> None:
    """桥接层枚举后必须经 `filter_external_window_entries` 过滤掉本进程与系统壳窗口。"""
    backend = _FakeWin32Backend()
    backend.external_windows = [
        _external_entry(0x21, "夸克网盘 · 高数第 3 讲", process_name="chrome.exe", pid=9001),
        _external_entry(0x22, "Program Manager", process_name="explorer.exe", pid=9002),
        _external_entry(0x23, "极小浮窗", width=120, height=90),
    ]
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    listed = api.list_external_windows()
    assert [item["hwnd"] for item in listed] == [0x21]
    assert listed[0]["title"] == "夸克网盘 · 高数第 3 讲"

    # 后端枚举异常时安全返回空列表，绝不抛给前端
    class _BrokenBackend(_FakeWin32Backend):
        def enumerate_top_level_windows(self):
            raise OSError("enum boom")

    broken = dl.WindowControlApi(window=_FakeWindow(), backend=_BrokenBackend())
    assert broken.list_external_windows() == []


def test_snap_external_window_enters_dock_and_aligns_target() -> None:
    """一键并排：先贴边伴学条，再按 rcWork 精准把外部软件铺满另一侧。"""
    backend = _FakeWin32Backend(window_rect=dl.WindowRect(100, 80, 1440, 900))
    backend.valid_hwnds.add(0x9001)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    result = api.snap_external_window(0x9001, dock_side="right", dock_width=380)
    assert result["ok"] is True
    assert result["target_hwnd"] == 0x9001
    assert result["error"] == ""
    assert result["dock_state"] == _state(docked=True, dock_side="right", always_on_top=True)
    assert backend.snap_calls == [(0x9001, dl.WindowRect(0, 0, 1540, 1032))]
    # 主窗已贴紧右缘
    assert backend.window_rect == dl.WindowRect(1540, 0, 380, 1032)

    # 切到左侧：方向变化必须重新贴边，目标窗口让出 380px
    left = api.snap_external_window(0x9001, dock_side="left")
    assert left["ok"] is True
    assert left["dock_state"]["dock_side"] == "left"
    assert backend.snap_calls[-1] == (0x9001, dl.WindowRect(380, 0, 1540, 1032))
    assert backend.window_rect == dl.WindowRect(0, 0, 380, 1032)

    # 非法 / 已关闭句柄给出中文提示，且不触碰 Win32 定位
    snap_count = len(backend.snap_calls)
    invalid = api.snap_external_window("bad")  # type: ignore[arg-type]
    assert invalid["ok"] is False and invalid["target_hwnd"] == 0
    assert re.search(r"[\u4e00-\u9fff]", invalid["error"])
    closed = api.snap_external_window(0xDEAD)
    assert closed["ok"] is False
    assert closed["error"] == dl.WINDOW_CLOSED_DETAIL
    assert len(backend.snap_calls) == snap_count


def test_snap_external_window_surfaces_uipi_permission_hint() -> None:
    """管理员权限软件被 UIPI 拦截时，返回契约逐字中文引导而不是静默失败。"""
    backend = _FakeWin32Backend()
    backend.valid_hwnds.add(0x9002)
    backend.snap_error = dl.UIPI_DENIED_DETAIL
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    result = api.snap_external_window(0x9002)
    assert result["ok"] is False
    assert result["target_hwnd"] == 0x9002
    assert result["error"] == dl.UIPI_DENIED_DETAIL
    assert "管理员权限" in result["error"]
    assert result["dock_state"]["docked"] is True


def test_snap_external_window_reports_missing_work_area() -> None:
    """拿不到显示器工作区时明确提示手动拖动，绝不假装成功。"""
    backend = _FakeWin32Backend()
    backend.valid_hwnds.add(0x9003)
    backend.work_area = None  # type: ignore[assignment]
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    result = api.snap_external_window(0x9003)
    assert result["ok"] is False
    assert backend.snap_calls == []
    assert re.search(r"[\u4e00-\u9fff]", result["error"])


def test_capture_external_window_returns_compressed_image() -> None:
    """抓窗成功：按工作区裁边后抓图，返回 JPEG Data URL 与真实尺寸。"""
    backend = _FakeWin32Backend(work_area=dl.WindowRect(0, 0, 1920, 1032))
    backend.valid_hwnds.add(0x9101)
    backend.window_rect = dl.WindowRect(-40, 10, 1400, 900)  # 左侧略微离屏
    backend.grab_image = _gradient_image(800, 600)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    result = api.capture_external_window(0x9101)
    assert result["ok"] is True
    assert result["target_hwnd"] == 0x9101
    assert result["data_url"].startswith("data:image/jpeg;base64,")
    assert backend.grab_calls == [dl.WindowRect(0, 10, 1360, 900)]
    assert (result["width"], result["height"]) == (800, 600)


def test_capture_external_window_guards_minimized_black_and_broken() -> None:
    """最小化 / 纯黑防截屏 / 抓图失败 / 窗口关闭 / 非法句柄全部安全返回中文提示且绝不崩溃。"""
    backend = _FakeWin32Backend()
    backend.valid_hwnds.add(0x9201)
    api = dl.WindowControlApi(window=_FakeWindow(), backend=backend)

    backend.iconic = True
    minimized = api.capture_external_window(0x9201)
    assert minimized["ok"] is False
    assert minimized["error"] == dl.WINDOW_MINIMIZED_DETAIL
    assert backend.grab_calls == []

    backend.iconic = False
    backend.grab_image = Image.new("RGB", (1600, 900), (0, 0, 0))
    blocked = api.capture_external_window(0x9201)
    assert blocked["ok"] is False
    assert blocked["black_screen_blocked"] is True
    assert blocked["error"] == dl.BLACK_SCREEN_BLOCKED_DETAIL

    backend.grab_image = None
    unreadable = api.capture_external_window(0x9201)
    assert unreadable["ok"] is False
    assert unreadable["error"] == dl.CAPTURE_UNREADABLE_DETAIL

    assert api.capture_external_window(0xDEAD)["error"] == dl.WINDOW_CLOSED_DETAIL
    assert re.search(r"[\u4e00-\u9fff]", api.capture_external_window("x")["error"])  # type: ignore[arg-type]

    # 窗口整体在屏幕外（工作区无交集）时不抓图
    backend.valid_hwnds.add(0x9301)
    backend.window_rect = dl.WindowRect(5000, 5000, 800, 600)
    backend.grab_image = _gradient_image(100, 100)
    off_screen = api.capture_external_window(0x9301)
    assert off_screen["ok"] is False
    assert re.search(r"[\u4e00-\u9fff]", off_screen["error"])
