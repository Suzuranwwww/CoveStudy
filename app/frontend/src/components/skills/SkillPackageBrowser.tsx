/**
 * V2.1 Agent Skill 2.0 完整技能包只读文件树与正文浏览器（SkillPackageBrowser）。
 *
 * 职责：
 * 1. 按需加载 `GET /api/skills/{skill_id}/files`，展示完整主纲 `SKILL.md`、全部 `references/*.md`
 *    （含路由触发 `hint` 与字数）、全部 `/斜杠命令`（含说明、关联参考与正文模板）以及安全忽略的脚本列表；
 * 2. 点击任意文件按需调用 `GET /api/skills/{skill_id}/files/content?path=...` 只读展示正文（支持内存缓存与一键复制）；
 * 3. 全程严格使用 `themes.css` 设计令牌、零硬编码色值、`data-selectable="true"` 划选复制与双档字号防折行保护。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  FileText,
  FolderOpen,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { copyTextToClipboard } from '@/components/copilot/copilotUtils';
import { formatCompactCharCount } from '@/components/skills/skillUtils';
import type {
  SkillCommandDetailOut,
  SkillFileContentOut,
  SkillPackageFilesOut,
} from '@/types/api';
import '@/components/skills/skills.css';

export interface SkillPackageBrowserProps {
  /** 已安装完整技能包 ID */
  skillId: number;
  /** 技能名称（用于无障碍标签） */
  skillName: string;
  /** 列表页已知整包字数兜底 */
  fallbackTotalChars?: number;
}

type BrowserTab = 'files' | 'commands';

