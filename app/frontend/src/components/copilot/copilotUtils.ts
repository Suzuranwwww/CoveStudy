/**
 * AI 伴学与学习周复盘纯函数工具集（copilotUtils）。
 *
 * 职责：
 * 1. 提供轻量安全的多段文本块解析器（支持段落、标题、无序/有序列表、引用与代码块，以及行内粗体/代码），
 *    无需引入重型第三方 Markdown 依赖，杜绝 `dangerouslySetInnerHTML` XSS 风险；
 * 2. 提供一键导出/复制的 Markdown 学习复盘周报生成器（无硬编码软件名，动态读取品牌配置）；
 * 3. 提供桌面壳兼容的剪贴板复制、时长与 Token 文案格式化及当前时分生成函数。
 */

import type { AiChatRole, AiWeeklyReviewOut } from '@/types/api';

/** 前端会话区展示的单条对话消息模型。 */
export interface CopilotChatMessage {
  id: string;
  role: AiChatRole;
  content: string;
  createdAt: string;
  /** AI 回复专属：后端实际消耗的总 Token 数 */
  totalTokens?: number;
  /** AI 回复专属：后端耗时（毫秒） */
  latencyMs?: number;
  /** AI 回复专属：本轮后端实际注入的上下文说明 */
  contextUsed?: string;
  /** AI 回复专属：本轮命中的 Skill 斜杠命令名（不含前导 `/`） */
  activeCommand?: string;
  /** AI 回复专属：本轮实际预加载或 AI 自主翻阅的参考文档相对路径 */
  skillReferencesUsed?: string[];
  /** 该轮提问是否发送失败（失败消息保留展示但不混入后续正常 history） */
  failed?: boolean;
}

/** 轻量安全富文本块结构。 */
export type CopilotTextBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'quote'; lines: string[] }
  | { type: 'code'; lang: string; content: string };

/** 行内轻量片段结构（普通文本 / 行内代码 / 加粗文本）。 */
export type CopilotInlineSpan =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; text: string };

/** 获取当前本地 `HH:MM` 时间戳用于对话气泡显示。 */
export function formatNowHHMM(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 生成本地轻量唯一消息 ID。 */
export function createMessageId(prefix: 'u' | 'a'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 将分钟数格式化为通俗中文时长文案（如 `35 分钟`、`1 小时 25 分钟`）。 */
export function formatFocusDuration(minutes: number | null | undefined): string {
  const safe = typeof minutes === 'number' && Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : 0;
  if (safe < 60) {
    return `${safe} 分钟`;
  }
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

/** 格式化数字为安全非负整数或一位小数。 */
export function toSafeNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return fallback;
}

/**
 * 兼容标准浏览器与桌面 WebView 环境的剪贴板复制工具。
 * 优先调用 `navigator.clipboard.writeText`，失败时回退至离屏 textarea 选区复制。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 部分桌面内嵌 WebView 权限受限，自动回退至兼容方案
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 将 AI 回复正文安全拆解为结构化块（标题 / 段落 / 无序列表 / 有序列表 / 引用 / 代码块），
 * 确保段落换行、列表与代码片段在聊天卡片内清晰易读。
 */
export function parseCopilotBlocks(rawText: string): CopilotTextBlock[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const blocks: CopilotTextBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 围栏代码块 ```lang ... ```
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // Markdown 标题 # ~ ####
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // 引用块 > ...
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        const cleaned = lines[i].trim().replace(/^>\s?/, '');
        if (cleaned) quoteLines.push(cleaned);
        i += 1;
      }
      if (quoteLines.length > 0) {
        blocks.push({ type: 'quote', lines: quoteLines });
      }
      continue;
    }

    // 无序列表 - / * / •
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // 有序列表 1. / 1) / 1、
    if (/^\d+[.)、]\s*/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)、]\s*/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.)、]\s*/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // 普通段落（保留连续非空行换行，遇结构化块立即终止）
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = lines[i].trim();
      if (
        !curr ||
        curr.startsWith('```') ||
        /^(#{1,4})\s+/.test(curr) ||
        curr.startsWith('>') ||
        /^[-*•]\s+/.test(curr) ||
        /^\d+[.)、]\s*/.test(curr)
      ) {
        break;
      }
      paraLines.push(curr);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}

/**
 * 将单行文本切分为轻量行内片段（支持 `` `行内代码` `` 与 `**加粗**`），
 * 不做 HTML 注入，100% 安全交由 React 渲染。
 */
