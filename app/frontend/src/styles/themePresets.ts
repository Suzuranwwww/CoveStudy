/**
 * 预设主题元信息、排版松紧度选项、主强调色色盘与动态色阶计算工具。
 *
 * - 集中声明 3 套预设皮肤的名称与说明，供设置中心渲染预览卡片；
 * - 提供将用户自定义 HEX 主色转换为 hover / soft / border / 对比文字色的纯函数，
 *   确保自定义主强调色在浅色与深色皮肤下都具备优雅对比度。
 */

import type { DensityName, FontScaleName, ThemeName } from '@/types/api';

export interface ThemePresetMeta {
  id: ThemeName;
  name: string;
  subtitle: string;
  isDark: boolean;
}

export interface DensityOptionMeta {
  id: DensityName;
  name: string;
  description: string;
}

export interface FontScaleOptionMeta {
  id: FontScaleName;
  name: string;
  description: string;
}

export interface AccentSwatch {
  name: string;
  hex: string;
}

/** 3 套设计师预设皮肤元数据（色彩本身全部由 themes.css 的 [data-theme] 驱动）。 */
export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: 'warm-paper',
    name: '晨光手账',
    subtitle: '柔和护眼米白纸感，温润浅米侧栏与舒展圆角',
    isDark: false,
  },
  {
    id: 'minimal-crisp',
    name: '极简白昼',
    subtitle: '纯净灰白高留白，极细冷灰边框与利落排版',
    isDark: false,
  },
  {
    id: 'quiet-dark',
    name: '静谧深空',
    subtitle: '低对比深蓝灰底色，柔和微光边界，深夜沉浸',
    isDark: true,
  },
];

/** 排版松紧度选项。 */
export const DENSITY_OPTIONS: DensityOptionMeta[] = [
  {
    id: 'comfortable',
    name: '舒展模式',
    description: '宽裕的留白与呼吸感，适合日常阅读与长时间专注',
  },
  {
    id: 'compact',
    name: '紧凑模式',
    description: '更高的信息展示密度，适合小屏窗口与高效浏览',
  },
];

/** 全局界面字号选项（标准字号 / 大字舒适）。 */
export const FONT_SCALE_OPTIONS: FontScaleOptionMeta[] = [
  {
    id: 'standard',
    name: '标准字号',
    description: '均衡精致的默认阅读字号，兼顾信息密度与桌面观感',
  },
  {
    id: 'large',
    name: '大字舒适',
    description: '放大全站文字与控件高度，适合高分屏与长时间阅读',
  },
];

/** 精选快捷主强调色色盘（合法 6 位 HEX，与后端 ui.accent 校验规则一致）。 */
export const ACCENT_SWATCHES: AccentSwatch[] = [
  { name: '晨曦天青', hex: '#227EAD' },
  { name: '极简钴蓝', hex: '#2563EB' },
  { name: '森雾松绿', hex: '#1E8755' },
  { name: '暖木琥珀', hex: '#B86E1D' },
  { name: '暮光陶红', hex: '#C4533A' },
  { name: '静夜鸢尾', hex: '#6D5BD0' },
];

/** 将合法 6 位 HEX 转为 RGB 分量。 */
function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const intVal = Number.parseInt(match[1], 16);
  return {
    r: (intVal >> 16) & 255,
    g: (intVal >> 8) & 255,
    b: intVal & 255,
  };
}

/** 按比例微调亮度（amount > 0 变亮，< 0 变深）。 */
function shiftColor(r: number, g: number, b: number, amount: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  const nr = clamp(r + 255 * amount);
  const ng = clamp(g + 255 * amount);
  const nb = clamp(b + 255 * amount);
  return `#${((1 << 24) + (nr << 16) + (ng << 8) + nb).toString(16).slice(1)}`;
}

/** 基于相对亮度自动计算强调色上的最佳文字色（保证按钮可读性）。 */
function pickContrastText(r: number, g: number, b: number): string {
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.64 ? '#151922' : '#ffffff';
}

const OVERRIDE_KEYS = [
  '--accent',
  '--accent-hover',
  '--accent-soft',
  '--accent-border',
  '--accent-ring',
  '--text-on-accent',
  '--bg-active',
] as const;

/**
 * 将自定义强调色应用到目标元素（通常为 `document.documentElement`）。
 * 若 `accentHex` 为空串或非法格式，则清除覆写以恢复当前主题预设的默认强调色。
 */
export function applyAccentTokens(
  target: HTMLElement,
  accentHex: string,
  theme: ThemeName,
): void {
  const rgb = hexToRgb(accentHex);
  if (!rgb) {
    for (const key of OVERRIDE_KEYS) {
      target.style.removeProperty(key);
    }
    return;
  }

  const isDark = theme === 'quiet-dark';
  const hoverHex = shiftColor(rgb.r, rgb.g, rgb.b, isDark ? 0.08 : -0.09);
  const softAlpha = isDark ? 0.17 : 0.11;
  const borderAlpha = isDark ? 0.36 : 0.30;
  const ringAlpha = isDark ? 0.28 : 0.22;
  const activeAlpha = isDark ? 0.16 : 0.10;

  target.style.setProperty('--accent', accentHex.toLowerCase());
  target.style.setProperty('--accent-hover', hoverHex);
  target.style.setProperty('--accent-soft', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${softAlpha})`);
  target.style.setProperty('--accent-border', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${borderAlpha})`);
  target.style.setProperty('--accent-ring', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${ringAlpha})`);
  target.style.setProperty('--text-on-accent', pickContrastText(rgb.r, rgb.g, rgb.b));
  target.style.setProperty('--bg-active', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${activeAlpha})`);
}
