/**
 * 学习舱右侧「配套 PDF 讲义」同屏伴学面板（CabinHandoutPanel）。
 *
 * 职责：
 * 1. 未绑定讲义时提供双通道零拷贝绑定：
 *    - 桌面窗通过 `pickLocalFile('pdf')` 一键选择本地 PDF 并自动登记绑定（普通浏览器支持粘贴本地路径）；
 *    - 从现有学习资料库秒选已登记 PDF 一键绑定；
 * 2. 已绑定讲义时，顶部紧凑展示讲义名、当前页码与「更换 / 解绑」按钮，主体直接复用
 *    `PdfCabinViewer` 精简同屏模式（翻页、自适应宽缩放、断点自动保存、拍讲义页与框选公式发给视觉助教）。
 */

import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  FileText,
  FolderOpen,
  Link2Off,
  RefreshCw,
  Replace,
} from 'lucide-react';
import { useDesktopWindow } from '@/utils/desktopBridge';
import type { ResourceOut } from '@/types/api';
import type { CabinVisualAttachment } from '@/components/cabin/cabinUtils';
import { PdfCabinViewer } from '@/components/cabin/PdfCabinViewer';

export interface CabinHandoutPanelProps {
  /** 当前正在观看的主视频资料 */
  videoResource: ResourceOut;
  /** 已绑定的配套 PDF 讲义（未绑定时为 null） */
  handout: ResourceOut | null;
  /** 是否正在拉取绑定关系 */
  loading: boolean;
  /** 资料库中全部可选 PDF 文档列表 */
  pdfResources: ResourceOut[];
  /** 当前配套讲义实时阅读页码 */
  handoutPage: number;
  /** 绑定或解绑已有 PDF 资料 */
  onBindHandout: (handoutId: number | null) => Promise<void>;
  /** 零拷贝导入本地 PDF 并立即绑定至当前视频 */
  onImportAndBindPdf: (sourcePath: string) => Promise<void>;
  /** 讲义翻页/总页数断点回写同步 */
  onHandoutProgressSynced: (updated: ResourceOut) => void;
  /** 讲义翻页时同步页码给视觉助教融合开关 */
  onHandoutPageChange: (page: number) => void;
  /** 拍讲义页或框选讲义公式后附带到视觉助教 */
  onAttachVisual: (attachment: CabinVisualAttachment) => void;
  /** 讲义原文件缺失时重新定位路径 */
  onRelocateHandout: (resource: ResourceOut) => void;
  /** 轻提示通知 */
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

export function CabinHandoutPanel({
  videoResource,
  handout,
  loading,
  pdfResources,
  handoutPage,
  onBindHandout,
  onImportAndBindPdf,
  onHandoutProgressSynced,
  onHandoutPageChange,
  onAttachVisual,
  onRelocateHandout,
  onToast,
}: CabinHandoutPanelProps) {
  const { canPickLocalFile, pickLocalFile } = useDesktopWindow();

  const [pickerOpen, setPickerOpen] = useState<boolean>(false);
  const [manualPath, setManualPath] = useState<string>('');
  const [showManualInput, setShowManualInput] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  // 切换主视频时退出更换态并清空手动路径草稿
  useEffect(() => {
    setPickerOpen(false);
    setManualPath('');
    setShowManualInput(false);
  }, [videoResource.id]);

  /** 桌面窗原生选择本地 PDF 讲义，零拷贝登记并立即绑定。 */
  const handlePickLocalPdf = useCallback(async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const picked = await pickLocalFile('pdf');
      if (picked) {
        await onImportAndBindPdf(picked);
        setPickerOpen(false);
      }
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, onImportAndBindPdf, pickLocalFile]);

  /** 普通浏览器或手动输入模式提交本地 PDF 路径并绑定。 */
  const handleManualSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const cleaned = manualPath.trim().replace(/^["']|["']$/g, '');
      if (!cleaned) {
        onToast('请先输入或粘贴本地 PDF 讲义的完整文件路径', 'warning');
        return;
      }
      setBusyAction(true);
      try {
        await onImportAndBindPdf(cleaned);
        setManualPath('');
        setShowManualInput(false);
        setPickerOpen(false);
      } finally {
        setBusyAction(false);
      }
    },
    [manualPath, onImportAndBindPdf, onToast],
  );

