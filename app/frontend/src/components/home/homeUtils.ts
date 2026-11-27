/**
 * 首页大厅与学习日历通用工具函数（homeUtils）。
 *
 * 职责：
 * 1. 四时段静态插画与问候语解析（支持 URL 调试参数 `?_hour=0..23` 便于视觉走查）；
 * 2. 本地日期格式化、星期计算与时间戳 `HH:mm` 提取（严格使用本地时区，规避 UTC 偏移）；
 * 3. 分钟时长通俗中文展示格式化与日历年份范围常量。
 */

export type HeroTimePeriod = 'morning' | 'afternoon' | 'evening' | 'night';

export interface HeroPeriodConfig {
  period: HeroTimePeriod;
  /** 时段短标签（用于徽章辅助说明） */
  periodLabel: string;
  /** 时段问候主文案 */
  greeting: string;
  /** 静态背景插画相对路径（映射后端 /assets/img/） */
  image: string;
  /** 画面本身是否为深色夜景（用于决定大厅文字极性与遮罩） */
  isDarkArtwork: boolean;
}

/** 学习大厅轮播短句结构（主句 + 温润副句，构建杂志感双行层次）。 */
export interface HeroQuote {
  main: string;
  sub: string;
}

const PERIOD_HERO_QUOTES: Record<HeroTimePeriod, readonly HeroQuote[]> = {
  morning: [
    {
      main: '晨光正好，适合攻克今天最硬的一块骨头',
      sub: '思路最清澈的清晨，留给真正重要的一件小事。',
    },
    {
      main: '新的一天，先用 15 分钟把节奏点亮',
      sub: '不用一口气跑完长途，迈出第一步就已经领先昨天的自己。',
    },
    {
      main: '醒来不必急着追赶，坐到桌前就很好',
      sub: '给自己倒一杯温水，安静地把今天的第一个章节翻开。',
    },
    {
      main: '清晨的风很轻，别把今天排得太满',
      sub: '挑出最值得做的两三件事，慢慢推进，心里反而踏实。',
    },
    {
      main: '把早晨的第一个专注，留给最在意的事',
      sub: '在外界消息涌来之前，先安静地向前走一小段。',
    },
    {
      main: '今天的页码还是崭新的，从容起笔就好',
      sub: '昨天的遗憾已经翻篇，此刻落在纸上的每一笔都算数。',
    },
  ],
  afternoon: [
    {
      main: '午后静水深流，把思绪收回到桌前',
      sub: '关掉多余的噪音，给大脑留一段不被打断的安静时光。',
    },
    {
      main: '趁着午后安静，把一个卡点彻底弄懂',
      sub: '真正吃透一个概念，胜过走马观花刷完十页笔记。',
    },
    {
      main: '下午有点倦意也没关系，从最轻的开始',
      sub: '允许状态有起伏，先翻开笔记读五分钟，节奏会慢慢回来。',
    },
    {
      main: '不必一口气学完所有，专注当下这一小节',
      sub: '把注意力收回眼前的纸面，时间会温柔回报这份沉静。',
    },
    {
      main: '日光慢慢斜下来，你的积累也在悄悄生长',
      sub: '那些当下看起来微小的推进，回头看都是最稳的台阶。',
    },
    {
      main: '卡住的时候，不妨喝口水换个角度看看',
      sub: '学习不是和自己较劲，松弛一点，思路往往更容易接通。',
    },
  ],
  evening: [
    {
      main: '日暮收心，把零碎收获沉淀成底气',
      sub: '哪怕只有半小时的专注，也能让今天稳稳落地。',
    },
    {
      main: '傍晚的专注，最适合查漏补缺与复盘',
      sub: '花几分钟用大白话讲清刚学的知识，记忆会牢靠得多。',
    },
    {
      main: '天色暗下来，台灯亮起来，世界刚刚好安静',
      sub: '不用再羡慕别人的进度，把今天学过的内容温柔收个尾。',
    },
    {
      main: '晚风拂过的时候，记得肯定今天的自己',
      sub: '无论推进了多远，愿意坐下来认真对待，本身就很难得。',
    },
    {
      main: '把今天没搞懂的一道题，留在台灯下拆解',
      sub: '弄通一个模糊点，今晚就能睡得更踏实一点。',
    },
    {
      main: '一天的尾声，不必再往清单里硬塞任务',
      sub: '整理好刚记下的认知卡，让知识在安静里慢慢沉淀。',
    },
  ],
  night: [
    {
      main: '夜色沉静，推完这一小段就安心休息吧',
      sub: '克制而温和的晚间专注，比熬夜透支更容易长期坚持。',
    },
    {
      main: '安静的深夜，只和眼前这一页对话',
      sub: '不必贪多，完成一个清晰的小目标就是很棒的收官。',
    },
    {
      main: '夜深了，学累了就合上书，明天继续也不迟',
      sub: '好好睡一觉也是学习的一部分，大脑会在夜里替你整理记忆。',
    },
    {
      main: '灯光柔和，不必带着焦虑入睡',
      sub: '今天已经足够努力了，剩下的难题交给明早清醒的自己。',
    },
    {
      main: '深夜的进度慢一点也没关系，你在陪自己成长',
      sub: '放缓呼吸，把最后两行笔记写完，就可以安心道晚安。',
    },
    {
      main: '星光不问赶路人，但你要记得照顾好自己',
      sub: '长跑从不靠一夜透支，稳稳收工，明天依然精神饱满。',
    },
  ],
};

