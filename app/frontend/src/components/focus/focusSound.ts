/**
 * 沉浸专注轻量 Web Audio 提示音合成与静音偏好管理（focusSound）。
 *
 * 职责：
 * 1. 当倒计时平滑归零转入「心流正计时」时，通过原生 Web Audio API 合成一段极柔和的风铃/木琴三音和声，
 *    零外部音频文件依赖，不打断心流；
 * 2. 持久化用户的提示音静音偏好到 `localStorage`，在受限环境下静默降级不报错。
 */

const SOUND_MUTED_STORAGE_KEY = 'study_companion_focus_sound_muted_v1';

/** 读取用户是否关闭了到点提示音（默认开启）。 */
export function loadFocusSoundMuted(): boolean {
  try {
    return window.localStorage.getItem(SOUND_MUTED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** 保存用户的提示音静音开关偏好。 */
export function saveFocusSoundMuted(muted: boolean): void {
  try {
    window.localStorage.setItem(SOUND_MUTED_STORAGE_KEY, muted ? '1' : '0');
  } catch {
    // 无痕或受限存储环境忽略异常
  }
}

/** 获取兼容前缀的 Web AudioContext 构造函数。 */
function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const audioGlobal = window as Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return audioGlobal.AudioContext ?? audioGlobal.webkitAudioContext ?? null;
}

/**
 * 合成并播放一段极轻柔悦耳的风铃/木琴三音提示（C5 -> E5 -> G5 柔和衰减泛音）。
 * 播完后自动释放 AudioContext，避免长期占用桌面端音频句柄。
 */
export function playGentleChime(): boolean {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return false;

  try {
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.24, ctx.currentTime);
    masterGain.connect(ctx.destination);

    // 柔和五声音阶风铃/木琴和弦（起始偏移秒、基频 Hz、音量峰值、衰减时长秒）
    const notes: Array<{ offset: number; freq: number; peak: number; decay: number }> = [
      { offset: 0.0, freq: 523.25, peak: 0.36, decay: 1.35 }, // C5
      { offset: 0.16, freq: 659.25, peak: 0.32, decay: 1.45 }, // E5
      { offset: 0.33, freq: 783.99, peak: 0.28, decay: 1.65 }, // G5
      { offset: 0.52, freq: 1046.5, peak: 0.16, decay: 1.75 }, // C6 柔光尾音
    ];

    const baseTime = ctx.currentTime + 0.03;

    for (const note of notes) {
      const start = baseTime + note.offset;
      const stop = start + note.decay + 0.08;

      // 主正弦波（温润木琴基音）
      const fundamental = ctx.createOscillator();
      const fundamentalGain = ctx.createGain();
      fundamental.type = 'sine';
      fundamental.frequency.setValueAtTime(note.freq, start);

      fundamentalGain.gain.setValueAtTime(0.0001, start);
      fundamentalGain.gain.linearRampToValueAtTime(note.peak, start + 0.022);
      fundamentalGain.gain.exponentialRampToValueAtTime(0.0001, start + note.decay);

      fundamental.connect(fundamentalGain);
      fundamentalGain.connect(masterGain);

      fundamental.start(start);
      fundamental.stop(stop);

      // 轻柔二次泛音（增添风铃通透感）
      const shimmer = ctx.createOscillator();
      const shimmerGain = ctx.createGain();
      shimmer.type = 'sine';
      shimmer.frequency.setValueAtTime(note.freq * 2, start);

      shimmerGain.gain.setValueAtTime(0.0001, start);
      shimmerGain.gain.linearRampToValueAtTime(note.peak * 0.14, start + 0.015);
      shimmerGain.gain.exponentialRampToValueAtTime(0.0001, start + note.decay * 0.55);

      shimmer.connect(shimmerGain);
      shimmerGain.connect(masterGain);

      shimmer.start(start);
      shimmer.stop(start + note.decay * 0.6);
    }

    // 播放完毕后安全关闭上下文释放资源
    window.setTimeout(() => {
      void ctx.close().catch(() => {
        // 忽略重复关闭异常
      });
    }, 2600);

    return true;
  } catch {
    return false;
  }
}