  /** 从资料库一键绑定已有 PDF。 */
  const handleSelectExisting = useCallback(
    async (pdfId: number) => {
      if (busyAction) return;
      setBusyAction(true);
      try {
        await onBindHandout(pdfId);
        setPickerOpen(false);
      } finally {
        setBusyAction(false);
      }
    },
    [busyAction, onBindHandout],
  );

  /** 解绑当前配套讲义（绝不删 PDF 资料与原文件）。 */
  const handleUnbind = useCallback(async () => {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await onBindHandout(null);
      setPickerOpen(false);
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, onBindHandout]);

  if (loading) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-[length:var(--font-size-xs)]"
        style={{ color: 'var(--text-muted)' }}
      >
        <RefreshCw className="h-4 w-4 animate-spin" style={{ color: 'var(--accent)' }} />
        <span>正在加载本课配套讲义…</span>
      </div>
    );
  }

  // 未绑定或处于「更换讲义」选择态
  if (!handout || pickerOpen) {
    const manualVisible = !canPickLocalFile || showManualInput;
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
        <div className="flex flex-col gap-3">
          {handout && pickerOpen && (
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              className="inline-flex w-fit cursor-pointer items-center gap-1 text-[length:var(--font-size-xs)] font-semibold hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
              <span>返回当前讲义（{handout.title}）</span>
            </button>
          )}

          {/* 引导卡片 */}
          <div
            className="flex flex-col items-center gap-2.5 p-4 text-center"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div
              className="flex h-11 w-11 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <BookOpen className="h-5 w-5" strokeWidth={1.8} />
            </div>
            <div>
              <h3 className="m-0 text-[length:var(--font-size-sm)] font-semibold">
                {handout ? '更换本课配套 PDF 讲义' : '绑定配套 PDF 讲义 / PPT'}
              </h3>
              <p
                className="mt-1 text-[length:var(--font-size-xs)] leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                同屏对照看课与讲义，拍讲义公式或向视觉助教提问时自动融合讲义当前页正文（0 额外视觉 Token）。
              </p>
            </div>

            <div className="mt-1 flex w-full flex-col gap-2">
              {canPickLocalFile && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handlePickLocalPdf()}
                  className="cabin-tool-btn cabin-tool-btn-primary w-full justify-center py-2"
                >
                  <FolderOpen className="h-4 w-4" strokeWidth={2} />
                  <span>{busyAction ? '正在导入并绑定…' : '选择本地 PDF 讲义（零拷贝）'}</span>
                </button>
              )}

              {canPickLocalFile && !showManualInput && (
                <button
                  type="button"
                  onClick={() => setShowManualInput(true)}
                  className="cursor-pointer text-[11px] font-medium hover:underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  或手动粘贴本地 PDF 文件路径
                </button>
              )}

              {manualVisible && (
                <form onSubmit={handleManualSubmit} className="flex flex-col gap-2 text-left">
                  <label
                    htmlFor="cabin-handout-manual-path"
                    className="text-[11px] font-semibold"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    粘贴本地 PDF 完整路径（零拷贝登记并立即绑定）
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="cabin-handout-manual-path"
                      type="text"
                      value={manualPath}
                      onChange={(e) => setManualPath(e.target.value)}
                      placeholder="粘贴 .pdf 文件路径（支持自动去首尾引号）"
                      className="cabin-focus-ring min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[11.5px]"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface-elevated)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      type="submit"
                      disabled={busyAction || !manualPath.trim()}
                      className="cabin-tool-btn cabin-tool-btn-primary shrink-0"
                    >
                      <span>{busyAction ? '绑定中…' : '导入绑定'}</span>
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>

          {/* 从资料库挑选已有 PDF */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span
                className="text-[length:var(--font-size-xs)] font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                从资料库挑选已有 PDF（{pdfResources.length}）
              </span>
            </div>

            {pdfResources.length === 0 ? (
              <div
                className="px-3 py-5 text-center text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-md)',
                  border: '1px dashed var(--border-default)',
                  color: 'var(--text-muted)',
                }}
              >
                资料库中还没有 PDF 文档，点击上方按钮即可零拷贝导入并绑定。
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {pdfResources.map((pdf) => {
                  const isCurrent = handout?.id === pdf.id;
                  const totalPages = Math.round(pdf.total_value || 0);
                  return (
                    <button
                      key={pdf.id}
                      type="button"
                      disabled={busyAction}
                      onClick={() => void handleSelectExisting(pdf.id)}
                      className={`cabin-resource-card flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left disabled:opacity-50 ${
                        isCurrent ? 'cabin-resource-card-active' : ''
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="flex h-7 w-7 shrink-0 items-center justify-center"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'var(--bg-surface-subtle)',
                            color: 'var(--accent)',
                          }}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={2} />
                        </span>
                        <div className="min-w-0">
                          <div
                            className="truncate text-[length:var(--font-size-xs)] font-semibold"
                            title={pdf.title}
                          >
                            {pdf.title}
                          </div>
                          <div
                            className="flex items-center gap-2 text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <span>
                              {totalPages > 0 ? `共 ${totalPages} 页` : 'PDF 讲义'}
                            </span>
                            {!pdf.file_exists && (
                              <span
                                className="inline-flex items-center gap-0.5"
                                style={{ color: 'var(--status-off)' }}
                              >
                                <AlertTriangle className="h-3 w-3" strokeWidth={2} />
                                <span>文件已移动</span>
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      <span
                        className="shrink-0 px-2 py-0.5 text-[11px] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: isCurrent ? 'var(--accent)' : 'var(--accent-soft)',
                          color: isCurrent ? 'var(--text-on-accent)' : 'var(--accent)',
                        }}
                      >
                        {isCurrent ? '当前讲义' : '绑定'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const totalPages = Math.round(handout.total_value || 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ==================== 顶部紧凑讲义控制条 ==================== */}
      <div
        className="flex items-center justify-between gap-2 px-3 py-2"
        style={{
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--bg-surface-subtle)',
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <FileText
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: 'var(--accent)' }}
            strokeWidth={2}
          />
          <span
            className="truncate text-[length:var(--font-size-xs)] font-semibold"
            title={handout.title}
          >
            {handout.title}
          </span>
          <span
            className="shrink-0 px-1.5 py-0.2 font-mono text-[10.5px] font-semibold"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            {totalPages > 0 ? `第 ${handoutPage}/${totalPages} 页` : `第 ${handoutPage} 页`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={busyAction}
            onClick={() => setPickerOpen(true)}
            title="更换其他配套 PDF 讲义"
            className="inline-flex cursor-pointer items-center gap-1 px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-xs)',
              border: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--bg-surface-elevated)',
              color: 'var(--text-secondary)',
            }}
          >
            <Replace className="h-3 w-3" strokeWidth={2} />
            <span>更换</span>
          </button>

          <button
            type="button"
            disabled={busyAction}
            onClick={() => void handleUnbind()}
            title="解除本视频与该讲义的绑定（绝不删除 PDF 文件）"
            className="inline-flex cursor-pointer items-center gap-1 px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-xs)',
              border: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--bg-surface-elevated)',
              color: 'var(--text-muted)',
            }}
          >
            <Link2Off className="h-3 w-3" strokeWidth={2} />
            <span>解绑</span>
          </button>
        </div>
      </div>

      {/* ==================== 复用 PdfCabinViewer 精简同屏模式 ==================== */}
      <PdfCabinViewer
        resource={handout}
        seekSignal={null}
        shortcutsDisabled
        compact
        onProgressSynced={onHandoutProgressSynced}
        onAnchorChange={onHandoutPageChange}
        onTakeNoteAt={() => undefined}
        onAttachVisual={onAttachVisual}
        onRelocateFile={onRelocateHandout}
        onToast={onToast}
      />
    </div>
  );
}