const UNIVERSAL_HERO_QUOTES: readonly HeroQuote[] = [
  {
    main: '慢慢来，反而最快',
    sub: '每天向前推进的一小步，都会在时间里汇成真正的底气。',
  },
  {
    main: '先完成，再完美',
    sub: '行动总会先于灵感抵达，翻开第一页时阻力就已经消去了一半。',
  },
  {
    main: '把难事拆小，把小事做透',
    sub: '拆到 15 到 25 分钟能上手的颗粒度，拖延就失去了抓手。',
  },
  {
    main: '专注本身，就是最好的复利',
    sub: '屏蔽外界喧嚣，这一刻的安静时光只属于你的成长。',
  },
  {
    main: '别和别人比进度，和昨天的自己比扎实',
    sub: '按自己的节奏稳步向前，认真走过的每一步都算数。',
  },
  {
    main: '持续微小的投入，胜过偶发的透支冲刺',
    sub: '保住今天的节拍，比燃烧明天更有长远的力量。',
  },
  {
    main: '不懂的地方，恰恰是进步的入口',
    sub: '把卡壳的问题摊在纸面上，拆解它就是变强的开始。',
  },
  {
    main: '少一点完美主义，多一点立刻开始',
    sub: '状态不是等来的，而是在坐下来专注 5 分钟后慢慢长出来的。',
  },
  {
    main: '读进去是输入，讲出来才是自己的',
    sub: '学完顺手记下两句大白话，知识才算真正落袋为安。',
  },
  {
    main: '种一棵树最好的时间是十年前，其次是现在',
    sub: '不必懊恼之前的空白，从今天这一段专注重新起笔。',
  },
  {
    main: '允许自己偶尔走神，轻轻拉回来就好',
    sub: '自责只会消耗电量，温和地回到当下才是最省力的习惯。',
  },
  {
    main: '今天就算只弄懂一个公式，也是实打实的收获',
    sub: '不必用满格标准苛责自己，微光攒多了也会照亮整条路。',
  },
  {
    main: '把担心的时间，拿出一半用来翻开书页',
    sub: '很多焦虑并不是因为太难，只是因为还没真正伸手去碰它。',
  },
  {
    main: '节奏乱了也没关系，随时可以从这一刻重启',
    sub: '中断从来不代表失败，重新坐回书桌的那一秒就已经赢了。',
  },
  {
    main: '不必每时每刻都燃起来，平静的坚持更走远',
    sub: '把学习变成像喝水散步一样自然的日常，反而最不容易放弃。',
  },
  {
    main: '先照顾好呼吸，再照顾好手头的题目',
    sub: '肩颈放松一点、呼吸深一点，安静的大脑运转得比慌张时更快。',
  },
  {
    main: '错题不是在否定你，是在替你排雷',
    sub: '现在暴露出的每一个漏洞，都是在帮未来的你多拿一分底气。',
  },
  {
    main: '哪怕今天只有 20 分钟，也值得认真对待',
    sub: '零碎时光连成线，也能在不知不觉间带你走出很远的距离。',
  },
  {
    main: '别被厚厚的目录吓到，你只需要读眼前这一页',
    sub: '抬头看山顶容易发怵，低头走好脚下三步就会越来越轻快。',
  },
  {
    main: '疲惫的时候，休息本身就是最高效的充电',
    sub: '松紧有度才能走得长久，不用因为停下来喘口气而愧疚。',
  },
  {
    main: '看不见变化的那段路，其实都在悄悄扎根',
    sub: '知识的内化从来不是线性的，再多给一点耐心，豁然开朗就在前方。',
  },
  {
    main: '把注意力留给能控制的事，心里就会安静很多',
    sub: '结果交给时间去发酵，此刻你只需要把这一段学扎实。',
  },
  {
    main: '记录下来的每一句困惑，都是未来变强的坐标',
    sub: '诚实面对“我这里还不懂”，比假装看懂更有力量。',
  },
  {
    main: '不用急着变成别人眼里的样子，按自己的步调长大',
    sub: '每个人都有自己的花期，把脚下的土壤耕耘好就足够了。',
  },
  {
    main: '感觉学不进去时，试着把目标缩到最小',
    sub: '只看一段视频、只背三张闪卡，迈过启动门槛后一切都会顺畅起来。',
  },
  {
    main: '安静地做完一件小事，会带来很踏实的快乐',
    sub: '那种“今天没有辜负自己”的轻盈感，值得你每天体验一次。',
  },
  {
    main: '别拿别人的高光，去和自己的草稿纸比较',
    sub: '谁的成长都有涂改和反复，认真涂改过的页面同样闪闪发光。',
  },
  {
    main: '把大目标放进远方，把温柔和专注留给今天',
    sub: '每天只负责把今天的这一小格填暖，远方自然会慢慢走近。',
  },
  {
    main: '学累了就抬头看看窗外，风景和书本都在等你',
    sub: '让眼睛和思绪短暂歇一歇，回来时灵感往往已经悄悄就位。',
  },
  {
    main: '重复不是在原地打转，而是在把路踩得更实',
    sub: '多回顾一遍并不是记性不好，记忆本来就是在温和重复中变牢固的。',
  },
  {
    main: '今天的你，不必比昨天厉害很多，只要还在路上',
    sub: '保持在场本身就胜过了绝大多数半途而废的冲动。',
  },
  {
    main: '谢谢一直没有放弃的自己，我们慢慢来',
    sub: '推开手头这 15 分钟的门，剩下的交给时间与专注。',
  },
];

