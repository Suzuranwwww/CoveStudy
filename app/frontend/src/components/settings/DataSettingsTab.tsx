/**
 * 设置中心「数据与备份」页签（DataSettingsTab）。
 *
 * 职责：
 * 1. 清晰传达本地数据主权理念：全部学习记录与设置存储在用户本机 SQLite，绝不上传云端；
 * 2. 展示实时学习数据概览（历史累计专注时长、已完成段数、总记录段数、连续专注天数）；
 * 3. 提供「一键导出 JSON 备份」功能（通过 fetch 转 Blob 命名 `study-backup-YYYYMMDD.json` 静默下载，
 *    避免页面跳转到空白页，并明确提示已自动剔除全部明文 API 密钥）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AudioLines,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Download,
  Flame,
  FolderOpen,
  HardDrive,
  Layers,
  Loader2,
  Lock,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import type { AsrEngineStatusOut } from '@/types/api';

const EXPORT_TIMEOUT_MS = 15000;
const ASR_POLL_INTERVAL_MS = 1000;

function getAsrStageLabel(status: AsrEngineStatusOut): string {
  switch (status.stage) {
    case 'installing_packages':
      return '正在安装本地语音组件（av / sherpa-onnx）…';
    case 'downloading_model':
      return '正在下载 SenseVoice-Small int8 语音模型（国内镜像）…';
    case 'ready':
      return '离线听课引擎已就绪，可用于学习舱精准听课总结';
    case 'failed':
      return status.error || '安装未完成，请检查网络后重试';
    case 'cancelled':
      return '上次安装已取消，随时可重新开始';
    case 'idle':
    default:
      return status.ready ? '离线听课引擎已就绪' : '尚未安装，按需一键选装（约 230MB）';
  }
}

/** 格式化累计分钟数为直观的中文时长表达。 */
function formatTotalDuration(totalMins: number): string {
  const safe = Math.max(0, Math.round(totalMins));
  if (safe < 60) {
    return `${safe} 分钟`;
  }
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  return mins === 0 ? `${hours} 小时` : `${hours} 小时 ${mins} 分钟`;
}

