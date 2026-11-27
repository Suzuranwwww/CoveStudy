/**
 * 学习舱时间戳 / 页码笔记面板（CabinNotesPanel · 100% 离线可用）。
 *
 * 职责：
 * 1. 快速记录当前播放时间戳或 PDF 页码的学习笔记，支持一键抓取当前字幕/PDF 原文摘录；
 * 2. 点击任意笔记的时间戳或页码胶囊，左侧视频/PDF 瞬间跳转到对应时刻或页码；
 * 3. 支持原位编辑、安全删除，以及「转存为学习认知卡」（写入 `POST /api/reflections` 并联动刷新日历时光机）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookMarked,
  Check,
  Clock,
  FileText,
  Pencil,
  Plus,
  Quote,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import type { ResourceNoteOut, ResourceOut } from '@/types/api';
import { formatAnchorLabel } from '@/components/cabin/cabinUtils';

export interface CabinNotesPanelProps {
  resource: ResourceOut;
  notes: ResourceNoteOut[];
  loading: boolean;
  /** 左侧播放器/PDF 的实时锚点（视频秒数或 PDF 页码） */
  liveAnchor: number;
  /** 用户在左侧点击「记此刻笔记」时下发的锁定锚点信号 */
  composeRequest: { anchorValue: number; seq: number } | null;
  onJumpTo: (anchorValue: number) => void;
  onNotesChanged: (nextNotes: ResourceNoteOut[]) => void;
  /** 转存认知卡成功后通知 App 同步刷新首页日历与复盘统计 */
  onReflectionCreated?: () => void;
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

