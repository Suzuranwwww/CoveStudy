/**
 * 目标与行动清单领域通用工具函数（goalUtils）。
 *
 * 职责：
 * 1. 提供与全站预设主题协调的目标色标色盘（严格 6 位 HEX，同步驱动月历里程碑细条）；
 * 2. 提供严格本地时区的日期偏移换算（供 AI 拆计划 `day_offset` 转为 `YYYY-MM-DD`）；
 * 3. 提供温和无焦虑的剩余天数与计划日格式化（严禁“逾期/超时”刺眼红字文案）；
 * 4. 提供行动清单两层上限按 `stage_label` 轻分组聚合函数。
 */

import { ACCENT_SWATCHES } from '@/styles/themePresets';
import { getLocalTodayParts, parseLocalDateStr } from '@/components/home/homeUtils';
import type { TaskOut } from '@/types/api';

/** 学习目标色标精选色盘（复用全站主强调色盘，保证三套主题下柔和协调）。 */
export const GOAL_COLOR_PRESETS = ACCENT_SWATCHES;

export interface GoalDaysLeftBadge {
  text: string;
  tone: 'neutral' | 'warm' | 'accent';
}

export interface StageTaskGroup {
  stageLabel: string;
  tasks: TaskOut[];
  doneCount: number;
  totalCount: number;
}

/** 将预估分钟数安全钳位至后端允许范围（5~240 分钟）。 */
export function clampTaskEstMins(value: number, fallback = 25): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(5, Math.min(240, Math.round(value)));
}

/** 将每日可用学习时长安全钳位至 AI 接口允许范围（10~720 分钟）。 */
export function clampDailyMins(value: number, fallback = 60): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(10, Math.min(720, Math.round(value)));
}

/**
 * 基于本地 `YYYY-MM-DD` 字符串加上指定天数偏移，返回新的本地 `YYYY-MM-DD`。
 * 严格使用本地日历构造 Date，杜绝 UTC 跨日漂移。
 */
export function addDaysToLocalDateStr(baseDateStr: string, offsetDays: number): string {
  const base = parseLocalDateStr(baseDateStr);
  const safeOffset = Number.isFinite(offsetDays) ? Math.max(0, Math.min(365, Math.round(offsetDays))) : 0;
  const dt = base
    ? new Date(base.getFullYear(), base.getMonth(), base.getDate() + safeOffset)
    : (() => {
        const now = new Date();
        return new Date(now.getFullYear(), now.getMonth(), now.getDate() + safeOffset);
      })();
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 将目标剩余天数格式化为温和、无焦虑的徽标文案：
 * - `daysLeft > 0`：「还有 N 天」（7 天内轻暖木提示）
 * - `daysLeft === 0`：「今天截止」
 * - `daysLeft < 0`：「温和顺延 N 天」（柔和中性，绝不标红或称“逾期”）
 */
export function formatGoalDaysLeft(
  daysLeft: number | null | undefined,
  targetDate: string | null | undefined,
): GoalDaysLeftBadge | null {
  if (!targetDate || daysLeft === null || daysLeft === undefined) {
    return null;
  }
  if (daysLeft > 0) {
    return {
      text: `还有 ${daysLeft} 天`,
      tone: daysLeft <= 7 ? 'warm' : 'neutral',
    };
  }
  if (daysLeft === 0) {
    return {
      text: '今天截止',
      tone: 'accent',
    };
  }
  return {
    text: `温和顺延 ${Math.abs(daysLeft)} 天`,
    tone: 'neutral',
  };
}

/** 将计划日期 `YYYY-MM-DD` 格式化为简洁可读的中文短标签（今天 / 明天 / M月D日）。 */
export function formatShortPlanDate(
  plannedDate: string | null | undefined,
  todayStr?: string,
): string | null {
  if (!plannedDate) return null;
  const resolvedToday = todayStr ?? getLocalTodayParts().dateStr;
  if (plannedDate === resolvedToday) return '今天';
  const tomorrowStr = addDaysToLocalDateStr(resolvedToday, 1);
  if (plannedDate === tomorrowStr) return '明天';

  const parsed = parseLocalDateStr(plannedDate);
  const todayParsed = parseLocalDateStr(resolvedToday);
  if (!parsed) return plannedDate;
  if (todayParsed && parsed.getFullYear() === todayParsed.getFullYear()) {
    return `${parsed.getMonth() + 1}月${parsed.getDate()}日`;
  }
  return `${parsed.getFullYear()}/${parsed.getMonth() + 1}/${parsed.getDate()}`;
}

/**
 * 按 `stage_label` 对行动项做两层上限的轻分组（无标签归入「行动清单」）。
 * 每组内部优先展示待办项，已完成项柔和沉底，兼顾清爽与掌控感。
 */
export function groupTasksByStage(tasks: TaskOut[]): StageTaskGroup[] {
  const groupMap = new Map<string, TaskOut[]>();

  for (const task of tasks) {
    const label = task.stage_label.trim() || '行动清单';
    const existing = groupMap.get(label);
    if (existing) {
      existing.push(task);
    } else {
      groupMap.set(label, [task]);
    }
  }

  return Array.from(groupMap.entries()).map(([stageLabel, items]) => {
    const todoItems = items.filter((item) => item.status === 'todo');
    const doneItems = items.filter((item) => item.status === 'done');
    return {
      stageLabel,
      tasks: [...todoItems, ...doneItems],
      doneCount: doneItems.length,
      totalCount: items.length,
    };
  });
}