/** 生成本地日期戳 YYYYMMDD（严格使用本机时区，避免 UTC 偏移）。 */
function getLocalDateStamp(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function DataSettingsTab() {
  const { homeSummary, backendOnline, refreshHomeSummary, showToast } = useApp();
  const [exporting, setExporting] = useState<boolean>(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [lastExportName, setLastExportName] = useState<string | null>(null);

  // 选装离线听课引擎状态与空间管理
  const [asrStatus, setAsrStatus] = useState<AsrEngineStatusOut | null>(null);
  const [asrLoading, setAsrLoading] = useState<boolean>(false);
  const [asrActionBusy, setAsrActionBusy] = useState<boolean>(false);
  const [asrError, setAsrError] = useState<string | null>(null);
  const [showAsrLogs, setShowAsrLogs] = useState<boolean>(false);
  const [confirmUninstallAsr, setConfirmUninstallAsr] = useState<boolean>(false);
  const wasInstallingRef = useRef<boolean>(false);

  const fetchAsrStatus = useCallback(async (silent = false) => {
    if (!silent) setAsrLoading(true);
    try {
      const next = await api.getAsrStatus();
      setAsrStatus(next);
      setAsrError(null);
      if (wasInstallingRef.current && !next.installing) {
        if (next.ready) {
          showToast('离线听课引擎已安装就绪，可在学习舱使用精准听课总结', 'success');
        } else if (next.stage === 'cancelled') {
          showToast('已取消离线听课引擎安装', 'info');
        } else if (next.stage === 'failed' && next.error) {
          showToast(next.error, 'error');
        }
      }
      wasInstallingRef.current = next.installing;
    } catch (error) {
      if (!silent) {
        setAsrError(getFriendlyErrorMessage(error, '读取离线听课引擎状态失败'));
      }
    } finally {
      if (!silent) setAsrLoading(false);
    }
  }, [showToast]);

  // 进入页签时静默刷新一次最新汇总数据与离线听课引擎状态
  useEffect(() => {
    void refreshHomeSummary();
    if (backendOnline) {
      void fetchAsrStatus(false);
    }
  }, [backendOnline, fetchAsrStatus, refreshHomeSummary]);

  // 安装进行中每 1 秒轮询字节级进度与日志尾行
  useEffect(() => {
    if (!backendOnline || !asrStatus?.installing) return;
    const timer = window.setInterval(() => {
      void fetchAsrStatus(true);
    }, ASR_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [asrStatus?.installing, backendOnline, fetchAsrStatus]);

  const handleInstallAsr = async () => {
    if (asrActionBusy || !backendOnline) return;
    setAsrActionBusy(true);
    setAsrError(null);
    setConfirmUninstallAsr(false);
    try {
      const next = await api.installAsr({ model_name: 'sensevoice-small' });
      wasInstallingRef.current = next.installing;
      setAsrStatus(next);
      if (next.ready) {
        showToast('离线听课引擎已就绪', 'success');
      } else {
        showToast('已开始后台安装离线听课引擎（约 230MB）', 'info');
      }
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '启动离线听课引擎安装失败，请稍后重试');
      setAsrError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrActionBusy(false);
    }
  };

  const handleCancelAsrInstall = async () => {
    if (asrActionBusy || !backendOnline) return;
    setAsrActionBusy(true);
    try {
      const next = await api.cancelAsrInstall();
      wasInstallingRef.current = next.installing;
      setAsrStatus(next);
      showToast('已请求取消安装，正在清理临时文件', 'info');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '取消安装失败，请稍后重试');
      setAsrError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrActionBusy(false);
    }
  };

  const handleDeleteAsrModel = async () => {
    if (asrActionBusy || !backendOnline) return;
    setAsrActionBusy(true);
    setAsrError(null);
    try {
      const res = await api.deleteAsrModel();
      setConfirmUninstallAsr(false);
      await fetchAsrStatus(true);
      showToast(
        `已卸载本地语音模型，释放 ${res.freed_mb.toFixed(1)} MB 磁盘空间`,
        'success',
      );
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '卸载本地语音模型失败，请稍后重试');
      setAsrError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrActionBusy(false);
    }
  };

  const handleExportBackup = async () => {
    setExporting(true);
    setExportError(null);

    const controller = new AbortController();
    const timerId = window.setTimeout(() => controller.abort(), EXPORT_TIMEOUT_MS);

    try {
      const response = await fetch(api.getDataExportUrl(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '导出备份失败，请确认本地学习服务运行正常后重试。';
        try {
          const errJson = (await response.json()) as { detail?: unknown };
          if (typeof errJson.detail === 'string' && errJson.detail.trim()) {
            detail = errJson.detail.trim();
          }
        } catch {
          // 忽略非 JSON 错误体
        }
        throw new Error(detail);
      }

      const blob = await response.blob();
      const filename = `study-backup-${getLocalDateStamp()}.json`;
      const objectUrl = window.URL.createObjectURL(blob);

      try {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        window.setTimeout(() => window.URL.revokeObjectURL(objectUrl), 1000);
      }

      setLastExportName(filename);
      showToast(`已导出本地备份文件 ${filename}`, 'success');
    } catch (error) {
      let message: string;
      if (error instanceof DOMException && error.name === 'AbortError') {
        message = '导出备份请求超时，请稍后重试。';
      } else {
        message = getFriendlyErrorMessage(
          error,
          '导出备份失败，请确认本地服务已正常启动后重试。',
        );
      }
      setExportError(message);
      showToast(message, 'error');
    } finally {
      window.clearTimeout(timerId);
      setExporting(false);
    }
  };

  const statsCards = [
    {
      label: '历史累计专注',
      value: homeSummary ? formatTotalDuration(homeSummary.total_focus_mins) : '--',
      sub: homeSummary ? `共 ${homeSummary.total_focus_mins} 分钟` : '等待同步',
      icon: Clock,
    },
    {
      label: '已完成专注段',
      value: homeSummary ? `${homeSummary.completed_sessions} 段` : '--',
      sub: '按计划完整达成',
      icon: CheckCircle2,
    },
    {
      label: '总记录段数',
      value: homeSummary ? `${homeSummary.total_sessions} 段` : '--',
      sub: '含中途提前结束的记录',
      icon: Layers,
    },
    {
      label: '连续专注天数',
      value: homeSummary ? `${homeSummary.streak_days} 天` : '--',
      sub: '每日持续积累',
      icon: Flame,
    },
  ];

  return (
    <div className="space-y-6">
      {/* 区块 1：本地数据主权说明 */}
      <section
        className="flex items-start gap-3.5 p-4"
        style={{
          backgroundColor: 'var(--status-on-soft)',
          border: '1px solid var(--status-on-border)',
          borderRadius: 'var(--radius-lg)',
        }}
      >
        <span
          className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--status-on-border)',
            borderRadius: 'var(--radius-md)',
            color: 'var(--status-on)',
          }}
        >
          <ShieldCheck className="h-5 w-5" strokeWidth={2} />
        </span>

        <div className="min-w-0">
          <h3 className="m-0 text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
            100% 本地数据主权，绝无云端上传
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
            你的全部专注记录、月历足迹、主题外观与模型配置均保存在本机 SQLite 数据库（
            <code className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
              data/ai_study.db
            </code>
            ）中，不依赖任何云账号，也不会向第三方服务器上传你的个人学习数据。
          </p>
        </div>
      </section>

      {/* 区块 2：实时数据概览 */}
      <section aria-labelledby="data-overview-heading">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3
              id="data-overview-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Database className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>实时数据概览</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              以下统计直接读取自当前本机数据库。
            </p>
          </div>

          <span
            className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium"
            style={{
              backgroundColor: backendOnline
                ? 'var(--bg-surface-subtle)'
                : 'var(--status-off-soft)',
              border: `1px solid ${backendOnline ? 'var(--border-subtle)' : 'var(--status-off-border)'}`,
              color: backendOnline ? 'var(--text-secondary)' : 'var(--status-off)',
            }}
          >
            <HardDrive className="h-3 w-3" strokeWidth={2} />
            <span>{backendOnline ? 'SQLite 本地存储正常' : '本地服务未连接'}</span>
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3">
          {statsCards.map((card) => {
            const Icon = card.icon;
            return (
              <div
                key={card.label}
                className="flex flex-col justify-between gap-2 p-3.5"
                style={{
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
                    {card.label}
                  </span>
                  <Icon className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                </div>
                <div>
                  <div className="font-[family-name:var(--font-mono)] text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {card.value}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {card.sub}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 区块 3：离线听课引擎（选装）空间管理 */}
      <section
        aria-labelledby="asr-engine-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div
          className="flex flex-col gap-3.5 p-4"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: `1px solid ${
              asrStatus?.ready ? 'var(--status-on-border)' : 'var(--border-default)'
            }`,
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3
                  id="asr-engine-heading"
                  className="m-0 inline-flex items-center gap-2 text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]"
                >
                  <AudioLines className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
                  <span>离线听课引擎（选装）</span>
                </h3>

                <span
                  className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  SenseVoice-Small ONNX int8
                </span>

                {asrLoading && !asrStatus ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                    <span>检测中…</span>
                  </span>
                ) : asrStatus?.installing ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                    <span>安装中 · {asrStatus.progress_pct}%</span>
                  </span>
                ) : asrStatus?.ready ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                    style={{
                      backgroundColor: 'var(--status-on-soft)',
                      border: '1px solid var(--status-on-border)',
                      color: 'var(--status-on)',
                    }}
                  >
                    <CheckCircle2 className="h-3 w-3" strokeWidth={2} />
                    <span>已就绪</span>
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <span>未安装</span>
                  </span>
                )}
              </div>

              <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                用于学习舱「精准听课总结」本机 0 元离线语音转字幕（阿里 SenseVoice-Small int8 + Silero VAD，国内镜像免翻墙，无需 ffmpeg，随时可卸载）。
              </p>

              {/* 磁盘占用与相对目录信息 */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <HardDrive className="h-3.5 w-3.5 text-[var(--text-muted)]" strokeWidth={2} />
                  <span>实际占用：</span>
                  <strong className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                    {asrStatus
                      ? asrStatus.model_size_mb > 0
                        ? `${asrStatus.model_size_mb.toFixed(1)} MB`
                        : '0 MB'
                      : '--'}
                  </strong>
                </span>

                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" strokeWidth={2} />
                  <span>目录：</span>
                  <code className="truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-primary)]">
                    {asrStatus?.install_dir || 'data/models/asr/sensevoice-small'}
                  </code>
                </span>
              </div>
            </div>

            {/* 操作按钮组：未就绪一键安装 / 安装中取消 / 已下载一键卸载 */}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {asrStatus?.installing ? (
                <button
                  type="button"
                  disabled={asrActionBusy || !backendOnline}
                  onClick={() => void handleCancelAsrInstall()}
                  className="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-semibold transition-colors hover:bg-[var(--status-bad-soft)] disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--status-bad-border)',
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--status-bad)',
                  }}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>取消安装</span>
                </button>
              ) : (
                <>
                  {!asrStatus?.ready && (
                    <button
                      type="button"
                      disabled={asrActionBusy || asrLoading || !backendOnline}
                      onClick={() => void handleInstallAsr()}
                      className="flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--accent)',
                        color: 'var(--text-on-accent)',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      {asrActionBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                      ) : (
                        <Download className="h-3.5 w-3.5" strokeWidth={2} />
                      )}
                      <span>一键安装（约 230MB）</span>
                    </button>
                  )}

                  {asrStatus && (asrStatus.model_ready || asrStatus.model_size_mb > 0) && (
                    confirmUninstallAsr ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={asrActionBusy}
                          onClick={() => void handleDeleteAsrModel()}
                          className="cursor-pointer px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--status-bad)',
                            color: 'var(--text-on-accent)',
                            borderRadius: 'var(--radius-sm)',
                          }}
                        >
                          {asrActionBusy ? '卸载中…' : '确认卸载释放空间'}
                        </button>
                        <button
                          type="button"
                          disabled={asrActionBusy}
                          onClick={() => setConfirmUninstallAsr(false)}
                          className="cursor-pointer px-2 py-1.5 text-[length:var(--font-size-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={asrActionBusy || !backendOnline}
                        onClick={() => setConfirmUninstallAsr(true)}
                        className="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--status-bad-soft)] disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-sm)',
                          color: 'var(--status-bad)',
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
                        <span>一键卸载模型释放空间</span>
                      </button>
                    )
                  )}
                </>
              )}
            </div>
          </div>

          {/* 安装中进度条与可折叠日志 */}
          {asrStatus?.installing && (
            <div
              className="space-y-2 p-3"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--font-size-xs)]">
                <span className="font-medium text-[var(--text-primary)]">
                  {getAsrStageLabel(asrStatus)}
                </span>
                <span
                  className="font-[family-name:var(--font-mono)] font-semibold"
                  style={{ color: 'var(--accent)' }}
                >
                  {asrStatus.downloaded_mb.toFixed(1)} / {asrStatus.total_mb.toFixed(1)} MB ·{' '}
                  {asrStatus.progress_pct}%
                </span>
              </div>

              <div
                className="h-1.5 w-full overflow-hidden"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                }}
              >
                <div
                  className="h-full transition-all duration-200"
                  style={{
                    width: `${Math.max(4, Math.min(100, asrStatus.progress_pct))}%`,
                    backgroundColor: 'var(--accent)',
                  }}
                />
              </div>

              {asrStatus.log_tail.length > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowAsrLogs((prev) => !prev)}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showAsrLogs ? (
                      <ChevronUp className="h-3 w-3" strokeWidth={2} />
                    ) : (
                      <ChevronDown className="h-3 w-3" strokeWidth={2} />
                    )}
                    <span>{showAsrLogs ? '收起安装日志' : '展开安装日志'}</span>
                  </button>
                  {showAsrLogs && (
                    <pre
                      className="mt-1.5 mb-0 max-h-28 overflow-y-auto p-2 font-[family-name:var(--font-mono)] text-[10.5px] leading-relaxed whitespace-pre-wrap"
                      style={{
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: 'var(--bg-surface-subtle)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {asrStatus.log_tail.slice(-12).join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 安装失败或 409 冲突错误提示 */}
          {(asrError || (asrStatus?.stage === 'failed' && asrStatus.error)) && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                color: 'var(--status-bad)',
              }}
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>{asrError || asrStatus?.error}</span>
            </div>
          )}
        </div>
      </section>

      {/* 区块 4：一键导出 JSON 备份 */}
      <section
        aria-labelledby="data-export-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div
          className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div className="min-w-0 space-y-1.5">
            <h3
              id="data-export-heading"
              className="m-0 text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]"
            >
              导出完整 JSON 备份
            </h3>
            <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              包含全部专注历史会话、统计摘要、主题与专注习惯设置，便于跨设备归档留存。
            </p>
            <div
              className="inline-flex items-center gap-1.5 pt-0.5 text-[11.5px] font-medium"
              style={{ color: 'var(--status-on)' }}
            >
              <Lock className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>导出文件已自动剔除全部明文 API 密钥，可安心留存或分享。</span>
            </div>
          </div>

          <button
            type="button"
            disabled={exporting || !backendOnline}
            onClick={() => void handleExportBackup()}
            className="flex shrink-0 cursor-pointer items-center justify-center gap-2 px-4 py-2.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            {exporting ? (
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
            ) : (
              <Download className="h-4 w-4" strokeWidth={2} />
            )}
            <span>{exporting ? '正在生成备份…' : '一键导出 JSON 备份'}</span>
          </button>
        </div>

        {lastExportName && !exportError && (
          <p
            className="mt-2.5 mb-0 flex items-center gap-1.5 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--status-on)' }}
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
            <span>
              最近导出成功：
              <code className="font-[family-name:var(--font-mono)]">{lastExportName}</code>
            </span>
          </p>
        )}

        {exportError && (
          <p
            role="alert"
            className="mt-2.5 mb-0 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--status-bad)' }}
          >
            {exportError}
          </p>
        )}
      </section>
    </div>
  );
}