export function SkillPackageBrowser({
  skillId,
  skillName,
  fallbackTotalChars = 0,
}: SkillPackageBrowserProps) {
  const [filesData, setFilesData] = useState<SkillPackageFilesOut | null>(null);
  const [loadingIndex, setLoadingIndex] = useState<boolean>(true);
  const [indexError, setIndexError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<BrowserTab>('files');
  const [selectedPath, setSelectedPath] = useState<string>('SKILL.md');
  const [selectedCommandName, setSelectedCommandName] = useState<string | null>(null);

  const [fileContent, setFileContent] = useState<SkillFileContentOut | null>(null);
  const [loadingContent, setLoadingContent] = useState<boolean>(false);
  const [contentError, setContentError] = useState<string | null>(null);

  const [showIgnoredScripts, setShowIgnoredScripts] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef<boolean>(true);
  const indexSeqRef = useRef<number>(0);
  const contentSeqRef = useRef<number>(0);
  const contentCacheRef = useRef<Map<string, SkillFileContentOut>>(new Map());
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  /** 按路径只读拉取单份文件正文（命中内存缓存时零重复请求）。 */
  const loadFileContent = useCallback(
    async (targetPath: string, forceRefresh = false) => {
      const seq = ++contentSeqRef.current;
      setSelectedPath(targetPath);
      setContentError(null);

      if (!forceRefresh) {
        const cached = contentCacheRef.current.get(targetPath);
        if (cached) {
          setFileContent(cached);
          setLoadingContent(false);
          return;
        }
      }

      setLoadingContent(true);
      try {
        const res = await api.getSkillFileContent(skillId, targetPath);
        if (!mountedRef.current || seq !== contentSeqRef.current) return;
        contentCacheRef.current.set(targetPath, res);
        setFileContent(res);
      } catch (error) {
        if (!mountedRef.current || seq !== contentSeqRef.current) return;
        setFileContent(null);
        setContentError(
          getFriendlyErrorMessage(error, '读取该参考文档失败，请稍后重试'),
        );
      } finally {
        if (mountedRef.current && seq === contentSeqRef.current) {
          setLoadingContent(false);
        }
      }
    },
    [skillId],
  );

  /** 拉取完整包文件索引并自动预选 `SKILL.md`。 */
  const loadPackageIndex = useCallback(async () => {
    const seq = ++indexSeqRef.current;
    contentCacheRef.current.clear();
    setLoadingIndex(true);
    setIndexError(null);
    setFileContent(null);
    setContentError(null);
    setActiveTab('files');
    setSelectedPath('SKILL.md');
    setSelectedCommandName(null);
    setShowIgnoredScripts(false);

    try {
      const res = await api.getSkillFiles(skillId);
      if (!mountedRef.current || seq !== indexSeqRef.current) return;
      setFilesData(res);
      setSelectedCommandName(res.commands[0]?.name ?? null);
      void loadFileContent('SKILL.md');
    } catch (error) {
      if (!mountedRef.current || seq !== indexSeqRef.current) return;
      setFilesData(null);
      setIndexError(getFriendlyErrorMessage(error, '加载技能资料包目录失败，请稍后重试'));
    } finally {
      if (mountedRef.current && seq === indexSeqRef.current) {
        setLoadingIndex(false);
      }
    }
  }, [loadFileContent, skillId]);

  useEffect(() => {
    void loadPackageIndex();
  }, [loadPackageIndex]);

  const handleCopyText = async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopiedKey(null);
      }
    }, 1800);
  };

  /** 点击命令详情中的关联必读参考，一键跳转并打开该参考文档正文。 */
  const handleJumpToReference = (refPath: string) => {
    setActiveTab('files');
    void loadFileContent(refPath);
  };

  const selectedCommand: SkillCommandDetailOut | null =
    filesData?.commands.find((cmd) => cmd.name === selectedCommandName) ??
    filesData?.commands[0] ??
    null;

  if (loadingIndex) {
    return (
      <div
        className="skill-card-enter mt-2.5 flex items-center justify-center gap-2 p-4 text-[length:var(--font-size-xs)]"
        style={{
          borderRadius: 'var(--radius-sm)',
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
        <span>正在加载资料包目录…</span>
      </div>
    );
  }

  if (indexError || !filesData) {
    return (
      <div
        role="alert"
        className="skill-card-enter mt-2.5 flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-[11.5px]"
        style={{
          borderRadius: 'var(--radius-sm)',
          backgroundColor: 'var(--status-bad-soft)',
          border: '1px solid var(--status-bad-border)',
          color: 'var(--status-bad)',
        }}
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          <span className="break-words">{indexError ?? '未能读取该技能资料包'}</span>
        </span>
        <button
          type="button"
          onClick={() => void loadPackageIndex()}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap font-semibold underline underline-offset-2"
        >
          <RefreshCw className="h-3 w-3" strokeWidth={2} />
          <span>重试</span>
        </button>
      </div>
    );
  }

  const totalFilesCount = 1 + filesData.references.length;
  const totalCharsDisplay = filesData.total_chars || fallbackTotalChars || filesData.root_chars;

  return (
    <div
      aria-label={`${skillName} 完整资料包只读浏览器`}
      className="skill-card-enter mt-3 flex flex-col gap-2.5 p-3"
      style={{
        borderRadius: 'var(--radius-sm)',
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-default)',
      }}
    >
      {/* 顶部概览与双视图切换（文件树 / 斜杠命令） */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex flex-wrap items-center gap-1.5 text-[11px]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <FolderOpen
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: 'var(--accent)' }}
            strokeWidth={2}
          />
          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            只读资料包
          </span>
          <span
            className="font-[family-name:var(--font-mono)] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
            title={`整包共 ${totalCharsDisplay} 字（主纲 ${filesData.root_chars} 字）`}
          >
            {formatCompactCharCount(totalCharsDisplay)}
          </span>
        </div>

        <div
          role="tablist"
          aria-label="资料包视图切换"
          className="inline-flex shrink-0 items-center gap-1 p-0.5"
          style={{
            borderRadius: 'var(--radius-xs)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'files'}
            onClick={() => setActiveTab('files')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor:
                activeTab === 'files' ? 'var(--bg-surface-elevated)' : 'transparent',
              color: activeTab === 'files' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: activeTab === 'files' ? 'var(--shadow-xs)' : 'none',
            }}
          >
            <BookOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
            <span>文件树 ({totalFilesCount})</span>
          </button>

          {filesData.commands.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'commands'}
              onClick={() => setActiveTab('commands')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor:
                  activeTab === 'commands' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: activeTab === 'commands' ? 'var(--accent)' : 'var(--text-secondary)',
                boxShadow: activeTab === 'commands' ? 'var(--shadow-xs)' : 'none',
              }}
            >
              <Terminal className="h-3 w-3 shrink-0" strokeWidth={2} />
              <span>命令 ({filesData.commands.length})</span>
            </button>
          )}
        </div>
      </div>

      {/* 安全告知条：若存在被忽略脚本则温和透明呈现 */}
      {filesData.ignored_scripts.length > 0 && (
        <div
          className="flex flex-col gap-1.5 px-2.5 py-1.5 text-[11px]"
          style={{
            borderRadius: 'var(--radius-xs)',
            backgroundColor: 'var(--status-on-soft)',
            border: '1px solid var(--status-on-border)',
            color: 'var(--text-primary)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ShieldCheck
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--status-on)' }}
                strokeWidth={2}
              />
              <span>
                已安全跳过 {filesData.ignored_scripts.length} 个脚本文件（未落盘、永不执行）
              </span>
            </span>
            <button
              type="button"
              onClick={() => setShowIgnoredScripts((prev) => !prev)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap font-semibold"
              style={{ color: 'var(--status-on)' }}
            >
              <span>{showIgnoredScripts ? '收起' : '查看'}</span>
              {showIgnoredScripts ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          </div>
          {showIgnoredScripts && (
            <ul
              className="m-0 flex flex-wrap gap-1.5 pl-0"
              style={{ listStyle: 'none' }}
            >
              {filesData.ignored_scripts.map((scriptPath) => (
                <li
                  key={scriptPath}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <FileCode2 className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                  <span>{scriptPath}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* ==================== 视图 1：文件树 + 只读正文阅读器 ==================== */}
      {activeTab === 'files' && (
        <div className="flex flex-col gap-2.5">
          {/* 文件目录树列表 */}
          <div
            className="flex max-h-[168px] flex-col gap-0.5 overflow-y-auto p-1"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {/* 主纲 SKILL.md */}
            <button
              type="button"
              onClick={() => void loadFileContent('SKILL.md')}
              className={`skill-tree-item flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-[11.5px] ${
                selectedPath === 'SKILL.md' ? 'skill-tree-item--active' : ''
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span className="truncate font-[family-name:var(--font-mono)] font-semibold">
                  SKILL.md
                </span>
                <span
                  className="shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.2 text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  完整主纲
                </span>
              </div>
              <span
                className="shrink-0 font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {filesData.root_chars} 字
              </span>
            </button>

            {/* 参考文档清单 references/*.md */}
            {filesData.references.map((refItem) => {
              const active = selectedPath === refItem.path;
              return (
                <button
                  key={refItem.path}
                  type="button"
                  onClick={() => void loadFileContent(refItem.path)}
                  className={`skill-tree-item flex w-full cursor-pointer flex-col gap-0.5 px-2 py-1.5 text-left ${
                    active ? 'skill-tree-item--active' : ''
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2 text-[11.5px]">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <BookOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
                      <span
                        className="truncate font-[family-name:var(--font-mono)] font-medium"
                        title={refItem.path}
                      >
                        {refItem.path}
                      </span>
                    </div>
                    <span
                      className="shrink-0 font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {refItem.chars} 字
                    </span>
                  </div>
                  {(refItem.hint || refItem.title) && (
                    <span
                      className="line-clamp-1 pl-4.5 text-[10.5px]"
                      style={{
                        color: active ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                      title={refItem.hint || refItem.title}
                    >
                      {refItem.hint || refItem.title}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* 只读正文阅读区 */}
          <div
            className="flex flex-col overflow-hidden"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div
              className="flex items-center justify-between gap-2 px-2.5 py-1.5"
              style={{
                borderBottom: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface)',
              }}
            >
              <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
                <span
                  className="truncate font-[family-name:var(--font-mono)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                  title={selectedPath}
                >
                  {selectedPath}
                </span>
                {fileContent && (
                  <span
                    className="shrink-0 font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {fileContent.chars} 字
                  </span>
                )}
              </div>

              {fileContent && (
                <button
                  type="button"
                  onClick={() => void handleCopyText(fileContent.path, fileContent.content)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    color:
                      copiedKey === fileContent.path
                        ? 'var(--status-on)'
                        : 'var(--text-secondary)',
                  }}
                >
                  {copiedKey === fileContent.path ? (
                    <>
                      <Check className="h-3 w-3 shrink-0" strokeWidth={2.2} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3 shrink-0" strokeWidth={1.9} />
                      <span>复制全文</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {loadingContent ? (
              <div
                className="flex items-center justify-center gap-2 py-8 text-[11.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
                <span>正在读取正文…</span>
              </div>
            ) : contentError ? (
              <div
                className="flex items-center justify-between gap-2 p-3 text-[11.5px]"
                style={{ color: 'var(--status-bad)' }}
              >
                <span className="break-words">{contentError}</span>
                <button
                  type="button"
                  onClick={() => void loadFileContent(selectedPath, true)}
                  className="shrink-0 cursor-pointer whitespace-nowrap font-semibold underline underline-offset-2"
                >
                  重试
                </button>
              </div>
            ) : fileContent ? (
              <pre
                data-selectable="true"
                className="m-0 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words p-2.5 text-[11.5px] leading-relaxed"
                style={{
                  color: 'var(--text-secondary)',
                  fontFamily: 'var(--font-sans)',
                }}
              >
                {fileContent.content}
              </pre>
            ) : null}
          </div>
        </div>
      )}

      {/* ==================== 视图 2：/斜杠命令清单与只读模板 ==================== */}
      {activeTab === 'commands' && filesData.commands.length > 0 && (
        <div className="flex flex-col gap-2.5">
          {/* 命令列表 */}
          <div
            className="flex max-h-[156px] flex-col gap-0.5 overflow-y-auto p-1"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {filesData.commands.map((cmd) => {
              const active = selectedCommand?.name === cmd.name;
              return (
                <button
                  key={cmd.name}
                  type="button"
                  onClick={() => setSelectedCommandName(cmd.name)}
                  className={`skill-tree-item flex w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left ${
                    active ? 'skill-tree-item--active' : ''
                  }`}
                >
                  <span className="shrink-0 whitespace-nowrap font-[family-name:var(--font-mono)] text-[11.5px] font-semibold">
                    /{cmd.name}
                  </span>
                  {cmd.description && (
                    <span
                      className="min-w-0 flex-1 truncate text-right text-[11px]"
                      style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                      title={cmd.description}
                    >
                      {cmd.description}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* 选中命令的详情与正文模板 */}
          {selectedCommand && (
            <div
              className="flex flex-col overflow-hidden"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div
                className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                style={{
                  borderBottom: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface)',
                }}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className="font-[family-name:var(--font-mono)] font-semibold"
                    style={{ color: 'var(--accent)' }}
                  >
                    /{selectedCommand.name}
                  </span>
                  {selectedCommand.description && (
                    <span
                      className="truncate"
                      style={{ color: 'var(--text-secondary)' }}
                      title={selectedCommand.description}
                    >
                      {selectedCommand.description}
                    </span>
                  )}
                </div>

                {selectedCommand.template && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(
                        `cmd:${selectedCommand.name}`,
                        selectedCommand.template,
                      )
                    }
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color:
                        copiedKey === `cmd:${selectedCommand.name}`
                          ? 'var(--status-on)'
                          : 'var(--text-secondary)',
                    }}
                  >
                    {copiedKey === `cmd:${selectedCommand.name}` ? (
                      <>
                        <Check className="h-3 w-3 shrink-0" strokeWidth={2.2} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3 shrink-0" strokeWidth={1.9} />
                        <span>复制模板</span>
                      </>
                    )}
                  </button>
                )}
              </div>

              {selectedCommand.preferred_references.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 text-[10.5px]"
                  style={{
                    borderBottom: '1px solid var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface)',
                  }}
                >
                  <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                    关联必读参考：
                  </span>
                  {selectedCommand.preferred_references.map((refPath) => (
                    <button
                      key={refPath}
                      type="button"
                      onClick={() => handleJumpToReference(refPath)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] font-medium transition-colors hover:brightness-95"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                      title={`点击阅读 ${refPath}`}
                    >
                      <BookOpen className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                      <span>{refPath}</span>
                    </button>
                  ))}
                </div>
              )}

              <pre
                data-selectable="true"
                className="m-0 max-h-[220px] overflow-y-auto whitespace-pre-wrap break-words p-2.5 text-[11.5px] leading-relaxed"
                style={{
                  color: 'var(--text-secondary)',
                  fontFamily: 'var(--font-sans)',
                }}
              >
                {selectedCommand.template || '（该斜杠命令暂无额外正文模板）'}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
