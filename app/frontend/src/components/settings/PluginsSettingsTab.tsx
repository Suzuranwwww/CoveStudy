/**
 * 设置中心第 5 页签「扩展 MOD」（PluginsSettingsTab）。
 *
 * 职责：
 * 1. 清晰说明双层沙箱隔离、禁止外网回传、最小权限透明授权与本地相对目录 `data/plugins`；
 * 2. 支持社区 `.zip` 扩展包导入（HTTP 409 同 ID 冲突提供就地覆盖确认，绝不删除原有本地进度）与手动重新扫描；
 * 3. 提供官方示例 MOD 引导区（未安装一键安装并启用；已安装直接打开或覆盖更新示例）；
 * 4. 展示已安装 MOD 列表：启用/停用开关、立即打开、权限中文徽章、二次卸载确认（默认保留数据）以及损坏清单原样报错展示。
 */

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  ArrowUpRight,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Package,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api, ApiError, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  getPermissionMeta,
  getPluginIcon,
} from '@/components/plugins/pluginIcons';
import type { BundledSampleOut, PluginInfoOut } from '@/types/api';

interface PendingOverwriteZip {
  file: File;
  message: string;
}

export function PluginsSettingsTab() {
  const {
    plugins,
    bundledSamples,
    pluginsDirLabel,
    enabledPlugins,
    backendOnline,
    refreshPlugins,
    setActiveModuleId,
    closeSettings,
    showToast,
  } = useApp();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [scanning, setScanning] = useState<boolean>(false);
  const [importingZip, setImportingZip] = useState<boolean>(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [pendingOverwriteZip, setPendingOverwriteZip] =
    useState<PendingOverwriteZip | null>(null);

  const [busyModIds, setBusyModIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [clearStorageOnDelete, setClearStorageOnDelete] = useState<boolean>(false);

  // 打开页签时静默刷新一次最新扫描结果
  useEffect(() => {
    if (!backendOnline) return;
    void refreshPlugins();
  }, [backendOnline, refreshPlugins]);

  const setModBusy = (modId: string, busy: boolean) => {
    setBusyModIds((prev) => {
      if (busy) return { ...prev, [modId]: true };
      const next = { ...prev };
      delete next[modId];
      return next;
    });
  };

  const handleOpenMod = (modId: string) => {
    setActiveModuleId(`mod:${modId}`);
    closeSettings();
  };

  const handleRescan = async () => {
    if (scanning || !backendOnline) return;
    setScanning(true);
    setImportError(null);
    try {
      const res = await refreshPlugins();
      if (res) {
        showToast(
          `已重新扫描 ${res.plugins_dir_label}，共发现 ${res.plugins.length} 个扩展 MOD`,
          'info',
        );
      } else {
        showToast('重新扫描本地目录失败，请确认本地服务在线', 'error');
      }
    } finally {
      setScanning(false);
    }
  };

  const handlePickZip = () => {
    if (!backendOnline || importingZip) return;
    setImportError(null);
    fileInputRef.current?.click();
  };

  const executeZipImport = async (file: File, overwrite: boolean) => {
    setImportingZip(true);
    setImportError(null);
    try {
      const installed = await api.importPluginZip(file, {
        enable: true,
        overwrite,
      });
      setPendingOverwriteZip(null);
      await refreshPlugins();
      showToast(
        overwrite
          ? `已覆盖更新扩展「${installed.name}」（原有本地数据已保留）`
          : `已安装并启用扩展「${installed.name}」`,
        'success',
      );
    } catch (error) {
      if (!overwrite && error instanceof ApiError && error.status === 409) {
        setPendingOverwriteZip({
          file,
          message: error.detail || '已存在同 ID 的扩展 MOD，是否覆盖更新？',
        });
        return;
      }
      const msg = getFriendlyErrorMessage(error, '导入 .zip 扩展包失败，请检查压缩包结构后重试');
      setImportError(msg);
      showToast(msg, 'error');
    } finally {
      setImportingZip(false);
    }
  };

  const handleZipSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // 清空 input 值，保证连续重选同名文件也能触发 onChange
    event.target.value = '';
    if (!file) return;
    setPendingOverwriteZip(null);
    void executeZipImport(file, false);
  };

  const handleInstallSample = async (
    sample: BundledSampleOut,
    overwrite: boolean,
  ) => {
    if (!backendOnline || busyModIds[sample.id]) return;
    setModBusy(sample.id, true);
    setImportError(null);
    try {
      const existing = plugins.find((item) => item.id === sample.id);
      const isVersionUpgrade = Boolean(
        overwrite && existing && existing.version && existing.version !== sample.version,
      );
      const keepEnabled = overwrite && existing ? existing.enabled : true;
      const installed = await api.installSamplePlugin({
        sample_id: sample.id,
        enable: keepEnabled,
        overwrite,
      });
      await refreshPlugins();
      showToast(
        isVersionUpgrade
          ? `已无损升级官方示例「${installed.name}」至 v${installed.version}（原有本地进度已保留）`
          : overwrite
            ? `已覆盖更新官方示例「${installed.name}」（原有本地进度已保留）`
            : `已安装并启用官方示例「${installed.name}」`,
        'success',
      );
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '安装官方示例失败，请稍后重试');
      showToast(msg, 'error');
    } finally {
      setModBusy(sample.id, false);
    }
  };

  const handleOpenSample = async (sample: BundledSampleOut) => {
    const installed = plugins.find((item) => item.id === sample.id);
    if (!installed || !installed.valid) {
      await handleInstallSample(sample, true);
      handleOpenMod(sample.id);
      return;
    }
    if (!installed.enabled) {
      if (!backendOnline || busyModIds[sample.id]) return;
      setModBusy(sample.id, true);
      try {
        await api.setPluginEnabled(sample.id, { enabled: true });
        await refreshPlugins();
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '启用扩展失败'), 'error');
        setModBusy(sample.id, false);
        return;
      } finally {
        setModBusy(sample.id, false);
      }
    }
    handleOpenMod(sample.id);
  };

  const handleToggleEnabled = async (plugin: PluginInfoOut) => {
    if (!backendOnline || !plugin.valid || busyModIds[plugin.id]) return;
    const nextEnabled = !plugin.enabled;
    setModBusy(plugin.id, true);
    try {
      await api.setPluginEnabled(plugin.id, { enabled: nextEnabled });
      await refreshPlugins();
      showToast(
        nextEnabled
          ? `已启用「${plugin.name}」，可从左侧导航扩展区打开`
          : `已停用「${plugin.name}」`,
        'success',
      );
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '切换扩展状态失败'), 'error');
    } finally {
      setModBusy(plugin.id, false);
    }
  };

  const handleRequestDelete = (modId: string) => {
    setConfirmDeleteId(modId);
    setClearStorageOnDelete(false);
  };

  const handleConfirmDelete = async (plugin: PluginInfoOut) => {
    if (!backendOnline || busyModIds[plugin.id]) return;
    setModBusy(plugin.id, true);
    try {
      const res = await api.deletePlugin(plugin.id, {
        clearStorage: clearStorageOnDelete,
      });
      setConfirmDeleteId(null);
      setClearStorageOnDelete(false);
      await refreshPlugins();
      showToast(
        res.cleared_storage
          ? `已卸载「${plugin.name}」并清除其本地数据`
          : `已卸载「${plugin.name}」（本地进度数据已保留，重装后可恢复）`,
        'success',
      );
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '卸载扩展失败，请稍后重试'), 'error');
    } finally {
      setModBusy(plugin.id, false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 区块 1：安全沙箱说明横幅 */}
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
            沙箱隔离运行 · 禁止外网回传 · 按权限透明授权
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
            全部 MOD 仅支持纯前端静态资产，运行在受限沙箱容器内并由响应头锁死外网请求，绝不接触你的 API 密钥或任意本机文件。本地安装目录：
            <code className="ml-1 font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
              {pluginsDirLabel}
            </code>
          </p>
        </div>
      </section>

      {/* 区块 2：操作条（导入 .zip + 重新扫描本地目录） */}
      <section aria-label="扩展操作区" className="space-y-3">
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip"
          onChange={handleZipSelected}
          className="hidden"
          aria-hidden="true"
        />

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={!backendOnline || importingZip}
              onClick={handlePickZip}
              className="inline-flex cursor-pointer items-center gap-2 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              {importingZip ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
              ) : (
                <Upload className="h-3.5 w-3.5" strokeWidth={2} />
              )}
              <span>{importingZip ? '正在校验并导入…' : '导入 .zip 扩展包'}</span>
            </button>

            <button
              type="button"
              disabled={!backendOnline || scanning}
              onClick={() => void handleRescan()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-primary)',
              }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`}
                strokeWidth={2}
              />
              <span>重新扫描本地目录</span>
            </button>
          </div>

          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <FolderOpen className="h-3 w-3 text-[var(--text-muted)]" strokeWidth={2} />
            <span>
              已启用 {enabledPlugins.length} / 共 {plugins.length} 个
            </span>
          </span>
        </div>

        {/* HTTP 409 同 ID 冲突就地覆盖确认条 */}
        {pendingOverwriteZip && (
          <div
            role="alert"
            className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
            style={{
              backgroundColor: 'var(--status-off-soft)',
              border: '1px solid var(--status-off-border)',
              borderRadius: 'var(--radius-md)',
            }}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--status-off)' }}
                strokeWidth={2}
              />
              <div className="min-w-0 text-[length:var(--font-size-xs)] leading-relaxed">
                <div className="font-semibold text-[var(--text-primary)]">
                  {pendingOverwriteZip.message}
                </div>
                <div className="mt-0.5 text-[var(--text-secondary)]">
                  选择「覆盖更新」仅替换插件程序文件，不会删除该 MOD 原有的本地学习与复习进度。
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={importingZip}
                onClick={() => void executeZipImport(pendingOverwriteZip.file, true)}
                className="cursor-pointer px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--status-off)',
                  color: 'var(--text-on-accent)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                {importingZip ? '覆盖中…' : '覆盖更新'}
              </button>
              <button
                type="button"
                disabled={importingZip}
                onClick={() => setPendingOverwriteZip(null)}
                className="cursor-pointer px-2.5 py-1.5 text-[length:var(--font-size-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* 普通导入错误提示 */}
        {importError && (
          <div
            role="alert"
            className="flex items-start gap-2 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
            style={{
              backgroundColor: 'var(--status-bad-soft)',
              border: '1px solid var(--status-bad-border)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--status-bad)',
            }}
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
            <span className="leading-relaxed">{importError}</span>
          </div>
        )}
      </section>

      {/* 区块 3：官方示例 MOD 引导区 */}
      {bundledSamples.length > 0 && (
        <section
          aria-labelledby="bundled-samples-heading"
          className="space-y-3 pt-5"
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <div>
            <h3
              id="bundled-samples-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Sparkles className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>官方示例 MOD</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              开箱即用的高质量学习扩展，也是社区开发者编写自有 MOD 的标准参考模板。
            </p>
          </div>

          <div className="space-y-3">
            {bundledSamples.map((sample) => {
              const SampleIcon = getPluginIcon(sample.icon);
              const isBusy = Boolean(busyModIds[sample.id]);
              const installedMod = plugins.find((item) => item.id === sample.id);
              const isInstalled = sample.installed || Boolean(installedMod);
              const hasVersionUpgrade = Boolean(
                installedMod &&
                  installedMod.version &&
                  sample.version &&
                  installedMod.version !== sample.version,
              );

              return (
                <div
                  key={sample.id}
                  className="flex flex-col gap-3.5 p-4"
                  style={{
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: `1px solid ${
                      hasVersionUpgrade ? 'var(--accent-border)' : 'var(--border-default)'
                    }`,
                    borderRadius: 'var(--radius-md)',
                  }}
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          borderRadius: 'var(--radius-md)',
                          color: 'var(--accent)',
                        }}
                      >
                        <SampleIcon className="h-5 w-5" strokeWidth={1.9} />
                      </span>

                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                            {sample.name}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            v{sample.version}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--warm-wood-soft)',
                              color: 'var(--warm-wood)',
                            }}
                          >
                            官方示例
                          </span>
                          {hasVersionUpgrade && installedMod && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
                              style={{
                                backgroundColor: 'var(--accent-soft)',
                                border: '1px solid var(--accent-border)',
                                color: 'var(--accent)',
                              }}
                              title={`本地当前为 v${installedMod.version}，可一键无损升级至内置 v${sample.version}`}
                            >
                              <ArrowUpCircle className="h-3 w-3" strokeWidth={2} />
                              <span>
                                发现新版本 v{installedMod.version} → v{sample.version}
                              </span>
                            </span>
                          )}
                        </div>

                        <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                          {sample.description}
                        </p>

                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {sample.permissions.map((perm) => {
                            const meta = getPermissionMeta(perm);
                            return (
                              <span
                                key={perm}
                                title={`${perm}：${meta.description}`}
                                className="rounded-full px-2 py-0.5 text-[11px]"
                                style={{
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {meta.label}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {!isInstalled ? (
                        <button
                          type="button"
                          disabled={!backendOnline || isBusy}
                          onClick={() => void handleInstallSample(sample, false)}
                          className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--accent)',
                            color: 'var(--text-on-accent)',
                            borderRadius: 'var(--radius-sm)',
                          }}
                        >
                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                          ) : (
                            <Download className="h-3.5 w-3.5" strokeWidth={2} />
                          )}
                          <span>一键安装并启用</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={!backendOnline || isBusy}
                            onClick={() => void handleOpenSample(sample)}
                            className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                            style={{
                              backgroundColor: 'var(--accent)',
                              color: 'var(--text-on-accent)',
                              borderRadius: 'var(--radius-sm)',
                            }}
                          >
                            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2} />
                            <span>打开使用</span>
                          </button>

                          <button
                            type="button"
                            disabled={!backendOnline || isBusy}
                            onClick={() => void handleInstallSample(sample, true)}
                            className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                            style={{
                              backgroundColor: hasVersionUpgrade
                                ? 'var(--accent-soft)'
                                : 'var(--bg-surface)',
                              border: `1px solid ${
                                hasVersionUpgrade
                                  ? 'var(--accent-border)'
                                  : 'var(--border-default)'
                              }`,
                              borderRadius: 'var(--radius-sm)',
                              color: hasVersionUpgrade
                                ? 'var(--accent)'
                                : 'var(--text-secondary)',
                              fontWeight: hasVersionUpgrade ? 600 : 500,
                            }}
                            title="重新复制最新官方模板文件，不会清除你的闪卡与复习进度"
                          >
                            {isBusy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                            ) : hasVersionUpgrade ? (
                              <ArrowUpCircle className="h-3.5 w-3.5" strokeWidth={2} />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
                            )}
                            <span>
                              {hasVersionUpgrade
                                ? `升级至 v${sample.version}（保留进度）`
                                : '覆盖更新示例'}
                            </span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 区块 4：已安装 MOD 列表 */}
      <section
        aria-labelledby="installed-plugins-heading"
        className="space-y-3 pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3
              id="installed-plugins-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Puzzle className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>已安装的扩展 MOD</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              启用后的 MOD 会自动出现在左侧导航栏「扩展」分组，停用后立即收起，保持主界面极简无干扰。
            </p>
          </div>
        </div>

        {plugins.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center gap-2 px-5 py-8 text-center"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px dashed var(--border-default)',
              borderRadius: 'var(--radius-md)',
            }}
          >
            <Package className="h-6 w-6 text-[var(--text-muted)]" strokeWidth={1.75} />
            <div className="text-[length:var(--font-size-sm)] font-medium text-[var(--text-primary)]">
              尚未安装任何扩展 MOD
            </div>
            <p className="m-0 max-w-md text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-muted)]">
              可点击上方按钮一键体验官方「闪卡复盘」，或导入社区分享的 `.zip` 扩展包，也可直接将插件目录放入{' '}
              <code className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                {pluginsDirLabel}
              </code>{' '}
              后重新扫描。
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {plugins.map((plugin) => {
              const PluginIcon = getPluginIcon(plugin.icon);
              const isBusy = Boolean(busyModIds[plugin.id]);
              const isConfirmingDelete = confirmDeleteId === plugin.id;

              return (
                <div
                  key={plugin.id}
                  className="space-y-3 p-4"
                  style={{
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: `1px solid ${
                      !plugin.valid
                        ? 'var(--status-bad-border)'
                        : plugin.enabled
                          ? 'var(--accent-border)'
                          : 'var(--border-subtle)'
                    }`,
                    borderRadius: 'var(--radius-md)',
                  }}
                >
                  {/* 顶部信息行 + 操作区 */}
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center"
                        style={{
                          backgroundColor: !plugin.valid
                            ? 'var(--status-bad-soft)'
                            : plugin.enabled
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface)',
                          border: `1px solid ${
                            !plugin.valid
                              ? 'var(--status-bad-border)'
                              : plugin.enabled
                                ? 'var(--accent-border)'
                                : 'var(--border-subtle)'
                          }`,
                          borderRadius: 'var(--radius-sm)',
                          color: !plugin.valid
                            ? 'var(--status-bad)'
                            : plugin.enabled
                              ? 'var(--accent)'
                              : 'var(--text-muted)',
                        }}
                      >
                        <PluginIcon className="h-4 w-4" strokeWidth={2} />
                      </span>

                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                            {plugin.name || plugin.id}
                          </span>

                          {plugin.version && (
                            <span
                              className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px]"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              v{plugin.version}
                            </span>
                          )}

                          {plugin.is_bundled_sample && (
                            <span
                              className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                              style={{
                                backgroundColor: 'var(--warm-wood-soft)',
                                color: 'var(--warm-wood)',
                              }}
                            >
                              官方示例
                            </span>
                          )}

                          {!plugin.valid && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                              style={{
                                backgroundColor: 'var(--status-bad-soft)',
                                border: '1px solid var(--status-bad-border)',
                                color: 'var(--status-bad)',
                              }}
                            >
                              <AlertTriangle className="h-3 w-3" strokeWidth={2} />
                              <span>清单异常</span>
                            </span>
                          )}
                        </div>

                        {plugin.description && (
                          <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                            {plugin.description}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
                          <span>作者：{plugin.author || '社区贡献者'}</span>
                          <span className="inline-flex items-center gap-1">
                            <HardDrive className="h-3 w-3" strokeWidth={2} />
                            <span>
                              {plugin.file_count} 个文件 · {plugin.size_kb.toFixed(1)} KB
                            </span>
                          </span>
                          <span className="font-[family-name:var(--font-mono)]">
                            ID: {plugin.id}
                          </span>
                          {plugin.min_app_version && (
                            <span className="font-[family-name:var(--font-mono)]">
                              适配 ≥ v{plugin.min_app_version}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* 右侧操作区 */}
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {/* 启用 / 停用开关 */}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={plugin.valid && plugin.enabled}
                        aria-label={plugin.enabled ? `停用 ${plugin.name}` : `启用 ${plugin.name}`}
                        disabled={!backendOnline || !plugin.valid || isBusy}
                        onClick={() => void handleToggleEnabled(plugin)}
                        title={
                          !plugin.valid
                            ? '清单校验未通过，无法启用'
                            : plugin.enabled
                              ? '点击停用此扩展'
                              : '点击启用此扩展'
                        }
                        className="inline-flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45"
                        style={{
                          backgroundColor:
                            plugin.valid && plugin.enabled
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface)',
                          border: `1px solid ${
                            plugin.valid && plugin.enabled
                              ? 'var(--accent-border)'
                              : 'var(--border-default)'
                          }`,
                          borderRadius: 'var(--radius-pill)',
                          color:
                            plugin.valid && plugin.enabled
                              ? 'var(--accent)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className="relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors"
                          style={{
                            backgroundColor:
                              plugin.valid && plugin.enabled
                                ? 'var(--accent)'
                                : 'var(--border-strong)',
                          }}
                        >
                          <span
                            className="inline-block h-3 w-3 rounded-full transition-transform"
                            style={{
                              backgroundColor: 'var(--bg-surface-elevated)',
                              transform:
                                plugin.valid && plugin.enabled
                                  ? 'translateX(14px)'
                                  : 'translateX(2px)',
                            }}
                          />
                        </span>
                        <span>
                          {!plugin.valid
                            ? '不可启用'
                            : plugin.enabled
                              ? '已启用'
                              : '已停用'}
                        </span>
                      </button>

                      {/* 启用态提供立即打开入口 */}
                      {plugin.valid && plugin.enabled && (
                        <button
                          type="button"
                          onClick={() => handleOpenMod(plugin.id)}
                          className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90"
                          style={{
                            backgroundColor: 'var(--accent)',
                            color: 'var(--text-on-accent)',
                            borderRadius: 'var(--radius-sm)',
                          }}
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2} />
                          <span>立即打开</span>
                        </button>
                      )}

                      {/* 卸载入口 */}
                      <button
                        type="button"
                        disabled={!backendOnline || isBusy}
                        onClick={() => handleRequestDelete(plugin.id)}
                        className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--status-bad-soft)] disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-sm)',
                          color: 'var(--status-bad)',
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
                        <span>{plugin.valid ? '卸载' : '卸载清理'}</span>
                      </button>
                    </div>
                  </div>

                  {/* 中文权限徽章行 */}
                  {plugin.permissions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[var(--text-muted)]">声明权限：</span>
                      {plugin.permissions.map((perm) => {
                        const meta = getPermissionMeta(perm);
                        return (
                          <span
                            key={perm}
                            title={`${perm}：${meta.description}`}
                            className="rounded-full px-2 py-0.5 text-[11px]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {meta.label}
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {/* 损坏 MOD 原样展示后端中文排查原因 */}
                  {!plugin.valid && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
                      style={{
                        backgroundColor: 'var(--status-bad-soft)',
                        border: '1px solid var(--status-bad-border)',
                        borderRadius: 'var(--radius-sm)',
                        color: 'var(--status-bad)',
                      }}
                    >
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      <span className="leading-relaxed">
                        {plugin.error || '清单校验失败，请检查 manifest.json 与入口文件'}
                      </span>
                    </div>
                  )}

                  {/* 卸载二次确认条（默认保留本地进度数据） */}
                  {isConfirmingDelete && (
                    <div
                      className="flex flex-col gap-2.5 p-3"
                      style={{
                        backgroundColor: 'var(--status-bad-soft)',
                        border: '1px solid var(--status-bad-border)',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      <div className="text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]">
                        确认卸载「{plugin.name || plugin.id}」？卸载后将移除{' '}
                        <code className="font-[family-name:var(--font-mono)]">
                          {pluginsDirLabel}/{plugin.id}
                        </code>{' '}
                        中的插件文件。
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2.5">
                        <label className="inline-flex cursor-pointer items-center gap-2 text-[length:var(--font-size-xs)] text-[var(--text-secondary)] select-none">
                          <input
                            type="checkbox"
                            checked={clearStorageOnDelete}
                            onChange={(e) => setClearStorageOnDelete(e.target.checked)}
                            className="h-3.5 w-3.5 cursor-pointer accent-[var(--status-bad)]"
                          />
                          <span>同时清除该 MOD 本地数据（取消勾选则保留复习进度）</span>
                        </label>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmDelete(plugin)}
                            className="cursor-pointer px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                            style={{
                              backgroundColor: 'var(--status-bad)',
                              color: 'var(--text-on-accent)',
                              borderRadius: 'var(--radius-sm)',
                            }}
                          >
                            {isBusy ? '卸载中…' : '确认卸载'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              setClearStorageOnDelete(false);
                            }}
                            className="cursor-pointer px-2.5 py-1.5 text-[length:var(--font-size-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
