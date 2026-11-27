/**
 * 沉浸专注工作台时间解析、时长校验与格式化工具集（focusUtils）。
 *
 * 核心职责：
 * 1. 手写本地时间解析函数 `parseLocalDateTime`，严格按本地时区解析后端 `YYYY-MM-DD HH:MM:SS`，
 *    严禁直接调用 `new Date(str)` 以规避不同内核下的时区偏移与防漂移误差；
 * 2. 提供防漂移时间戳差值计算、倒计时/心流正计时读数格式化及自定义分钟范围（5~180）校验。
 */

/** 一键零负担热身固定时长（分钟）。 */
export const WARMUP_MINS = 15;

/** 标准快捷时长预设（分钟）。 */
export const STANDARD_PRESET_MINS = [25, 45, 60, 90] as const;

/** 自定义专注时长合法范围（与设置 `focus.default_mins` 保持一致）。 */
export const MIN_CUSTOM_MINS = 5;
export const MAX_CUSTOM_MINS = 180;

/** 匹配后端返回的本地时间戳 `YYYY-MM-DD HH:MM:SS`（兼容 `T` 分隔及可选毫秒）。 */
const LOCAL_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

/**
 * 安全解析后端返回的本地时间字符串为毫秒时间戳。
 * 严格使用 `new Date(year, month - 1, day, hour, minute, second, ms)` 构造本地时间，
 * 彻底杜绝 `new Date("YYYY-MM-DD HH:MM:SS")` 在不同环境下按 UTC 解析造成的 8 小时偏差。
 */
export function parseLocalDateTime(dateTimeStr: string | null | undefined): number | null {
  if (!dateTimeStr) return null;
  const trimmed = dateTimeStr.trim();
  const match = LOCAL_DATETIME_REGEX.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

  const localDate = new Date(year, month - 1, day, hour, minute, second, ms);
  if (
    Number.isNaN(localDate.getTime()) ||
    localDate.getFullYear() !== year ||
    localDate.getMonth() !== month - 1 ||
    localDate.getDate() !== day ||
    localDate.getHours() !== hour ||
    localDate.getMinutes() !== minute ||
    localDate.getSeconds() !== second
  ) {
    return null;
  }

  return localDate.getTime();
}

/** 从本地时间字符串中安全提取 `HH:mm` 用于回执与顶部元信息展示。 */
export function extractHHMM(dateTimeStr: string | null | undefined): string {
  if (!dateTimeStr) return '--:--';
  const match = LOCAL_DATETIME_REGEX.exec(dateTimeStr.trim());
  if (!match) return '--:--';
  return `${match[4]}:${match[5]}`;
}

/** 将秒数格式化为等宽时钟字符串 `MM:SS`（超过 99 分钟自动延展为 3 位分钟如 `120:00`）。 */
export function formatClockMMSS(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/** 将秒数格式化为易读的中文累计时长（如 `18 分 24 秒`、`1 小时 05 分`）。 */
export function formatElapsedChinese(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSeconds / 3600);
  const mins = Math.floor((safeSeconds % 3600) / 60);
  const secs = safeSeconds % 60;

  if (hours > 0) {
    return `${hours} 小时 ${String(mins).padStart(2, '0')} 分 ${String(secs).padStart(2, '0')} 秒`;
  }
  return `${mins} 分 ${String(secs).padStart(2, '0')} 秒`;
}

/** 校验准备态中的自定义专注时长输入（支持 `5`~`180` 整数分钟）。 */
export interface CustomDurationValidation {
  valid: boolean;
  value: number | null;
  error: string | null;
}

export function validateCustomMinutes(raw: string): CustomDurationValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      value: null,
      error: `请输入 ${MIN_CUSTOM_MINS} ~ ${MAX_CUSTOM_MINS} 之间的专注分钟数`,
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: '请输入纯整数分钟（不含小数点或符号）',
    };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    return {
      valid: false,
      value: null,
      error: `请输入 ${MIN_CUSTOM_MINS} ~ ${MAX_CUSTOM_MINS} 之间的有效整数`,
    };
  }
  if (num < MIN_CUSTOM_MINS) {
    return {
      valid: false,
      value: null,
      error: `单次自定义时长最少为 ${MIN_CUSTOM_MINS} 分钟`,
    };
  }
  if (num > MAX_CUSTOM_MINS) {
    return {
      valid: false,
      value: null,
      error: `单次专注建议不超过 ${MAX_CUSTOM_MINS} 分钟，适当休息更高效`,
    };
  }
  return {
    valid: true,
    value: num,
    error: null,
  };
}

/** 判断指定时长是否命中内置预设（15 / 25 / 45 / 60 / 90）。 */
export function isBuiltinPreset(mins: number): boolean {
  return (
    mins === WARMUP_MINS ||
    (STANDARD_PRESET_MINS as readonly number[]).includes(mins)
  );
}

/** 将外部默认时长钳位至合法范围（供准备态初始化使用）。 */
export function clampFocusMinutes(mins: number | null | undefined, fallback = 25): number {
  if (typeof mins !== 'number' || !Number.isFinite(mins)) return fallback;
  const rounded = Math.round(mins);
  return Math.min(MAX_CUSTOM_MINS, Math.max(MIN_CUSTOM_MINS, rounded));
}
