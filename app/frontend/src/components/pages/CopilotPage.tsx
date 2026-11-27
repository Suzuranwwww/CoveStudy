/**
 * Phase 2 「AI 伴学」主页面（CopilotPage）。
 *
 * 定位：绝不做套壳闲聊框 —— 打造「目标伴学 + 离线认知库 + 学习周复盘」一体化工作台。
 *
 * 职责：
 * 1. 顶部精致双模式分段切换条：「伴学答疑与认知库」（默认）/「学习复盘周报」，
 *    切换时保留两工作台运行态（不丢失对话记录与已生成的周期诊断）；
 * 2. 离线优先的温和顶部引导条：当 `llmHealth?.status === 'off'` 时温和提示离线认知库仍可正常使用，
 *    并提供直达 `openSettings('llm')` 的「去配置模型」快捷入口；
 * 3. 统一加载活跃学习目标并同步认知卡变更信号，联动首页月历与周复盘本地统计。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  MessageSquareText,
  RefreshCw,
  Settings,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { useTour } from '@/components/tour/TourContext';
import { CopilotChatView } from '@/components/copilot/CopilotChatView';
import { WeeklyReviewPanel } from '@/components/copilot/WeeklyReviewPanel';
import type { GoalOut } from '@/types/api';
import '@/components/copilot/copilot.css';

export interface CopilotPageProps {
  /** 认知卡档案库发生新增、补验、编辑或删除后通知 App 联动刷新首页日历 */
  onDataChanged?: () => void;
}

type CopilotTabId = 'chat' | 'weekly';

export function CopilotPage({ onDataChanged }: CopilotPageProps) {
  const { llmHealth, openSettings } = useApp();
  const { activeSceneId, stepIndex } = useTour();

  const [activeTab, setActiveTab] = useState<CopilotTabId>('chat');

  // 若用户在周报页签点击右上角 ? 引导，进入第 2 步上下文/输入引导时自动切回对话视图以精准高亮
  useEffect(() => {
    if (activeSceneId === 'copilot' && stepIndex >= 1 && activeTab !== 'chat') {
      setActiveTab('chat');
    }
  }, [activeSceneId, stepIndex, activeTab]);
  const [activeGoals, setActiveGoals] = useState<GoalOut[]>([]);
  const [goalsLoading, setGoalsLoading] = useState<boolean>(true);
  const [goalsError, setGoalsError] = useState<string | null>(null);
  const [reflectionSyncSeq, setReflectionSyncSeq] = useState<number>(0);

  const goalsReqSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 拉取全部活跃学习目标，供左侧目标绑定器与周复盘离线概览复用。 */
  const fetchActiveGoals = useCallback(async () => {
    const seq = ++goalsReqSeqRef.current;
    setGoalsLoading(true);
    setGoalsError(null);

    try {
      const list = await api.getGoals('active');
      if (!mountedRef.current || seq !== goalsReqSeqRef.current) return;
      setActiveGoals(list);
    } catch (error) {
      if (!mountedRef.current || seq !== goalsReqSeqRef.current) return;
      setGoalsError(
        getFriendlyErrorMessage(error, '加载活跃学习目标失败，请确认本地学习服务已运行'),
      );
    } finally {
      if (mountedRef.current && seq === goalsReqSeqRef.current) {
        setGoalsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchActiveGoals();
  }, [fetchActiveGoals]);

  /** 右侧认知卡档案库发生任意写入后同步通知周复盘计数与首页 42 格月历。 */
  const handleReflectionMutated = useCallback(() => {
    setReflectionSyncSeq((seq) => seq + 1);
    onDataChanged?.();
  }, [onDataChanged]);

  const isLlmOff = llmHealth?.status === 'off';
  const activeModelLabel =
    llmHealth && llmHealth.status !== 'off'
      ? llmHealth.active_model || llmHealth.active_profile_name
      : '';

  return (
    <div
      className="mx-auto flex w-full max-w-[1280px] flex-col"
      style={{ gap: 'var(--space-gap)' }}
    >
      {/* ==================== 顶部精致双模式分段切换栏 ==================== */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          data-tour="copilot-tabs"
          role="tablist"
          aria-label="AI 伴学工作台模式切换"
          className="inline-flex items-center gap-1 p-1"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {(
            [
              {
                id: 'chat',
                label: '伴学答疑与认知库',
                icon: MessageSquareText,
              },
              {
                id: 'weekly',
                label: '学习复盘周报',
                icon: BarChart3,
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-3.5 py-2 text-[length:var(--font-size-sm)] font-semibold transition-all duration-150"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow: active ? 'var(--shadow-xs)' : 'none',
                }}
              >
                <Icon
                  className="h-4 w-4 shrink-0"
                  style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                  strokeWidth={2}
                />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* 右侧：已配置模型时展示轻量当前模型徽标，点击可直达模型偏好设置 */}
        {activeModelLabel && (
          <button
            type="button"
            onClick={() => openSettings('llm')}
            title="点击管理大模型连接设置"
            className="inline-flex max-w-[300px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Sparkles
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--accent)' }}
              strokeWidth={2}
            />
            <span className="truncate">当前模型：{activeModelLabel}</span>
          </button>
        )}
      </div>

      {/* ==================== 离线优先温和顶部引导条（仅未配置模型时显示） ==================== */}
      {isLlmOff && (
        <div
          role="status"
          className="copilot-reveal flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-off-soft)',
            border: '1px solid var(--status-off-border)',
            color: 'var(--text-primary)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <WifiOff
              className="h-4 w-4 shrink-0"
              style={{ color: 'var(--status-off)' }}
              strokeWidth={2}
            />
            <span className="leading-relaxed">
              当前处于离线模式 · 右侧认知卡与目标专属 Skill 库可随时离线管理（对话窗支持粘贴 GitHub 链接安装 Skill）；配置大模型后解锁上下文答疑与 AI 周复盘
            </span>
          </div>

          <button
            type="button"
            onClick={() => openSettings('llm')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 font-semibold transition-opacity hover:opacity-90"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
            }}
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={2} />
            <span>去配置模型</span>
          </button>
        </div>
      )}

      {/* 目标列表拉取失败时的轻量提示条（不阻断使用通用伴学与认知库） */}
      {goalsError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-bad-soft)',
            border: '1px solid var(--status-bad-border)',
            color: 'var(--status-bad)',
          }}
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={2} />
            <span>{goalsError}</span>
          </span>
          <button
            type="button"
            onClick={() => void fetchActiveGoals()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap font-semibold underline underline-offset-2"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
            <span>重新加载</span>
          </button>
        </div>
      )}

      {/* ==================== 双工作台视图（切换时保留运行态与草稿） ==================== */}
      <div
        role="tabpanel"
        aria-hidden={activeTab !== 'chat'}
        className={activeTab === 'chat' ? 'block' : 'hidden'}
      >
        <CopilotChatView
          activeGoals={activeGoals}
          goalsLoading={goalsLoading}
          hasOfflineBanner={isLlmOff}
          onReloadGoals={() => void fetchActiveGoals()}
          onReflectionMutated={handleReflectionMutated}
        />
      </div>

      <div
        role="tabpanel"
        aria-hidden={activeTab !== 'weekly'}
        className={activeTab === 'weekly' ? 'block' : 'hidden'}
      >
        <WeeklyReviewPanel
          activeGoals={activeGoals}
          goalsLoading={goalsLoading}
          reflectionSyncSeq={reflectionSyncSeq}
        />
      </div>
    </div>
  );
}