/**
 * 构建当前时段的大厅标语池（品牌动态标语 + 时段专属短句 + 通用反内耗精选）。
 * 品牌标语由后端 `app_brand.json` 动态下发，严守红线 N-04 零硬编码软件名。
 */
export function buildHeroQuotePool(period: HeroTimePeriod, brandTagline?: string): HeroQuote[] {
  const pool: HeroQuote[] = [];
  const trimmedTagline = (brandTagline || '').trim();
  if (trimmedTagline) {
    pool.push({
      main: trimmedTagline,
      sub: '不必等状态完美，先推开眼前这 15 分钟的门。',
    });
  }
  const seen = new Set(pool.map((item) => item.main));
  for (const item of [...PERIOD_HERO_QUOTES[period], ...UNIVERSAL_HERO_QUOTES]) {
    if (!seen.has(item.main)) {
      seen.add(item.main);
      pool.push(item);
    }
  }
  return pool;
}

/** 从标语池中随机抽取下一条索引（尽量避开刚展示过的索引）。 */
export function pickRandomQuoteIndex(poolLength: number, excludeIndex?: number): number {
  if (poolLength <= 1) return 0;
  let next = Math.floor(Math.random() * poolLength);
  if (excludeIndex !== undefined && next === excludeIndex) {
    next = (next + 1 + Math.floor(Math.random() * (poolLength - 1))) % poolLength;
  }
  return next;
}

export const CALENDAR_MIN_YEAR = 1900;
export const CALENDAR_MAX_YEAR = 2099;

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/**
 * 解析当前生效小时数。
 * 优先兼容 URL 查询参数 `?_hour=2/8/15/19`（合法整数 0~23），未指定时回落到本机当前小时。
 */
