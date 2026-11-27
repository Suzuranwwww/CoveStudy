/**
 * V1.6「专 Skill 专办」前端纯工具函数（skillUtils.ts）。
 *
 * 职责：
 * 1. 对话框快捷安装指令识别（`/install ...`、`/skill ...`、`git clone ...`、`github:owner/repo`、
 *    GitHub 仓库/文件链接及公开 `.md/.txt` 直链），严防把普通提问误判为安装命令；
 * 2. 统一的 Skill 来源文案、字数健康灯、本地上传前置格式/大小校验与草案数据结构定义。
 */

import {
  SKILL_INJECT_MAX_CHARS,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NEEDS_CONDENSE_CHARS,
  type SkillSourceType,
} from '@/types/api';

/** 统一的可编辑 Skill 预览草案结构（供三合一导入通道与对话窗快捷安装共用）。 */
export interface SkillDraftData {
  name: string;
  description: string;
  instructions: string;
  source_type: SkillSourceType;
  source_ref: string;
  raw_char_count?: number;
  truncated?: boolean;
  /** 通道 ③ AI 定制生成时携带的耗时与 Token 元信息 */
  ai_latency_ms?: number;
  ai_total_tokens?: number;
}

/** 对话框输入识别出的 Skill 快捷安装命令。 */
export interface DetectedSkillCommand {
  commandOrUrl: string;
  triggerType: 'slash' | 'direct';
  summaryLabel: string;
}

export const SKILL_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const SKILL_ALLOWED_EXTENSIONS = ['.md', '.txt', '.json', '.zip'] as const;

const SLASH_INSTALL_RE = /^\/(?:install|skill)\s+(.+)$/i;
const SINGLE_URL_RE = /^https?:\/\/[^\s"'<>`]+$/i;
const GITHUB_REPO_URL_RE =
  /^https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s"'<>`]*)?$/i;
const RAW_GITHUB_URL_RE = /^https?:\/\/raw\.githubusercontent\.com\/[^\s"'<>`]+$/i;
const DIRECT_TEXT_URL_RE = /^https?:\/\/[^\s"'<>`]+\.(?:md|txt)(?:[?#][^\s"'<>`]*)?$/i;
const GITHUB_SHORTHAND_EXACT_RE =
  /^["']?github:\s*[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[A-Za-z0-9_./-]*)?["']?$/i;
const GIT_CLONE_LINE_RE = /^git\s+clone\s+.+$/i;
const CLI_GITHUB_SHORTHAND_RE =
  /^[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./:@"'=-]+){0,6}\s+["']?github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[A-Za-z0-9_./-]*)?["']?$/i;

/**
 * 识别对话窗输入是否为 Skill 快捷安装指令：
 * - 命中 `/install ...` 或 `/skill ...` 前缀时直接提取目标；
 * - 整条输入为清晰的 `git clone ...`、`github:owner/repo`、GitHub 链接或 `.md/.txt` 直链时自动识别；
 * - 包含普通自然语言提问（如“帮我解释 https://github.com/... 的代码”）时不误触发。
 */
export function detectChatSkillInstallCommand(rawText: string): DetectedSkillCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // 1. 显式斜杠指令：/install <目标> 或 /skill <目标>
  const slashMatch = SLASH_INSTALL_RE.exec(trimmed);
  if (slashMatch) {
    const payload = slashMatch[1].trim();
    if (!payload) return null;
    return {
      commandOrUrl: payload,
      triggerType: 'slash',
      summaryLabel: '斜杠快捷安装指令',
    };
  }

  // 非斜杠模式仅识别单行干净粘贴内容，避免误拦多行提问或代码粘贴
  if (trimmed.includes('\n') || trimmed.length > 500) {
    return null;
  }

  // 2. git clone ... 命令
  if (GIT_CLONE_LINE_RE.test(trimmed)) {
    return {
      commandOrUrl: trimmed,
      triggerType: 'direct',
      summaryLabel: 'Git 克隆安装命令',
    };
  }

  // 3. github:owner/repo(#branch) 简写或单行 CLI 插件命令
  if (GITHUB_SHORTHAND_EXACT_RE.test(trimmed) || CLI_GITHUB_SHORTHAND_RE.test(trimmed)) {
    return {
      commandOrUrl: trimmed,
      triggerType: 'direct',
      summaryLabel: 'GitHub 简写地址',
    };
  }

  // 4. 纯链接（整行仅为一个公开 URL）
  if (SINGLE_URL_RE.test(trimmed)) {
    if (GITHUB_REPO_URL_RE.test(trimmed)) {
      return {
        commandOrUrl: trimmed,
        triggerType: 'direct',
        summaryLabel: 'GitHub 仓库 / 文档链接',
      };
    }
    if (RAW_GITHUB_URL_RE.test(trimmed) || DIRECT_TEXT_URL_RE.test(trimmed)) {
      return {
        commandOrUrl: trimmed,
        triggerType: 'direct',
        summaryLabel: '纯文本 Skill 直链',
      };
    }
  }

  return null;
}

/** 将后端 `source_type` 枚举映射为简洁中文来源标签。 */
export function getSkillSourceLabel(sourceType: SkillSourceType): string {
  switch (sourceType) {
    case 'upload':
      return '本地上传';
    case 'git':
      return 'Git 拉取';
    case 'ai_generated':
      return 'AI 定制';
    case 'manual':
    default:
      return '手动编写';
  }
}

/** 依据当前指令字数返回健康状态与省流提示。 */
export function getSkillCharHealth(charCount: number): {
  tone: 'ok' | 'warn' | 'over';
  label: string;
} {
  if (charCount > SKILL_INSTRUCTIONS_MAX) {
    return {
      tone: 'over',
      label: `超出 ${SKILL_INSTRUCTIONS_MAX} 字上限`,
    };
  }
  if (charCount > SKILL_NEEDS_CONDENSE_CHARS) {
    return {
      tone: 'warn',
      label: '偏长 · 建议 AI 浓缩省流',
    };
  }
  if (charCount > SKILL_INJECT_MAX_CHARS) {
    return {
      tone: 'ok',
      label: `注入时按 ${SKILL_INJECT_MAX_CHARS} 字自动精简`,
    };
  }
  return {
    tone: 'ok',
    label: '精炼低耗',
  };
}

/** 校验待上传的本地技能文件格式与大小，不合法时返回通俗中文原因。 */
export function validateSkillUploadFile(file: File): string | null {
  const lowerName = file.name.toLowerCase();
  const allowed = SKILL_ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  if (!allowed) {
    return '仅支持 .md、.txt、.json 或 .zip 格式的技能文件（纯文本安全读取，不执行任何脚本）。';
  }
  if (file.size <= 0) {
    return '所选文件为空，请确认文件内容后重新选择。';
  }
  if (file.size > SKILL_UPLOAD_MAX_BYTES) {
    return '文件大小不能超过 5MB，请精简后重试。';
  }
  return null;
}