export function tokenizeInlineSpans(line: string): CopilotInlineSpan[] {
  const spans: CopilotInlineSpan[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ type: 'text', text: line.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      spans.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      spans.push({ type: 'bold', text: token.slice(2, -2) });
    } else {
      spans.push({ type: 'text', text: token });
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    spans.push({ type: 'text', text: line.slice(lastIndex) });
  }

  return spans.length > 0 ? spans : [{ type: 'text', text: line }];
}

/**
 * 将后端返回的 `AiWeeklyReviewOut` 生成整洁可分享的 Markdown 周报文本。
 * 严格遵循 N-04：品牌名称从动态配置 `brandDisplayName` 传入，绝不硬编码软件名。
 */
export function buildWeeklyReviewMarkdown(
  review: AiWeeklyReviewOut,
  brandDisplayName?: string,
): string {
  const stats = review.stats_summary ?? {};
  const totalFocusMins = toSafeNumber(stats.total_focus_mins, 0);
  const activeDays = toSafeNumber(stats.active_days, 0);
  const days = toSafeNumber(stats.days, 7);
  const avgDailyMins = toSafeNumber(stats.avg_daily_mins, 0);
  const completedSessions = toSafeNumber(stats.completed_sessions, 0);
  const completedTasks = toSafeNumber(stats.completed_tasks, 0);
  const reflectionsCount = toSafeNumber(stats.reflections_count, 0);
  const streakDays = toSafeNumber(stats.streak_days, 0);
  const goalsProgress = Array.isArray(stats.goals_progress) ? stats.goals_progress : [];

  const titlePrefix = brandDisplayName?.trim() ? `${brandDisplayName.trim()} · ` : '';
  const lines: string[] = [
    `# ${titlePrefix}学习复盘周报`,
    '',
    `> 复盘周期：${review.period_label}`,
    '',
    '## 一、周期学习数据',
    '',
    `- **累计专注**：${totalFocusMins} 分钟（${formatFocusDuration(totalFocusMins)}）`,
    `- **活跃天数**：${activeDays} / ${days} 天（当前连续 ${streakDays} 天）`,
    `- **日均专注**：${Number.isInteger(avgDailyMins) ? avgDailyMins : avgDailyMins.toFixed(1)} 分钟/天`,
    `- **完成专注段**：${completedSessions} 段`,
    `- **完成行动项**：${completedTasks} 项`,
    `- **沉淀认知卡**：${reflectionsCount} 条`,
  ];

  if (goalsProgress.length > 0) {
    lines.push('', '## 二、活跃目标进展', '');
    for (const goal of goalsProgress) {
      const ratio =
        goal.total_tasks > 0
          ? `${goal.completed_tasks}/${goal.total_tasks}（${Math.round((goal.completed_tasks / goal.total_tasks) * 100)}%）`
          : '暂无拆解任务';
      const stage = goal.current_stage ? ` · 阶段：${goal.current_stage}` : '';
      const due =
        typeof goal.days_left === 'number'
          ? goal.days_left >= 0
            ? ` · 距截止 ${goal.days_left} 天`
            : ` · 已超期 ${Math.abs(goal.days_left)} 天`
          : '';
      lines.push(
        `- **${goal.title}**${stage}：任务 ${ratio}，累计专注 ${goal.total_focus_mins} 分钟${due}`,
      );
    }
  }

  const sectionOffset = goalsProgress.length > 0 ? ['三', '四', '五'] : ['二', '三', '四'];

  lines.push('', `## ${sectionOffset[0]}、周期亮点`, '');
  if (review.highlights.length > 0) {
    for (const item of review.highlights) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push('- 本周期保持了学习记录，继续稳步积累。');
  }

  lines.push('', `## ${sectionOffset[1]}、卡点与节奏观察`, '');
  if (review.bottlenecks.length > 0) {
    for (const item of review.bottlenecks) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push('- 暂无明显节奏卡点，保持舒适可持续的学习频率即可。');
  }

  lines.push('', `## ${sectionOffset[2]}、下周期微调建议`, '');
  if (review.next_week_tips.length > 0) {
    for (const item of review.next_week_tips) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push('- 每天先从一段 25 分钟微专注起步，收工后花 10 秒写下核心心得。');
  }

  return lines.join('\n');
}