export function resolveEffectiveHour(): { hour: number; isDebugOverride: boolean } {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('_hour');
    if (raw !== null && raw.trim() !== '') {
      const parsed = Number(raw.trim());
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 23) {
        return { hour: parsed, isDebugOverride: true };
      }
    }
  } catch {
    // 受限运行环境下忽略 URL 解析异常
  }
  return { hour: new Date().getHours(), isDebugOverride: false };
}

/**
 * 按本地小时映射四时段大厅视觉配置：
 * - 05:00–11:00：晨光（早安）
 * - 11:00–18:00：午后（午后好）
 * - 18:00–23:00：傍晚（傍晚好）
 * - 23:00–05:00：深夜（夜深了，注意劳逸结合）
 */
export function resolveHeroTimePeriod(hour: number): HeroPeriodConfig {
  if (hour >= 5 && hour < 11) {
    return {
      period: 'morning',
      periodLabel: '晨光时段',
      greeting: '早安',
      image: '/assets/img/hero_bg_morning_1600x520.webp',
      isDarkArtwork: false,
    };
  }
  if (hour >= 11 && hour < 18) {
    return {
      period: 'afternoon',
      periodLabel: '午后时段',
      greeting: '午后好',
      image: '/assets/img/hero_bg_afternoon_1600x520.webp',
      isDarkArtwork: false,
    };
  }
  if (hour >= 18 && hour < 23) {
    return {
      period: 'evening',
      periodLabel: '暮色时段',
      greeting: '傍晚好',
      image: '/assets/img/hero_bg_evening_1600x520.webp',
      isDarkArtwork: false,
    };
  }
  return {
    period: 'night',
    periodLabel: '深夜时段',
    greeting: '夜深了，注意劳逸结合',
    image: '/assets/img/hero_bg_night_1600x520.webp',
    isDarkArtwork: true,
  };
}

/** 获取本机当前日期的年、月、日及 `YYYY-MM-DD` 字符串（严格避免 UTC 跨日偏移）。 */
export function getLocalTodayParts(): {
  year: number;
  month: number;
  day: number;
  dateStr: string;
} {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, dateStr };
}

/** 将 `YYYY-MM-DD` 解析为本地 Date 对象；格式非法时返回 null。 */
export function parseLocalDateStr(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(year, month - 1, day);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day
  ) {
    return null;
  }
  return dt;
}

/** 将 `YYYY-MM-DD` 格式化为通俗中文日期（如 `2026年11月24日`）。 */
export function formatChineseFullDate(dateStr: string): string {
  const dt = parseLocalDateStr(dateStr);
  if (!dt) return dateStr;
  return `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日`;
}

/** 获取 `YYYY-MM-DD` 对应的中文星期标签（如 `周二`）。 */
export function getChineseWeekday(dateStr: string): string {
  const dt = parseLocalDateStr(dateStr);
  if (!dt) return '';
  return WEEKDAY_LABELS[dt.getDay()] ?? '';
}

/**
 * 从后端本地时间戳（如 `2026-11-24 20:00:00` 或 ISO 字符串）提取 `HH:mm`。
 * 提取失败时返回 `--:--`。
 */
export function formatTimeHHMM(timestamp: string | null | undefined): string {
  if (!timestamp) return '--:--';
  const match = /(\d{2}):(\d{2})/.exec(timestamp);
  if (match) {
    return `${match[1]}:${match[2]}`;
  }
  return '--:--';
}

/** 将分钟数转为通俗中文辅助换算（用于 >= 60 分钟时展示小时折算提示）。 */
export function formatHoursHint(totalMins: number): string {
  if (totalMins < 60) {
    return `${totalMins} 分钟`;
  }
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (mins === 0) {
    return `${hours} 小时`;
  }
  return `${hours} 小时 ${mins} 分钟`;
}

/** 将年月钳位到后端支持的 1900–2099 合法边界。 */
export function clampCalendarYear(year: number): number {
  return Math.max(CALENDAR_MIN_YEAR, Math.min(CALENDAR_MAX_YEAR, year));
}