export function CabinNotesPanel({
  resource,
  notes,
  loading,
  liveAnchor,
  composeRequest,
  onJumpTo,
  onNotesChanged,
  onReflectionCreated,
  onToast,
}: CabinNotesPanelProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [lockedAnchor, setLockedAnchor] = useState<number | null>(null);
  const [content, setContent] = useState<string>('');
  const [quoteText, setQuoteText] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [quoting, setQuoting] = useState<boolean>(false);

  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [editContent, setEditContent] = useState<string>('');
  const [editQuote, setEditQuote] = useState<string>('');
  const [savingEdit, setSavingEdit] = useState<boolean>(false);

  const [promotingId, setPromotingId] = useState<number | null>(null);
  const [promotedIds, setPromotedIds] = useState<Set<number>>(new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  // 切换资料时重置草稿与编辑态
  useEffect(() => {
    setLockedAnchor(null);
    setContent('');
    setQuoteText('');
    setEditingNoteId(null);
    setConfirmDeleteId(null);
    setPromotedIds(new Set());
  }, [resource.id]);

  // 响应左侧工具条「记此刻笔记 / 记本页笔记」
  useEffect(() => {
    if (!composeRequest) return;
    setLockedAnchor(composeRequest.anchorValue);
    window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 60);
  }, [composeRequest]);

  const effectiveAnchor = lockedAnchor ?? liveAnchor;
  const effectiveLabel = formatAnchorLabel(resource.resource_type, effectiveAnchor);

  /** 一键抓取当前时刻字幕或当前 PDF 页正文作为原文摘录（0 Token 本地抽取）。 */
  const handlePullExcerpt = useCallback(async () => {
    setQuoting(true);
    try {
      const ctx = await api.getResourceContext(resource.id, {
        at: effectiveAnchor,
        window: resource.resource_type === 'video' ? 18 : 0,
      });
      if (!ctx.has_text) {
        onToast(
          resource.resource_type === 'video'
            ? '当前时刻附近暂无可用外挂字幕'
            : '当前页未提取到可选正文（疑似扫描版图片）',
          'info',
        );
        return;
      }

      let excerpt = '';
      if (resource.resource_type === 'video' && ctx.segments.length > 0) {
        // 优先取离当前秒数最近的 2~3 条字幕句
        const sorted = [...ctx.segments].sort(
          (a, b) => Math.abs(a.start - effectiveAnchor) - Math.abs(b.start - effectiveAnchor),
        );
        const picked = sorted
          .slice(0, 3)
          .sort((a, b) => a.start - b.start)
          .map((seg) => seg.text)
          .join(' ');
        excerpt = picked.slice(0, 500);
      } else {
        excerpt = ctx.text.slice(0, 500);
      }

      setQuoteText(excerpt);
      onToast('已带入当前原文摘录', 'success');
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '拉取原文摘录失败'), 'error');
    } finally {
      setQuoting(false);
    }
  }, [effectiveAnchor, onToast, resource.id, resource.resource_type]);

  /** 保存一条新笔记并按锚点升序插入列表。 */
  const handleCreateNote = useCallback(async () => {
    const trimmed = content.trim();
    if (!trimmed) {
      onToast('请先写下一点笔记内容再保存', 'warning');
      textareaRef.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.createResourceNote(resource.id, {
        content: trimmed,
        anchor_type: resource.resource_type === 'pdf' ? 'page' : 'time',
        anchor_value: effectiveAnchor,
        anchor_label: effectiveLabel,
        quote_text: quoteText.trim(),
      });
      const next = [...notes, created].sort(
        (a, b) => a.anchor_value - b.anchor_value || a.id - b.id,
      );
      onNotesChanged(next);
      setContent('');
      setQuoteText('');
      setLockedAnchor(null);
      onToast(`已保存 ${created.anchor_label} 处笔记`, 'success');
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '保存笔记失败，请稍后重试'), 'error');
    } finally {
      setSubmitting(false);
    }
  }, [
    content,
    effectiveAnchor,
    effectiveLabel,
    notes,
    onNotesChanged,
    onToast,
    quoteText,
    resource.id,
    resource.resource_type,
  ]);

  const startEdit = useCallback((note: ResourceNoteOut) => {
    setEditingNoteId(note.id);
    setEditContent(note.content);
    setEditQuote(note.quote_text);
    setConfirmDeleteId(null);
  }, []);

  const handleSaveEdit = useCallback(
    async (noteId: number) => {
      const trimmed = editContent.trim();
      if (!trimmed) {
        onToast('笔记正文不能为空', 'warning');
        return;
      }
      setSavingEdit(true);
      try {
        const updated = await api.updateResourceNote(noteId, {
          content: trimmed,
          quote_text: editQuote.trim(),
        });
        onNotesChanged(notes.map((n) => (n.id === noteId ? updated : n)));
        setEditingNoteId(null);
        onToast('笔记已更新', 'success');
      } catch (error) {
        onToast(getFriendlyErrorMessage(error, '更新笔记失败'), 'error');
      } finally {
        setSavingEdit(false);
      }
    },
    [editContent, editQuote, notes, onNotesChanged, onToast],
  );

  const handleDeleteNote = useCallback(
    async (noteId: number) => {
      try {
        await api.deleteResourceNote(noteId);
        onNotesChanged(notes.filter((n) => n.id !== noteId));
        setConfirmDeleteId(null);
        onToast('已删除该条笔记', 'info');
      } catch (error) {
        onToast(getFriendlyErrorMessage(error, '删除笔记失败'), 'error');
      }
    },
    [notes, onNotesChanged, onToast],
  );

  /** 一键将单条学习笔记转存为当日「学习认知卡」（联动日历时光机与 AI 伴学记忆）。 */
  const handlePromoteToCard = useCallback(
    async (note: ResourceNoteOut) => {
      setPromotingId(note.id);
      try {
        const header = `【${resource.title} · ${note.anchor_label}】`;
        const quoteBlock = note.quote_text ? `\n摘录：${note.quote_text}` : '';
        const cardBody = `${header}\n${note.content}${quoteBlock}`.slice(0, 1950);

        await api.createReflection({
          goal_id: resource.goal_id,
          user_note: `${header} ${note.content}`.slice(0, 1950),
          knowledge_card: cardBody,
          mastery_level: 2,
        });
        setPromotedIds((prev) => new Set(prev).add(note.id));
        onReflectionCreated?.();
        onToast('已转存为今日学习认知卡，可在首页日历与 AI 伴学随时回看', 'success');
      } catch (error) {
        onToast(getFriendlyErrorMessage(error, '转存学习认知卡失败'), 'error');
      } finally {
        setPromotingId(null);
      }
    },
    [onReflectionCreated, onToast, resource.goal_id, resource.title],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ==================== 顶部快速记笔记输入区 ==================== */}
      <div
        className="flex flex-col gap-2 p-3"
        style={{
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--bg-surface-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 font-mono text-[length:var(--font-size-xs)] font-semibold"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              {resource.resource_type === 'pdf' ? (
                <FileText className="h-3 w-3" strokeWidth={2} />
              ) : (
                <Clock className="h-3 w-3" strokeWidth={2} />
              )}
              <span>{effectiveLabel}</span>
            </span>
            {lockedAnchor !== null && (
              <button
                type="button"
                onClick={() => setLockedAnchor(null)}
                title="恢复跟随当前实时进度"
                className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap text-[11px] hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                <RefreshCw className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                <span>同步实时</span>
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={quoting}
            onClick={() => void handlePullExcerpt()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{
              borderRadius: 'var(--radius-xs)',
              border: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--bg-surface-elevated)',
              color: 'var(--text-secondary)',
            }}
            title="0 Token 抓取当前时间点字幕或当前页 PDF 文本作为笔记摘录"
          >
            <Quote className="h-3 w-3" strokeWidth={2} />
            <span>{quoting ? '抓取中…' : '带入原文摘录'}</span>
          </button>
        </div>

        {quoteText && (
          <div
            className="relative flex items-start gap-2 px-2.5 py-1.5 text-[11.5px]"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--bg-surface)',
              borderLeft: '3px solid var(--accent)',
              borderTop: '1px solid var(--border-subtle)',
              borderRight: '1px solid var(--border-subtle)',
              borderBottom: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <p className="line-clamp-3 flex-1 leading-relaxed">{quoteText}</p>
            <button
              type="button"
              onClick={() => setQuoteText('')}
              aria-label="清除摘录"
              className="shrink-0 cursor-pointer p-0.5 hover:opacity-80"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="h-3 w-3" strokeWidth={2} />
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={3}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleCreateNote();
            }
          }}
          placeholder={`记录 ${effectiveLabel} 处的思考、疑问或核心结论…（Ctrl+Enter 快速保存）`}
          className="cabin-focus-ring w-full resize-none px-3 py-2 text-[length:var(--font-size-sm)] leading-relaxed"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface-elevated)',
            border: '1px solid var(--border-default)',
            color: 'var(--text-primary)',
          }}
        />

        <div className="flex items-center justify-between">
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            离线直存本地数据库 · 点击时间/页码胶囊瞬时回跳
          </span>
          <button
            type="button"
            disabled={submitting || !content.trim()}
            onClick={() => void handleCreateNote()}
            className="cabin-tool-btn cabin-tool-btn-primary"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            <span>{submitting ? '保存中…' : '保存笔记'}</span>
          </button>
        </div>
      </div>

      {/* ==================== 笔记时间轴列表 ==================== */}
      <div className="flex-1 overflow-y-auto p-3">
        {loading ? (
          <div
            className="flex h-36 items-center justify-center gap-2 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <RefreshCw className="h-4 w-4 animate-spin" />
            <span>正在加载本资料笔记…</span>
          </div>
        ) : notes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
            <BookMarked
              className="h-8 w-8"
              style={{ color: 'var(--text-muted)', opacity: 0.6 }}
              strokeWidth={1.6}
            />
            <p className="text-[length:var(--font-size-sm)] font-medium">还没有时间戳/页码笔记</p>
            <p
              className="max-w-[240px] text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              遇到关键推导或好例题时，点下方「记此刻笔记」或在上方直接记录，以后一点胶囊就能秒回现场。
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {notes.map((note) => {
              const isEditing = editingNoteId === note.id;
              const isPromoted = promotedIds.has(note.id);
              const isDeleting = confirmDeleteId === note.id;

              return (
                <article
                  key={note.id}
                  className="cabin-reveal flex flex-col gap-2 p-3"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                    border: '1px solid var(--border-subtle)',
                    boxShadow: 'var(--shadow-xs)',
                  }}
                >
                  {/* 顶部锚点胶囊与操作按钮 */}
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onJumpTo(note.anchor_value)}
                      className="cabin-anchor-pill"
                      title={`点击跳转到 ${note.anchor_label}`}
                    >
                      {note.anchor_type === 'page' ? (
                        <FileText className="h-3 w-3" strokeWidth={2} />
                      ) : (
                        <Clock className="h-3 w-3" strokeWidth={2} />
                      )}
                      <span>{note.anchor_label || formatAnchorLabel(resource.resource_type, note.anchor_value)}</span>
                    </button>

                    {!isEditing && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={promotingId === note.id}
                          onClick={() => void handlePromoteToCard(note)}
                          title="将此笔记转存为今日学习认知卡（同步至首页日历时光机）"
                          className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            color: isPromoted ? 'var(--status-on)' : 'var(--accent)',
                            border: `1px solid ${isPromoted ? 'var(--status-on-border)' : 'var(--accent-border)'}`,
                            backgroundColor: isPromoted ? 'var(--status-on-soft)' : 'transparent',
                          }}
                        >
                          {isPromoted ? (
                            <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                          ) : (
                            <BookMarked className="h-3 w-3 shrink-0" strokeWidth={2} />
                          )}
                          <span>{isPromoted ? '已存认知卡' : '转存认知卡'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => startEdit(note)}
                          title="编辑笔记"
                          className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <Pencil className="h-3.5 w-3.5" strokeWidth={2} />
                        </button>

                        {isDeleting ? (
                          <div className="inline-flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleDeleteNote(note.id)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[11px] font-semibold"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--status-bad)',
                                color: 'var(--text-on-accent)',
                              }}
                            >
                              确认删
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-1 py-0.5 text-[11px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(note.id)}
                            title="删除笔记"
                            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 正文或原位编辑态 */}
                  {isEditing ? (
                    <div className="flex flex-col gap-2">
                      <textarea
                        rows={3}
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        className="cabin-focus-ring w-full resize-none px-2.5 py-1.5 text-[length:var(--font-size-sm)]"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      <input
                        type="text"
                        value={editQuote}
                        onChange={(e) => setEditQuote(e.target.value)}
                        placeholder="可选：原文摘录"
                        className="cabin-focus-ring w-full px-2.5 py-1 text-[length:var(--font-size-xs)]"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingNoteId(null)}
                          className="cabin-tool-btn"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={savingEdit}
                          onClick={() => void handleSaveEdit(note.id)}
                          className="cabin-tool-btn cabin-tool-btn-primary"
                        >
                          <Save className="h-3.5 w-3.5" strokeWidth={2} />
                          <span>{savingEdit ? '保存中…' : '保存修改'}</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p
                        data-selectable="true"
                        className="whitespace-pre-wrap text-[length:var(--font-size-sm)] leading-relaxed"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {note.content}
                      </p>
                      {note.quote_text && (
                        <blockquote
                          data-selectable="true"
                          className="m-0 px-2.5 py-1.5 text-[length:var(--font-size-xs)] leading-relaxed"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'var(--bg-surface-subtle)',
                            borderLeft: '2.5px solid var(--border-strong)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {note.quote_text}
                        </blockquote>
                      )}
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
