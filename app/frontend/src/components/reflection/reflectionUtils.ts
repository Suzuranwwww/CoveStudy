/**
 * 收工小结、掌握度与费曼认知卡辅助工具（reflectionUtils）。
 *
 * 职责：
 * 1. 统一定义四档掌握度（0=纯小结未检验 / 1=初识 / 2=基本掌握 / 3=扎实掌握）的中文文案与设计令牌样式映射；
 * 2. 提供全站一致的零硬编码色值风格配置，确保在晨光手账 / 极简白昼 / 静谧深空三套主题下表现协调；
 * 3. 提供小结时间提取、核心认知卡分段与掌握度安全钳位等纯函数，供 `ReflectionCard` 与 `FeynmanCheckPanel` 复用。
 */

import type { FeynmanQAItem } from '@/types/api';

export type MasteryLevelCode = 0 | 1 | 2 | 3;

export interface MasteryBadgeMeta {
  level: MasteryLevelCode;
  /** 完整掌握度徽标文案 */
  label: string;
  /** 精简文案（适合窄卡片场景） */
  shortLabel: string;
  /** 温和鼓励语 */
  description: string;
  /** 实心星级数量（0 表示纯小结未检验） */
  stars: 0 | 1 | 2 | 3;
  /** 全部绑定 themes.css 设计令牌，零硬编码色值 */
  colorVar: string;
  softBgVar: string;
  borderVar: string;
}

const MASTERY_META_MAP: Record<MasteryLevelCode, MasteryBadgeMeta> = {
  0: {
    level: 0,
    label: '纯小结未检验',
    shortLabel: '纯小结',
    description: '已离线安全留存心得，随时可补做 AI 费曼验收',
    stars: 0,
    colorVar: 'var(--text-secondary)',
    softBgVar: 'var(--bg-surface-subtle)',
    borderVar: 'var(--border-default)',
  },
  1: {
    level: 1,
    label: '初识',
    shortLabel: '初识',
    description: '已建立初步印象，结合薄弱点再复习一遍会更稳',
    stars: 1,
    colorVar: 'var(--status-off)',
    softBgVar: 'var(--status-off-soft)',
    borderVar: 'var(--status-off-border)',
  },
  2: {
    level: 2,
    label: '基本掌握',
    shortLabel: '基本掌握',
    description: '核心脉络清晰，补齐边界细节就能融会贯通',
    stars: 2,
    colorVar: 'var(--status-idle)',
    softBgVar: 'var(--status-idle-soft)',
    borderVar: 'var(--status-idle-border)',
  },
  3: {
    level: 3,
    label: '扎实掌握',
    shortLabel: '扎实掌握',
    description: '能用大白话讲透关键机制，已内化为稳固认知',
    stars: 3,
    colorVar: 'var(--status-on)',
    softBgVar: 'var(--status-on-soft)',
    borderVar: 'var(--status-on-border)',
  },
};

/** 将后端返回的整数掌握度安全钳位至 0 / 1 / 2 / 3。 */
export function clampMasteryLevel(level: number | null | undefined): MasteryLevelCode {
  if (typeof level !== 'number' || !Number.isFinite(level)) {
    return 0;
  }
  const rounded = Math.round(level);
  if (rounded <= 0) return 0;
  if (rounded === 1) return 1;
  if (rounded === 2) return 2;
  return 3;
}

/** 获取指定掌握度对应的设计令牌配色与文案元数据。 */
export function getMasteryMeta(level: number | null | undefined): MasteryBadgeMeta {
  return MASTERY_META_MAP[clampMasteryLevel(level)];
}

/** 从本地时间字符串（如 `YYYY-MM-DD HH:MM:SS` 或 ISO 串）提取 `HH:MM`。 */
export function extractReflectionHHMM(value?: string | null): string {
  if (!value) return '';
  const match = value.match(/(?:T|\s)(\d{2}:\d{2})/);
  return match ? match[1] : '';
}

/** 格式化单条小结的短日期（`YYYY-MM-DD` -> `M月D日`）。 */
export function formatReflectionShortDate(dateStr?: string | null): string {
  if (!dateStr) return '';
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateStr;
  return `${Number(match[2])}月${Number(match[3])}日`;
}

/** 安全归一化后端返回的费曼问答数组，过滤空项防止渲染异常。 */
export function normalizeFeynmanQA(items?: FeynmanQAItem[] | null): FeynmanQAItem[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item): item is FeynmanQAItem => Boolean(item && typeof item.question === 'string'))
    .map((item) => ({
      question: item.question.trim(),
      user_answer: typeof item.user_answer === 'string' ? item.user_answer.trim() : '',
      feedback: typeof item.feedback === 'string' ? item.feedback.trim() : '',
    }))
    .filter((item) => item.question.length > 0);
}

/** 将多行核心认知卡文本拆分为干净的可读段落数组。 */
export function splitKnowledgeCardLines(cardText?: string | null): string[] {
  if (!cardText) return [];
  return cardText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 格式化 AI 耗时提示（如 `842` -> `0.8s`）。 */
export function formatLatencyHint(latencyMs?: number | null): string {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs <= 0) {
    return '';
  }
  if (latencyMs < 1000) {
    return `${Math.round(latencyMs)}ms`;
  }
  return `${(latencyMs / 1000).toFixed(1)}s`;
}
