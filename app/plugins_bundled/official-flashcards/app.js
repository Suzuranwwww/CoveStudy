/*
 * 官方示例 MOD「闪卡复盘 2.0」游戏卡牌桌台引擎（SDK v1.1）
 *
 * 核心能力：
 * 1. 多卡组与 `/` 自动二级分类（实体卡组架）、新建/重命名/安全删除（支持转移卡片）/单卡组 JSON 复制导出；
 * 2. 平滑无损迁移 v1.0 扁平卡片与全部间隔重复进度，独立存储升级至 2 MB（1.8 MB 温和提醒）；
 * 3. 三段式桌游背诵台：左侧层叠卡组架 + 旁侧实体待抽牌堆 + 右侧真 3D 翻面主舞台（支持 prefers-reduced-motion）；
 * 4. 问答卡（qa）与选择/完形填空卡（choice，A/B/C/D 即时高亮判对错 + 翻面精简解析）双卡型原生支持；
 * 5. 智能防塞长文分流（<= 180 字短卡直收，> 180 字长讲义引导拆卡）+ 0 Token 外部免费 AI 制卡 + 宿主确认 API 拆卡双通道。
 */

(function () {
  'use strict';

  var MOD_CHANNEL = 'ai-study-mod';
  var SDK_VERSION = '1.1';
  var DEFAULT_DECK_ID = 'deck-default';
  var DEFAULT_DECK_NAME = '默认卡组';
  var ALL_DECKS_ID = '__all__';

  var STORAGE_MAX_BYTES = 2097152;
  var STORAGE_WARN_BYTES = 1887436;
  var STORAGE_HARD_GUARD_BYTES = 2080000;
  var CLIPBOARD_MAX_CHARS = 32000;
  var SHORT_MATERIAL_MAX_CHARS = 180;
  var INTERVAL_LADDER = [1, 3, 7, 14, 30];
  var OPTION_LETTERS = ['A', 'B', 'C', 'D'];

  /* --------------------------------------------------------------------------
   * 一、postMessage SDK v1.1 轻量客户端桥接
   * -------------------------------------------------------------------------- */
  var pendingRequests = new Map();
  var reqCounter = 0;
  var hostConnected = false;

  function applyThemePayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    var root = document.documentElement;
    if (typeof payload.theme === 'string' && payload.theme) {
      root.setAttribute('data-theme', payload.theme);
    }
    if (typeof payload.density === 'string' && payload.density) {
      root.setAttribute('data-density', payload.density);
    }
    if (typeof payload.fontScale === 'string' && payload.fontScale) {
      root.setAttribute('data-font-scale', payload.fontScale);
    }
    if (payload.colorScheme === 'dark' || payload.colorScheme === 'light') {
      root.style.colorScheme = payload.colorScheme;
    }
    if (payload.vars && typeof payload.vars === 'object') {
      var keys = Object.keys(payload.vars);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var val = payload.vars[key];
        if (typeof key === 'string' && key.indexOf('--') === 0 && typeof val === 'string') {
          root.style.setProperty(key, val);
        }
      }
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== MOD_CHANNEL) return;

    if (msg.type === 'theme-change') {
      hostConnected = true;
      applyThemePayload(msg);
      return;
    }

    if (typeof msg.requestId === 'string' && pendingRequests.has(msg.requestId)) {
      var entry = pendingRequests.get(msg.requestId);
      pendingRequests.delete(msg.requestId);
      window.clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error || '宿主请求未能完成'));
      }
    }
  });

  function callHost(action, payload, timeoutMs) {
    if (window.parent === window) {
      return Promise.reject(new Error('当前未运行在宿主环境中'));
    }
    return new Promise(function (resolve, reject) {
      reqCounter += 1;
      var requestId = 'fc2-' + Date.now() + '-' + reqCounter;
      var timer = window.setTimeout(function () {
        pendingRequests.delete(requestId);
        reject(new Error('宿主响应超时，请稍后重试'));
      }, timeoutMs || 18000);

      pendingRequests.set(requestId, {
        resolve: resolve,
        reject: reject,
        timer: timer,
      });

      window.parent.postMessage(
        {
          channel: MOD_CHANNEL,
          version: SDK_VERSION,
          requestId: requestId,
          action: action,
          payload: payload || {},
        },
        '*'
      );
    });
  }

  function showHostToast(message, variant) {
    var safeMsg = String(message || '').trim().slice(0, 120);
    if (!safeMsg) return;
    if (!hostConnected) {
      showNoticeBanner(safeMsg);
      return;
    }
    callHost('toast.show', {
      message: safeMsg,
      variant: variant || 'info',
    }).catch(function () {
      showNoticeBanner(safeMsg);
    });
  }

  function writeClipboardViaHost(text) {
    var clean = String(text || '');
    if (!clean.trim()) {
      return Promise.reject(new Error('待复制内容不能为空'));
    }
    if (clean.length > CLIPBOARD_MAX_CHARS) {
      return Promise.reject(
        new Error('复制内容超出 ' + CLIPBOARD_MAX_CHARS + ' 字上限，请精简或拆分后再试')
      );
    }
    if (hostConnected) {
      return callHost('clipboard.write', { text: clean });
    }
    // 独立预览模式兜底本地复制
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(clean).then(function () {
        return { copied: true };
      });
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = clean;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e) {
        ok = false;
      }
      document.body.removeChild(ta);
      if (ok) resolve({ copied: true });
      else reject(new Error('当前环境无法写入系统剪贴板，请在宿主应用中打开使用'));
    });
  }

  /* --------------------------------------------------------------------------
   * 二、工具与间隔重复排期算法（严格使用本机时区 YYYY-MM-DD）
   * -------------------------------------------------------------------------- */
  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatLocalDate(dateObj) {
    return (
      dateObj.getFullYear() +
      '-' +
      pad2(dateObj.getMonth() + 1) +
      '-' +
      pad2(dateObj.getDate())
    );
  }

  function todayDateStr() {
    return formatLocalDate(new Date());
  }

  function addDaysLocal(baseDateStr, offsetDays) {
    var parts = String(baseDateStr || todayDateStr()).split('-');
    var y = Number(parts[0]) || new Date().getFullYear();
    var m = (Number(parts[1]) || 1) - 1;
    var d = Number(parts[2]) || 1;
    var dt = new Date(y, m, d);
    dt.setDate(dt.getDate() + offsetDays);
    return formatLocalDate(dt);
  }

  function daysBetweenLocal(fromDateStr, toDateStr) {
    var p1 = String(fromDateStr).split('-');
    var p2 = String(toDateStr).split('-');
    var d1 = new Date(Number(p1[0]), Number(p1[1]) - 1, Number(p1[2]));
    var d2 = new Date(Number(p2[0]), Number(p2[1]) - 1, Number(p2[2]));
    return Math.round((d2.getTime() - d1.getTime()) / 86400000);
  }

  function isCardDue(card) {
    if (!card.nextReviewDate) return true;
    return card.nextReviewDate <= todayDateStr();
  }

  function isCardMastered(card) {
    return Number(card.intervalDays || 0) >= 3 && Number(card.reps || 0) >= 2;
  }

  function computeNextMasteredDays(card) {
    var curInterval = Number(card.intervalDays || 0);
    var curReps = Number(card.reps || 0);
    if (curReps <= 0 || curInterval < 1) {
      return INTERVAL_LADDER[0];
    }
    for (var i = 0; i < INTERVAL_LADDER.length; i++) {
      if (INTERVAL_LADDER[i] > curInterval) {
        return INTERVAL_LADDER[i];
      }
    }
    return INTERVAL_LADDER[INTERVAL_LADDER.length - 1];
  }

  function formatReviewScheduleLabel(card) {
    var today = todayDateStr();
    if (!card.nextReviewDate || card.nextReviewDate <= today) {
      return '今日待复习';
    }
    var diff = daysBetweenLocal(today, card.nextReviewDate);
    if (diff === 1) return '明天复习';
    return diff + ' 天后复习（' + card.nextReviewDate + '）';
  }

  function estimateUtf8Bytes(obj) {
    var json = JSON.stringify(obj);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return unescape(encodeURIComponent(json)).length;
  }

  function formatStorageLabel(bytes) {
    if (bytes >= 1048576) {
      return (bytes / 1048576).toFixed(2) + ' MB / 2 MB';
    }
    return (bytes / 1024).toFixed(1) + ' KB / 2 MB';
  }

  function truncateText(text, maxLen) {
    var clean = String(text || '').trim().replace(/\s+/g, ' ');
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, maxLen) + '…';
  }

  function canonicalDeckName(raw) {
    var clean = String(raw || '').trim().replace(/／/g, '/');
    if (!clean) return '';
    var parts = clean
      .split('/')
      .map(function (seg) {
        return seg.trim();
      })
      .filter(Boolean);
    return parts.join(' / ').slice(0, 60);
  }

  function parseDeckHierarchy(deckName) {
    var parts = String(deckName || '')
      .split('/')
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
    if (parts.length >= 2) {
      return {
        group: parts[0],
        leaf: parts.slice(1).join(' / '),
      };
    }
    return {
      group: '',
      leaf: parts[0] || DEFAULT_DECK_NAME,
    };
  }

  function createId(prefix) {
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  function createSvgIcon(paths, extraClass) {
    var baseSvg = document.querySelector('svg');
    var ns = baseSvg ? baseSvg.namespaceURI : null;
    if (!ns) return document.createTextNode('');
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', extraClass ? 'icon ' + extraClass : 'icon');
    for (var i = 0; i < paths.length; i++) {
      var spec = paths[i];
      var node = document.createElementNS(ns, spec.tag || 'path');
      var keys = Object.keys(spec);
      for (var k = 0; k < keys.length; k++) {
        var attr = keys[k];
        if (attr !== 'tag') {
          node.setAttribute(attr, String(spec[attr]));
        }
      }
      svg.appendChild(node);
    }
    return svg;
  }

  var ICON_PATHS = {
    chevron: [{ d: 'M6 9l6 6 6-6' }],
    edit: [
      { d: 'M12 20h9' },
      { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z' },
    ],
    copy: [
      { tag: 'rect', x: 9, y: 9, width: 13, height: 13, rx: 2 },
      { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' },
    ],
    trash: [
      { d: 'M3 6h18' },
      { d: 'M8 6V4h8v2' },
      { d: 'M19 6l-1 14H6L5 6' },
      { d: 'M10 11v6' },
      { d: 'M14 11v6' },
    ],
  };

  /* --------------------------------------------------------------------------
   * 三、核心状态管理、数据标准化与 v1.0 -> v2.0 平滑无损迁移
   * -------------------------------------------------------------------------- */
  var state = {
    view: 'study',
    studioSubtab: 'forge',
    // 桌台背诵态
    selectedDeckId: ALL_DECKS_ID,
    studyScope: 'due',
    collapsedGroups: {},
    queueIds: [],
    queueCursor: 0,
    cardDrawn: false,
    flipped: false,
    selectedChoiceIndex: null,
    hintVisible: false,
    collecting: false,
    // 卡片库筛选
    libDeckFilter: ALL_DECKS_ID,
    libTypeFilter: 'all',
    libSourceFilter: 'all',
    libSearchQuery: '',
    confirmDeleteCardId: null,
    // 数据真源
    decks: [],
    cards: [],
    goals: [],
    dailyStats: {
      date: todayDateStr(),
      reviewedCount: 0,
    },
    lastSyncAt: '',
    storageBytes: 0,
    storageWarnedOnce: false,
    // 制卡工坊态
    forgeGenerating: false,
    draftCards: [],
    draftOrigin: 'import',
    syncFetching: false,
    syncShortItems: [],
    syncLongItems: [],
    syncSelectedShortKeys: {},
    ignoredSyncKeys: {},
    manualCardType: 'qa',
    // 弹窗态
    editingCardId: null,
    modalCardType: 'qa',
    editingDeckId: null,
    deletingDeckId: null,
  };

  function ensureDailyStatsFresh() {
    var today = todayDateStr();
    if (!state.dailyStats || state.dailyStats.date !== today) {
      state.dailyStats = { date: today, reviewedCount: 0 };
    }
  }

  function createDefaultDeck() {
    return {
      id: DEFAULT_DECK_ID,
      name: DEFAULT_DECK_NAME,
      goalId: null,
      goalTitle: '',
      createdAt: new Date().toISOString(),
    };
  }

  function normalizeDeck(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var name = canonicalDeckName(raw.name);
    if (!name) return null;
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : createId('deck'),
      name: name,
      goalId: typeof raw.goalId === 'number' && Number.isInteger(raw.goalId) ? raw.goalId : null,
      goalTitle: typeof raw.goalTitle === 'string' ? raw.goalTitle.trim() : '',
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    };
  }

  function normalizeChoicePayload(rawType, rawOptions, rawAnswerIndex) {
    var declared = String(rawType || '').trim().toLowerCase();
    var options = [];
    if (Array.isArray(rawOptions)) {
      for (var i = 0; i < rawOptions.length; i++) {
        var opt = String(rawOptions[i] || '').trim().slice(0, 120);
        if (opt) options.push(opt);
        if (options.length >= 4) break;
      }
    }
    var answerIndex = null;
    if (declared === 'choice' || options.length >= 2) {
      var parsed = -1;
      if (typeof rawAnswerIndex === 'number' && Number.isInteger(rawAnswerIndex)) {
        parsed = rawAnswerIndex;
      } else if (typeof rawAnswerIndex === 'string') {
        var trimmed = rawAnswerIndex.trim().toUpperCase();
        var letterPos = OPTION_LETTERS.indexOf(trimmed);
        if (letterPos >= 0) {
          parsed = letterPos;
        } else if (/^\d+$/.test(trimmed)) {
          parsed = Number(trimmed);
        }
      }
      if (options.length >= 2 && parsed >= 0 && parsed < options.length) {
        answerIndex = parsed;
      }
    }
    if (answerIndex !== null) {
      return {
        type: 'choice',
        options: options,
        answerIndex: answerIndex,
      };
    }
    return {
      type: 'qa',
      options: [],
      answerIndex: null,
    };
  }

  function normalizeStoredCard(raw, fallbackDeckId, validDeckMap) {
    if (!raw || typeof raw !== 'object') return null;
    var front = String(raw.front || '').trim();
    var back = String(raw.back || '').trim();
    if (!front || !back) return null;

    var source =
      raw.source === 'reflection' ||
      raw.source === 'note' ||
      raw.source === 'ai' ||
      raw.source === 'import' ||
      raw.source === 'custom'
        ? raw.source
        : 'custom';

    var tags = Array.isArray(raw.tags)
      ? raw.tags
          .map(function (t) {
            return String(t || '').trim().slice(0, 24);
          })
          .filter(Boolean)
          .slice(0, 6)
      : [];

    var rawDeckId = typeof raw.deckId === 'string' && raw.deckId.trim() ? raw.deckId.trim() : '';
    var deckId = validDeckMap && validDeckMap[rawDeckId] ? rawDeckId : fallbackDeckId;

    var choiceInfo = normalizeChoicePayload(
      raw.type,
      raw.options,
      raw.answerIndex !== undefined ? raw.answerIndex : raw.answer_index
    );

    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : createId('card'),
      deckId: deckId,
      type: choiceInfo.type,
      front: front.slice(0, 600),
      back: back.slice(0, 1600),
      options: choiceInfo.options,
      answerIndex: choiceInfo.answerIndex,
      hint: typeof raw.hint === 'string' ? raw.hint.trim().slice(0, 120) : '',
      sourceKey: typeof raw.sourceKey === 'string' ? raw.sourceKey : '',
      source: source,
      goalId: typeof raw.goalId === 'number' ? raw.goalId : null,
      goalTitle: typeof raw.goalTitle === 'string' ? raw.goalTitle : '',
      tags: tags,
      intervalDays: Number.isFinite(Number(raw.intervalDays))
        ? Math.max(0, Number(raw.intervalDays))
        : 0,
      reps: Number.isFinite(Number(raw.reps)) ? Math.max(0, Number(raw.reps)) : 0,
      lapses: Number.isFinite(Number(raw.lapses)) ? Math.max(0, Number(raw.lapses)) : 0,
      nextReviewDate:
        typeof raw.nextReviewDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.nextReviewDate)
          ? raw.nextReviewDate
          : todayDateStr(),
      lastReviewedAt: typeof raw.lastReviewedAt === 'string' ? raw.lastReviewedAt : '',
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      userEdited: Boolean(raw.userEdited),
    };
  }

  function hydrateAndMigrateStorage(stored) {
    var obj = stored && typeof stored === 'object' ? stored : {};
    var migratedFromV1 = false;

    var decks = [];
    if (Array.isArray(obj.decks) && obj.decks.length > 0) {
      for (var d = 0; d < obj.decks.length; d++) {
        var normDeck = normalizeDeck(obj.decks[d]);
        if (normDeck) decks.push(normDeck);
      }
    }

    if (decks.length === 0) {
      decks.push(createDefaultDeck());
      if (Array.isArray(obj.cards) && obj.cards.length > 0) {
        migratedFromV1 = true;
      }
    }

    var deckMap = {};
    for (var m = 0; m < decks.length; m++) {
      deckMap[decks[m].id] = decks[m];
    }
    var fallbackDeckId = decks[0].id;

    var cards = [];
    if (Array.isArray(obj.cards)) {
      for (var c = 0; c < obj.cards.length; c++) {
        var normCard = normalizeStoredCard(obj.cards[c], fallbackDeckId, deckMap);
        if (normCard) cards.push(normCard);
      }
    }

    state.decks = decks;
    state.cards = cards;

    if (obj.dailyStats && typeof obj.dailyStats === 'object') {
      state.dailyStats = {
        date: String(obj.dailyStats.date || todayDateStr()),
        reviewedCount: Math.max(0, Number(obj.dailyStats.reviewedCount || 0)),
      };
    }
    if (typeof obj.lastSyncAt === 'string') {
      state.lastSyncAt = obj.lastSyncAt;
    }

    if (obj.uiPrefs && typeof obj.uiPrefs === 'object') {
      var savedDeckId = obj.uiPrefs.selectedDeckId;
      if (savedDeckId === ALL_DECKS_ID || deckMap[savedDeckId]) {
        state.selectedDeckId = savedDeckId;
      }
      if (Array.isArray(obj.uiPrefs.collapsedGroups)) {
        state.collapsedGroups = {};
        for (var g = 0; g < obj.uiPrefs.collapsedGroups.length; g++) {
          var gn = String(obj.uiPrefs.collapsedGroups[g] || '');
          if (gn) state.collapsedGroups[gn] = true;
        }
      }
      if (Array.isArray(obj.uiPrefs.ignoredSyncKeys)) {
        state.ignoredSyncKeys = {};
        for (var ig = 0; ig < obj.uiPrefs.ignoredSyncKeys.length; ig++) {
          var ik = String(obj.uiPrefs.ignoredSyncKeys[ig] || '').trim();
          if (ik) state.ignoredSyncKeys[ik] = true;
        }
      }
    }

    ensureDailyStatsFresh();
    state.storageBytes = estimateUtf8Bytes(buildPersistPayload());
    return migratedFromV1;
  }

  function buildPersistPayload() {
    ensureDailyStatsFresh();
    var collapsedList = Object.keys(state.collapsedGroups).filter(function (k) {
      return Boolean(state.collapsedGroups[k]);
    });
    var ignoredList = Object.keys(state.ignoredSyncKeys).filter(function (k) {
      return Boolean(state.ignoredSyncKeys[k]);
    });
    return {
      schemaVersion: 2,
      decks: state.decks,
      cards: state.cards,
      dailyStats: state.dailyStats,
      uiPrefs: {
        selectedDeckId: state.selectedDeckId,
        collapsedGroups: collapsedList,
        ignoredSyncKeys: ignoredList,
      },
      lastSyncAt: state.lastSyncAt,
    };
  }

  function persistState() {
    var payload = buildPersistPayload();
    var bytes = estimateUtf8Bytes(payload);
    state.storageBytes = bytes;
    renderTelemetry();

    if (bytes > STORAGE_HARD_GUARD_BYTES) {
      showHostToast(
        '闪卡本地存储已接近 2 MB 上限，请清理旧卡组或精简内容后再保存',
        'warning'
      );
      return Promise.resolve(false);
    }

    if (bytes >= STORAGE_WARN_BYTES && !state.storageWarnedOnce) {
      state.storageWarnedOnce = true;
      showHostToast(
        '提示：闪卡独立存储已使用 ' +
          (bytes / 1048576).toFixed(2) +
          ' / 2 MB，建议定期清理不再需要的旧卡组',
        'warning'
      );
    }

    if (!hostConnected) {
      return Promise.resolve(true);
    }

    return callHost('storage.set', { data: payload })
      .then(function (res) {
        if (res && typeof res.size_bytes === 'number') {
          state.storageBytes = res.size_bytes;
          renderTelemetry();
        }
        return true;
      })
      .catch(function (err) {
        showHostToast(err.message || '保存闪卡进度失败，请稍后重试', 'error');
        return false;
      });
  }

  /* --------------------------------------------------------------------------
   * 四、卡组查询、队列构建与抽牌/翻面/评分逻辑
   * -------------------------------------------------------------------------- */
  function findDeckById(deckId) {
    for (var i = 0; i < state.decks.length; i++) {
      if (state.decks[i].id === deckId) return state.decks[i];
    }
    return null;
  }

  function getDeckName(deckId) {
    var d = findDeckById(deckId);
    return d ? d.name : DEFAULT_DECK_NAME;
  }

  function findCardById(cardId) {
    for (var i = 0; i < state.cards.length; i++) {
      if (state.cards[i].id === cardId) return state.cards[i];
    }
    return null;
  }

  function getDeckStats(deckId) {
    var total = 0;
    var due = 0;
    var mastered = 0;
    for (var i = 0; i < state.cards.length; i++) {
      var card = state.cards[i];
      if (deckId !== ALL_DECKS_ID && card.deckId !== deckId) continue;
      total += 1;
      if (isCardDue(card)) due += 1;
      if (isCardMastered(card)) mastered += 1;
    }
    return {
      total: total,
      due: due,
      mastered: mastered,
      masteryPct: total > 0 ? Math.round((mastered / total) * 100) : 0,
    };
  }

  function getDefaultTargetDeckId() {
    if (state.selectedDeckId !== ALL_DECKS_ID && findDeckById(state.selectedDeckId)) {
      return state.selectedDeckId;
    }
    return state.decks.length > 0 ? state.decks[0].id : DEFAULT_DECK_ID;
  }

  function rebuildStudyQueue(preserveCardId, keepDrawnState) {
    var list = state.cards.filter(function (card) {
      if (state.selectedDeckId !== ALL_DECKS_ID && card.deckId !== state.selectedDeckId) {
        return false;
      }
      if (state.studyScope === 'due' && !isCardDue(card)) {
        return false;
      }
      return true;
    });

    list.sort(function (a, b) {
      var dueA = isCardDue(a) ? 0 : 1;
      var dueB = isCardDue(b) ? 0 : 1;
      if (dueA !== dueB) return dueA - dueB;
      if (a.nextReviewDate !== b.nextReviewDate) {
        return a.nextReviewDate < b.nextReviewDate ? -1 : 1;
      }
      return (a.reps || 0) - (b.reps || 0);
    });

    state.queueIds = list.map(function (c) {
      return c.id;
    });

    if (preserveCardId) {
      var idx = state.queueIds.indexOf(preserveCardId);
      state.queueCursor = idx >= 0 ? idx : 0;
    } else {
      state.queueCursor = 0;
    }

    if (!keepDrawnState) {
      state.cardDrawn = false;
    } else if (state.queueIds.length === 0) {
      state.cardDrawn = false;
    }
    state.flipped = false;
    state.selectedChoiceIndex = null;
    state.hintVisible = false;
  }

  function getCurrentStudyCard() {
    while (state.queueIds.length > 0) {
      if (state.queueCursor >= state.queueIds.length) {
        state.queueCursor = 0;
      }
      var id = state.queueIds[state.queueCursor];
      var found = findCardById(id);
      if (found) return found;
      state.queueIds.splice(state.queueCursor, 1);
    }
    return null;
  }

  function triggerDealAnimation() {
    if (!els.cardScene) return;
    els.cardScene.classList.remove('is-collecting');
    els.cardScene.classList.remove('is-dealing');
    void els.cardScene.offsetWidth;
    els.cardScene.classList.add('is-dealing');
  }

  function drawCardFromPile() {
    var card = getCurrentStudyCard();
    if (!card) return;

    els.drawPileBtn.classList.add('is-drawing');
    window.setTimeout(function () {
      els.drawPileBtn.classList.remove('is-drawing');
    }, 180);

    state.cardDrawn = true;
    state.flipped = false;
    state.selectedChoiceIndex = null;
    state.hintVisible = false;
    renderStudyTabletop();
    triggerDealAnimation();
  }

  function shuffleStudyQueue() {
    if (state.queueIds.length <= 1) return;
    for (var i = state.queueIds.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = state.queueIds[i];
      state.queueIds[i] = state.queueIds[j];
      state.queueIds[j] = tmp;
    }
    state.queueCursor = 0;
    state.flipped = false;
    state.selectedChoiceIndex = null;
    state.hintVisible = false;
    renderStudyTabletop();
    if (state.cardDrawn) {
      triggerDealAnimation();
    }
    showHostToast('已重新洗牌', 'info');
  }

  function stepQueue(delta) {
    if (state.queueIds.length <= 1) return;
    state.queueCursor =
      (state.queueCursor + delta + state.queueIds.length) % state.queueIds.length;
    state.cardDrawn = true;
    state.flipped = false;
    state.selectedChoiceIndex = null;
    state.hintVisible = false;
    renderStudyTabletop();
    triggerDealAnimation();
  }

  function flipActiveCard(forceState) {
    var card = getCurrentStudyCard();
    if (!card || !state.cardDrawn) return;
    var next = typeof forceState === 'boolean' ? forceState : !state.flipped;
    if (state.flipped === next) return;
    state.flipped = next;
    renderStageCard();
  }

  function selectChoiceOption(index) {
    var card = getCurrentStudyCard();
    if (!card || !state.cardDrawn || state.flipped) return;
    if (card.type !== 'choice' || state.selectedChoiceIndex !== null) return;
    if (index < 0 || index >= card.options.length) return;
    state.selectedChoiceIndex = index;
    renderStageCard();
  }

  function rateCurrentCard(rating) {
    var card = getCurrentStudyCard();
    if (!card || !state.cardDrawn || !state.flipped || state.collecting) return;

    state.collecting = true;
    els.cardScene.classList.remove('is-dealing');
    els.cardScene.classList.add('is-collecting');

    window.setTimeout(function () {
      state.collecting = false;
      els.cardScene.classList.remove('is-collecting');

      ensureDailyStatsFresh();
      var today = todayDateStr();
      var nowIso = new Date().toISOString();

      if (rating === 'again') {
        card.reps = 0;
        card.intervalDays = 0;
        card.lapses = (card.lapses || 0) + 1;
        card.nextReviewDate = today;
        card.lastReviewedAt = nowIso;
        state.dailyStats.reviewedCount += 1;

        // 放回当前牌堆 2 张之后重抽
        state.queueIds.splice(state.queueCursor, 1);
        if (state.queueCursor >= state.queueIds.length) {
          state.queueCursor = 0;
        }
        var reinsertAt = Math.min(state.queueIds.length, state.queueCursor + 2);
        state.queueIds.splice(reinsertAt, 0, card.id);
        showHostToast('已放回牌堆 2 张后重抽巩固', 'info');
      } else if (rating === 'hard') {
        card.reps = Math.max(1, card.reps || 0);
        card.intervalDays = 1;
        card.nextReviewDate = addDaysLocal(today, 1);
        card.lastReviewedAt = nowIso;
        state.dailyStats.reviewedCount += 1;

        if (state.studyScope === 'due') {
          state.queueIds.splice(state.queueCursor, 1);
        } else {
          state.queueCursor += 1;
        }
      } else if (rating === 'good') {
        var nextDays = computeNextMasteredDays(card);
        card.reps = (card.reps || 0) + 1;
        card.intervalDays = nextDays;
        card.nextReviewDate = addDaysLocal(today, nextDays);
        card.lastReviewedAt = nowIso;
        state.dailyStats.reviewedCount += 1;

        if (state.studyScope === 'due') {
          state.queueIds.splice(state.queueCursor, 1);
        } else {
          state.queueCursor += 1;
        }
      }

      state.flipped = false;
      state.selectedChoiceIndex = null;
      state.hintVisible = false;

      if (state.queueIds.length === 0) {
        state.cardDrawn = false;
        renderAll();
        void persistState();
        if (state.studyScope === 'due') {
          showHostToast('本组今日待复习闪卡已全部清空！', 'success');
        }
        return;
      }

      if (state.queueCursor >= state.queueIds.length) {
        state.queueCursor = 0;
      }
      state.cardDrawn = true;
      renderAll();
      triggerDealAnimation();
      void persistState();
    }, 165);
  }

  /* --------------------------------------------------------------------------
   * 五、制卡工坊：0 Token 提示词构建、容错解析器、API 拆卡与智能分流同步
   * -------------------------------------------------------------------------- */
  function buildZeroTokenPrompt(sourceText, deckName, style, maxCards) {
    var styleDesc =
      style === 'choice'
        ? '全部生成 4 选 1 选择题 / 完形填空卡（每张卡必须有 4 个简短选项与 0~3 的 answer_index）'
        : style === 'qa'
          ? '全部生成极简问答卡（options 为 []，answer_index 为 null）'
          : '合理混搭「简短问答卡（qa）」与「4 选 1 选择 / 完形填空卡（choice）」';

    var headerLines = [
      '请你担任专业且极简高效的原子闪卡制卡师，帮我将下方学习素材拆解为高质量复习闪卡。',
      '',
      '【必须严格遵守的最小信息原则】',
      '1. 每张卡只考 1 个最小独立知识点（1 个公式 / 1 个常识 / 1 个解题套路 / 1 个单词或语法点），彻底剔除课程寒暄与废话；',
      '2. 绝对禁止把整段总结塞进一张卡：front（正面题干）≤ 60 字；back（背面结论/公式/秒杀解析）≤ 120 字；hint（助记线索）≤ 30 字；tag（知识标签）≤ 24 字；',
      '3. 目标卡组：「' + (deckName || DEFAULT_DECK_NAME) + '」；',
      '4. 题型要求：' + styleDesc + '；',
      '5. 数量要求：提炼 ' + maxCards + ' 张以内的高价值闪卡（宁少勿滥，按知识点去重）。',
      '',
      '【请只输出标准 JSON（可直接放入代码块），格式如下】',
      '```json',
      '{',
      '  "cards": [',
      '    {',
      '      "type": "qa",',
      '      "front": "已知现期量 A 和增长率 r，基期量计算公式？",',
      '      "back": "基期量 = A / (1 + r)；当 |r| <= 5% 时可用化除为乘近似：A * (1 - r)。",',
      '      "options": [],',
      '      "answer_index": null,',
      '      "hint": "现期除以 1+r",',
      '      "tag": "资料分析"',
      '    },',
      '    {',
      '      "type": "choice",',
      '      "front": "下列哪项不属于民法典规定的基本原则？",',
      '      "back": "罪刑法定是刑法基本原则；民法典基本原则含平等、自愿、公平、诚信、绿色等。",',
      '      "options": ["诚信原则", "绿色原则", "罪刑法定原则", "自愿原则"],',
      '      "answer_index": 2,',
      '      "hint": "区分刑法与民法",',
      '      "tag": "常识判断"',
      '    }',
      '  ]',
      '}',
      '```',
      '',
      '【待拆解原始学习素材】',
    ];

    var prefix = headerLines.join('\n') + '\n';
    var maxSourceLen = Math.max(200, CLIPBOARD_MAX_CHARS - prefix.length - 40);
    var clippedSource = sourceText.length > maxSourceLen
      ? sourceText.slice(0, maxSourceLen)
      : sourceText;
    return prefix + clippedSource;
  }

  function sanitizeDraftItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var front = String(raw.front || raw.question || raw.q || raw.Q || '').trim();
    var back = String(raw.back || raw.answer || raw.a || raw.A || raw.explanation || '').trim();
    if (!front || !back) return null;

    var choiceInfo = normalizeChoicePayload(
      raw.type,
      raw.options || raw.choices,
      raw.answer_index !== undefined
        ? raw.answer_index
        : raw.answerIndex !== undefined
          ? raw.answerIndex
          : raw.correctIndex
    );

    var hint = String(raw.hint || raw.tip || '').trim().slice(0, 120);
    var tag = '';
    if (typeof raw.tag === 'string' && raw.tag.trim()) {
      tag = raw.tag.trim().slice(0, 24);
    } else if (Array.isArray(raw.tags) && raw.tags.length > 0) {
      tag = String(raw.tags[0] || '').trim().slice(0, 24);
    }

    return {
      draftId: createId('draft'),
      checked: true,
      type: choiceInfo.type,
      front: front.slice(0, 400),
      back: back.slice(0, 1200),
      options: choiceInfo.options,
      answerIndex: choiceInfo.answerIndex,
      hint: hint,
      tag: tag,
    };
  }

  function tryExtractCardsFromParsedJson(parsed) {
    var rawList = null;
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.cards)) {
        rawList = parsed.cards;
      } else if (Array.isArray(parsed.flashcards)) {
        rawList = parsed.flashcards;
      } else if (Array.isArray(parsed.items)) {
        rawList = parsed.items;
      } else if (parsed.front && parsed.back) {
        rawList = [parsed];
      }
    }
    if (!rawList) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < rawList.length; i++) {
      var item = sanitizeDraftItem(rawList[i]);
      if (!item || seen[item.front]) continue;
      seen[item.front] = true;
      out.push(item);
    }
    return out;
  }

  function extractBalancedJsonCandidates(text) {
    var candidates = [];
    var openers = ['{', '['];
    for (var start = 0; start < text.length; start++) {
      var ch = text.charAt(start);
      if (openers.indexOf(ch) === -1) continue;
      var closeCh = ch === '{' ? '}' : ']';
      var depth = 0;
      var inString = false;
      var escaped = false;
      for (var end = start; end < text.length; end++) {
        var c = text.charAt(end);
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (c === '\\') {
            escaped = true;
          } else if (c === '"') {
            inString = false;
          }
          continue;
        }
        if (c === '"') {
          inString = true;
        } else if (c === ch) {
          depth += 1;
        } else if (c === closeCh) {
          depth -= 1;
          if (depth === 0) {
            var slice = text.slice(start, end + 1);
            if (slice.length >= 16) {
              candidates.push(slice);
            }
            start = end;
            break;
          }
        }
      }
    }
    return candidates;
  }

  function parseQaLines(text) {
    var lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    var out = [];
    var seen = {};
    var current = null;
    var activeField = '';

    function flush() {
      if (current && current.front.trim() && current.back.trim()) {
        var frontClean = current.front.trim().slice(0, 400);
        if (!seen[frontClean]) {
          seen[frontClean] = true;
          out.push({
            draftId: createId('draft'),
            checked: true,
            type: 'qa',
            front: frontClean,
            back: current.back.trim().slice(0, 1200),
            options: [],
            answerIndex: null,
            hint: current.hint.trim().slice(0, 120),
            tag: current.tag.trim().slice(0, 24),
          });
        }
      }
      current = null;
      activeField = '';
    }

    var qRe = /^(?:[-*•]\s*)?(?:\d+[\.\)、]\s*)?(?:Q|q|问|问题|正面)\s*[:：]\s*(.+)$/;
    var aRe = /^(?:[-*•]\s*)?(?:A|a|答|答案|背面|解析)\s*[:：]\s*(.+)$/;
    var hRe = /^(?:[-*•]\s*)?(?:H|h|提示|助记)\s*[:：]\s*(.+)$/;
    var tRe = /^(?:[-*•]\s*)?(?:T|t|标签|分类)\s*[:：]\s*(.+)$/;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var qm = qRe.exec(line);
      if (qm) {
        flush();
        current = { front: qm[1], back: '', hint: '', tag: '' };
        activeField = 'front';
        continue;
      }
      var am = aRe.exec(line);
      if (am && current) {
        current.back = am[1];
        activeField = 'back';
        continue;
      }
      var hm = hRe.exec(line);
      if (hm && current) {
        current.hint = hm[1];
        activeField = 'hint';
        continue;
      }
      var tm = tRe.exec(line);
      if (tm && current) {
        current.tag = tm[1];
        activeField = 'tag';
        continue;
      }
      if (current && activeField === 'back') {
        current.back += '\n' + line;
      } else if (current && activeField === 'front') {
        current.front += '\n' + line;
      }
    }
    flush();
    return out;
  }

  function parseExternalCardsInput(rawText) {
    var trimmed = String(rawText || '').trim();
    if (!trimmed) {
      return { cards: [], error: '请先粘贴外部 AI 返回的内容或上传卡包文件' };
    }

    // 1. 尝试直接解析整段 JSON
    try {
      var direct = JSON.parse(trimmed);
      var directCards = tryExtractCardsFromParsedJson(direct);
      if (directCards.length > 0) {
        return { cards: directCards, mode: 'JSON' };
      }
    } catch (e) {
      // 继续走容错解析
    }

    // 2. 尝试提取 Markdown 代码块中的 JSON
    var fenceRe = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
    var match;
    while ((match = fenceRe.exec(trimmed)) !== null) {
      var block = (match[1] || '').trim();
      if (!block) continue;
      try {
        var parsedBlock = JSON.parse(block);
        var blockCards = tryExtractCardsFromParsedJson(parsedBlock);
        if (blockCards.length > 0) {
          return { cards: blockCards, mode: '代码块 JSON' };
        }
      } catch (e) {
        // 忽略单个损坏代码块
      }
    }

    // 3. 尝试从夹杂闲聊的文本中扫描平衡括号 JSON
    var candidates = extractBalancedJsonCandidates(trimmed);
    for (var i = 0; i < candidates.length; i++) {
      try {
        var parsedCand = JSON.parse(candidates[i]);
        var candCards = tryExtractCardsFromParsedJson(parsedCand);
        if (candCards.length > 0) {
          return { cards: candCards, mode: '文本内嵌 JSON' };
        }
      } catch (e) {
        // 继续尝试下一段
      }
    }

    // 4. 回落极简 Q: / A: 文本行解析
    var qaCards = parseQaLines(trimmed);
    if (qaCards.length > 0) {
      return { cards: qaCards, mode: 'Q/A 极简文本' };
    }

    return {
      cards: [],
      error:
        '未能识别到有效闪卡。请确认粘贴内容包含 {"cards":[...]} JSON、带 front/back 的数组，或 Q: / A: 问答文本。',
    };
  }

  function setForgeFeedback(el, text, kind) {
    if (!text) {
      el.classList.add('is-hidden');
      el.textContent = '';
      el.classList.remove('is-success', 'is-error');
      return;
    }
    el.textContent = text;
    el.classList.remove('is-hidden', 'is-success', 'is-error');
    if (kind === 'success') el.classList.add('is-success');
    if (kind === 'error') el.classList.add('is-error');
  }

  function copyZeroTokenPromptFromForge() {
    var sourceText = els.forgeSourceText.value.trim();
    if (sourceText.length < 10) {
      setForgeFeedback(els.forgeApiStatus, '请先粘贴至少 10 个字的讲义或笔记原文。', 'error');
      els.forgeSourceText.focus();
      return;
    }
    var deckName = getDeckName(els.forgeDeckSelect.value);
    var style = els.forgeStyleSelect.value || 'mixed';
    var maxCards = Math.min(30, Math.max(3, Number(els.forgeMaxCards.value) || 12));
    var prompt = buildZeroTokenPrompt(sourceText, deckName, style, maxCards);

    writeClipboardViaHost(prompt)
      .then(function () {
        setForgeFeedback(
          els.forgeApiStatus,
          '已复制 0 Token 制卡提示词（含 ' +
            sourceText.length +
            ' 字素材）。请粘贴给外部免费 AI，再把回复贴到右侧导入预览。',
          'success'
        );
        showHostToast('已复制 0 Token 制卡提示词到剪贴板', 'success');
        els.forgeImportText.focus();
      })
      .catch(function (err) {
        setForgeFeedback(els.forgeApiStatus, err.message || '复制提示词失败', 'error');
        showHostToast(err.message || '复制提示词失败', 'error');
      });
  }

  function runApiGenerateFlashcards() {
    if (state.forgeGenerating) return;
    if (!hostConnected) {
      setForgeFeedback(
        els.forgeApiStatus,
        '当前处于独立预览模式，请在宿主应用中打开后再使用内置 API 一键拆卡。',
        'error'
      );
      return;
    }
    var sourceText = els.forgeSourceText.value.trim();
    if (sourceText.length < 10) {
      setForgeFeedback(els.forgeApiStatus, '拆卡源文本至少需要 10 个字。', 'error');
      els.forgeSourceText.focus();
      return;
    }
    if (sourceText.length > 10000) {
      setForgeFeedback(els.forgeApiStatus, '源文本超过 10000 字上限，请分段拆解。', 'error');
      return;
    }

    var deckId = els.forgeDeckSelect.value || getDefaultTargetDeckId();
    var deckName = getDeckName(deckId);
    var style = els.forgeStyleSelect.value || 'mixed';
    var maxCards = Math.min(30, Math.max(3, Math.round(Number(els.forgeMaxCards.value) || 12)));
    var goalIdRaw = els.forgeGoalSelect.value;
    var goalId = goalIdRaw ? Number(goalIdRaw) : null;

    state.forgeGenerating = true;
    updateForgeApiButtonState();
    setForgeFeedback(
      els.forgeApiStatus,
      '已向宿主发起拆卡申请，请在上方确认浮层点击确认后等待模型拆解…',
      'info'
    );

    // 预留 300 秒超时，覆盖用户阅读确认浮层 + 大模型拆卡耗时
    callHost(
      'ai.generateFlashcards',
      {
        source_text: sourceText,
        deck_name: deckName,
        card_style: style,
        max_cards: maxCards,
        goal_id: Number.isInteger(goalId) && goalId > 0 ? goalId : null,
      },
      300000
    )
      .then(function (res) {
        var rawCards = res && Array.isArray(res.cards) ? res.cards : [];
        var drafts = [];
        for (var i = 0; i < rawCards.length; i++) {
          var item = sanitizeDraftItem(rawCards[i]);
          if (item) drafts.push(item);
        }
        if (drafts.length === 0) {
          setForgeFeedback(els.forgeApiStatus, '本次未提炼出有效短卡，请补充素材后重试。', 'error');
          return;
        }
        state.draftCards = drafts;
        state.draftOrigin = 'ai';
        var tokens = res && typeof res.total_tokens === 'number' ? res.total_tokens : 0;
        var sec =
          res && typeof res.latency_ms === 'number'
            ? (res.latency_ms / 1000).toFixed(1)
            : '0.0';
        setForgeFeedback(
          els.forgeApiStatus,
          '内置 API 拆卡完成：生成 ' +
            drafts.length +
            ' 张原子短卡 · 耗时 ' +
            sec +
            's · 消耗 ' +
            tokens +
            ' Tokens。请在下方勾选编辑后存入卡组。',
          'success'
        );
        renderPreviewSection();
        renderTelemetry();
        els.forgePreviewSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        showHostToast('已拆出 ' + drafts.length + ' 张原子短卡，请预览确认入库', 'success');
      })
      .catch(function (err) {
        var msg = (err && err.message) || 'API 拆卡未完成';
        setForgeFeedback(els.forgeApiStatus, msg, msg.indexOf('取消') >= 0 ? 'info' : 'error');
        showHostToast(msg, msg.indexOf('取消') >= 0 ? 'info' : 'error');
      })
      .finally(function () {
        state.forgeGenerating = false;
        updateForgeApiButtonState();
      });
  }

  function updateForgeApiButtonState() {
    els.btnApiGenerate.disabled = state.forgeGenerating;
    els.btnApiGenerateLabel.textContent = state.forgeGenerating
      ? '等待确认或拆卡中…'
      : '用本机已配 API 一键拆卡';
    els.iconApiGenerate.classList.toggle('is-spinning', state.forgeGenerating);
  }

  function parseImportBoxIntoPreview() {
    var result = parseExternalCardsInput(els.forgeImportText.value);
    if (result.error || result.cards.length === 0) {
      setForgeFeedback(els.forgeImportFeedback, result.error || '未能解析出有效闪卡', 'error');
      return;
    }
    state.draftCards = result.cards;
    state.draftOrigin = 'import';
    setForgeFeedback(
      els.forgeImportFeedback,
      '解析成功（' + result.mode + '）：识别到 ' + result.cards.length + ' 张闪卡，请在下方预览确认后存入卡组。',
      'success'
    );
    renderPreviewSection();
    renderTelemetry();
    els.forgePreviewSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function commitCheckedDraftCards() {
    var deckId = els.forgeDeckSelect.value || getDefaultTargetDeckId();
    var deckName = getDeckName(deckId);
    var goalIdRaw = els.forgeGoalSelect.value;
    var goalId = goalIdRaw ? Number(goalIdRaw) : null;
    var goalTitle = '';
    if (goalId) {
      for (var g = 0; g < state.goals.length; g++) {
        if (state.goals[g].id === goalId) {
          goalTitle = String(state.goals[g].title || '').trim();
          break;
        }
      }
    }

    var today = todayDateStr();
    var nowIso = new Date().toISOString();
    var added = 0;
    var remaining = [];

    for (var i = 0; i < state.draftCards.length; i++) {
      var d = state.draftCards[i];
      if (!d.checked) {
        remaining.push(d);
        continue;
      }
      var front = String(d.front || '').trim();
      var back = String(d.back || '').trim();
      if (!front || !back) continue;
      var choiceInfo = normalizeChoicePayload(d.type, d.options, d.answerIndex);
      state.cards.unshift({
        id: createId('card'),
        deckId: deckId,
        type: choiceInfo.type,
        front: front.slice(0, 600),
        back: back.slice(0, 1600),
        options: choiceInfo.options,
        answerIndex: choiceInfo.answerIndex,
        hint: String(d.hint || '').trim().slice(0, 120),
        sourceKey: '',
        source: state.draftOrigin === 'ai' ? 'ai' : 'import',
        goalId: goalId,
        goalTitle: goalTitle,
        tags: d.tag ? [String(d.tag).trim().slice(0, 24)] : [],
        intervalDays: 0,
        reps: 0,
        lapses: 0,
        nextReviewDate: today,
        lastReviewedAt: '',
        createdAt: nowIso,
        userEdited: false,
      });
      added += 1;
    }

    if (added === 0) {
      showHostToast('请至少勾选 1 张内容完整的闪卡', 'warning');
      return;
    }

    state.draftCards = remaining;
    state.selectedDeckId = deckId;
    rebuildStudyQueue(null, false);
    renderAll();
    void persistState();
    showHostToast('已将 ' + added + ' 张原子短卡存入「' + deckName + '」', 'success');
  }

  /* --------------------------------------------------------------------------
   * 智能同步本地认知卡与学习舱笔记（<= 180 字短卡直收，> 180 字长讲义防塞分流）
   * -------------------------------------------------------------------------- */
  function fetchAndTriageHostMaterials() {
    if (state.syncFetching) return;
    if (!hostConnected) {
      showHostToast('请在宿主应用中打开「闪卡复盘」后再拉取本地学习资料', 'warning');
      return;
    }

    state.syncFetching = true;
    els.btnFetchMaterials.disabled = true;
    els.btnFetchMaterialsLabel.textContent = '正在拉取并分流…';
    els.iconSyncFetch.classList.add('is-spinning');

    Promise.all([
      callHost('goals.list').catch(function () {
        return [];
      }),
      callHost('reflections.list').catch(function () {
        return [];
      }),
      callHost('notes.list').catch(function () {
        return { resources: [], notes: [] };
      }),
    ])
      .then(function (results) {
        var goals = Array.isArray(results[0]) ? results[0] : [];
        var reflections = Array.isArray(results[1]) ? results[1] : [];
        var notesPack = results[2] && typeof results[2] === 'object' ? results[2] : {};
        var notes = Array.isArray(notesPack.notes) ? notesPack.notes : [];

        state.goals = goals;
        var goalTitleById = {};
        for (var g = 0; g < goals.length; g++) {
          if (goals[g] && typeof goals[g].id === 'number') {
            goalTitleById[goals[g].id] = String(goals[g].title || '').trim();
          }
        }

        var existingKeys = {};
        for (var c = 0; c < state.cards.length; c++) {
          if (state.cards[c].sourceKey) {
            existingKeys[state.cards[c].sourceKey] = true;
          }
        }

        var shortItems = [];
        var longItems = [];
        var today = todayDateStr();

        function classifyItem(item) {
          if (item.key && state.ignoredSyncKeys[item.key]) {
            return;
          }
          var measureLen = item.measureText.length;
          item.charCount = measureLen;
          item.alreadyImported = Boolean(item.sourceKey && existingKeys[item.sourceKey]);
          if (measureLen <= SHORT_MATERIAL_MAX_CHARS) {
            shortItems.push(item);
          } else {
            longItems.push(item);
          }
        }

        // 1) 认知卡与费曼追问
        for (var r = 0; r < reflections.length; r++) {
          var ref = reflections[r];
          if (!ref || typeof ref !== 'object') continue;
          var refGoalId = typeof ref.goal_id === 'number' ? ref.goal_id : null;
          var refGoalTitle =
            String(ref.goal_title || '').trim() || (refGoalId ? goalTitleById[refGoalId] || '' : '');
          var topicLabel =
            String(ref.task_title || '').trim() ||
            refGoalTitle ||
            '复盘记录 · ' + String(ref.date || today);
          var userNote = String(ref.user_note || '').trim();
          var knowledgeCard = String(ref.knowledge_card || '').trim();

          if (knowledgeCard) {
            classifyItem({
              key: 'reflection:' + ref.id,
              sourceKey: 'reflection:' + ref.id,
              source: 'reflection',
              title: topicLabel,
              front: userNote
                ? '【认知卡】' + topicLabel + '：' + truncateText(userNote, 56)
                : '【认知卡】请复述「' + topicLabel + '」的核心结论',
              back: knowledgeCard,
              fullText: (userNote ? '【学习心得】' + userNote + '\n\n' : '') + knowledgeCard,
              measureText: knowledgeCard,
              goalId: refGoalId,
              goalTitle: refGoalTitle,
              tag: '认知卡',
            });
          } else if (userNote) {
            classifyItem({
              key: 'reflection:' + ref.id,
              sourceKey: 'reflection:' + ref.id,
              source: 'reflection',
              title: topicLabel,
              front: '【收工小结】回顾你在「' + topicLabel + '」沉淀的关键收获',
              back: userNote,
              fullText: userNote,
              measureText: userNote,
              goalId: refGoalId,
              goalTitle: refGoalTitle,
              tag: '收工小结',
            });
          }

          if (Array.isArray(ref.ai_questions)) {
            for (var q = 0; q < ref.ai_questions.length; q++) {
              var qa = ref.ai_questions[q];
              if (!qa || typeof qa !== 'object') continue;
              var qText = String(qa.question || '').trim();
              var aParts = [];
              if (qa.user_answer && String(qa.user_answer).trim()) {
                aParts.push(String(qa.user_answer).trim());
              }
              if (qa.feedback && String(qa.feedback).trim()) {
                aParts.push('修正：' + String(qa.feedback).trim());
              }
              if (qText && aParts.length > 0) {
                var aJoined = aParts.join('\n');
                classifyItem({
                  key: 'reflection-qa:' + ref.id + ':' + q,
                  sourceKey: 'reflection-qa:' + ref.id + ':' + q,
                  source: 'reflection',
                  title: truncateText(qText, 30),
                  front: qText,
                  back: aJoined,
                  fullText: '问题：' + qText + '\n解答：' + aJoined,
                  measureText: aJoined,
                  goalId: refGoalId,
                  goalTitle: refGoalTitle,
                  tag: '费曼拷问',
                });
              }
            }
          }
        }

        // 2) 学习舱锚点笔记（宿主已彻底脱敏，不含本机磁盘路径）
        for (var n = 0; n < notes.length; n++) {
          var note = notes[n];
          if (!note || typeof note !== 'object') continue;
          var content = String(note.content || '').trim();
          if (!content) continue;
          var resTitle = String(note.resource_title || '学习资料').trim();
          var anchorLabel = String(note.anchor_label || '').trim();
          var quoteText = String(note.quote_text || '').trim();
          var noteGoalId = typeof note.goal_id === 'number' ? note.goal_id : null;
          var noteGoalTitle =
            String(note.goal_title || '').trim() ||
            (noteGoalId ? goalTitleById[noteGoalId] || '' : '');
          var headerTag = anchorLabel ? resTitle + ' · ' + anchorLabel : resTitle;

          classifyItem({
            key: 'note:' + note.id,
            sourceKey: 'note:' + note.id,
            source: 'note',
            title: headerTag,
            front: quoteText
              ? '【笔记】' + headerTag + '：' + truncateText(quoteText, 56)
              : '【笔记】请回忆「' + headerTag + '」的关键要点',
            back: content,
            fullText:
              '【来源资料】' +
              headerTag +
              (quoteText ? '\n【摘录】' + quoteText : '') +
              '\n【笔记正文】\n' +
              content,
            measureText: content,
            goalId: noteGoalId,
            goalTitle: noteGoalTitle,
            tag: truncateText(resTitle, 20),
          });
        }

        state.syncShortItems = shortItems;
        state.syncLongItems = longItems;
        state.syncSelectedShortKeys = {};
        for (var s = 0; s < shortItems.length; s++) {
          if (!shortItems[s].alreadyImported) {
            state.syncSelectedShortKeys[shortItems[s].key] = true;
          }
        }
        state.lastSyncAt = new Date().toISOString();

        renderGoalSelects();
        renderSyncPanel();
        showHostToast(
          '拉取完成：' +
            shortItems.length +
            ' 条短卡可直收，' +
            longItems.length +
            ' 条长讲义建议拆卡',
          'success'
        );
      })
      .catch(function (err) {
        showHostToast((err && err.message) || '拉取学习资料失败，请稍后重试', 'error');
      })
      .finally(function () {
        state.syncFetching = false;
        els.btnFetchMaterials.disabled = false;
        els.btnFetchMaterialsLabel.textContent = '拉取本地认知卡与学习舱笔记';
        els.iconSyncFetch.classList.remove('is-spinning');
      });
  }

  function commitSelectedShortSyncItems() {
    var deckId = els.syncDeckSelect.value || getDefaultTargetDeckId();
    var deckName = getDeckName(deckId);
    var existingKeys = {};
    for (var c = 0; c < state.cards.length; c++) {
      if (state.cards[c].sourceKey) existingKeys[state.cards[c].sourceKey] = true;
    }

    var today = todayDateStr();
    var nowIso = new Date().toISOString();
    var added = 0;

    for (var i = 0; i < state.syncShortItems.length; i++) {
      var item = state.syncShortItems[i];
      if (!state.syncSelectedShortKeys[item.key] || existingKeys[item.sourceKey]) {
        continue;
      }
      state.cards.unshift({
        id: createId('card'),
        deckId: deckId,
        type: 'qa',
        front: item.front.slice(0, 600),
        back: item.back.slice(0, 1600),
        options: [],
        answerIndex: null,
        hint: '',
        sourceKey: item.sourceKey,
        source: item.source,
        goalId: item.goalId,
        goalTitle: item.goalTitle,
        tags: item.tag ? [item.tag] : [],
        intervalDays: 0,
        reps: 0,
        lapses: 0,
        nextReviewDate: today,
        lastReviewedAt: '',
        createdAt: nowIso,
        userEdited: false,
      });
      existingKeys[item.sourceKey] = true;
      item.alreadyImported = true;
      delete state.syncSelectedShortKeys[item.key];
      added += 1;
    }

    if (added === 0) {
      showHostToast('请先勾选尚未入库的短内容', 'info');
      return;
    }

    rebuildStudyQueue(null, false);
    renderAll();
    void persistState();
    showHostToast('已将 ' + added + ' 条短卡直接收入「' + deckName + '」', 'success');
  }

  function routeLongMaterialToForge(item, mode) {
    var targetDeckId = els.syncDeckSelect.value || getDefaultTargetDeckId();
    switchStudioSubtab('forge');
    els.forgeDeckSelect.value = targetDeckId;
    els.forgeGoalSelect.value = item.goalId ? String(item.goalId) : '';
    els.forgeSourceText.value = item.fullText.slice(0, 10000);
    updateForgeSourceCounter();

    if (mode === 'free') {
      copyZeroTokenPromptFromForge();
    } else if (mode === 'api') {
      runApiGenerateFlashcards();
    }
  }

  function dismissSyncItem(key, isLong) {
    if (!key) return;
    state.ignoredSyncKeys[key] = true;
    delete state.syncSelectedShortKeys[key];
    if (isLong) {
      state.syncLongItems = state.syncLongItems.filter(function (it) {
        return it.key !== key;
      });
    } else {
      state.syncShortItems = state.syncShortItems.filter(function (it) {
        return it.key !== key;
      });
    }
    renderSyncPanel();
    void persistState();
    showHostToast('已从待拆列表中移除（不会删除你的原始学习资料）', 'info');
  }

  function clearSyncTriageLists() {
    state.syncShortItems = [];
    state.syncLongItems = [];
    state.syncSelectedShortKeys = {};
    renderSyncPanel();
    showHostToast('已清空本次拉取的待处理列表', 'info');
  }

  function restoreIgnoredSyncItems() {
    var count = Object.keys(state.ignoredSyncKeys).length;
    if (count === 0) return;
    state.ignoredSyncKeys = {};
    void persistState();
    renderSyncPanel();
    fetchAndTriageHostMaterials();
  }

  /* --------------------------------------------------------------------------
   * 六、卡组管理（新建 / 重命名 / 安全删除转移 / 单卡组 JSON 复制导出）
   * -------------------------------------------------------------------------- */
  function exportDeckCardsToClipboard(deckId, customCards, label) {
    var sourceCards = customCards || state.cards.filter(function (c) {
      return deckId === ALL_DECKS_ID ? true : c.deckId === deckId;
    });
    if (sourceCards.length === 0) {
      showHostToast('当前没有可导出的闪卡', 'info');
      return;
    }
    var deckLabel = label || (deckId === ALL_DECKS_ID ? '全部卡组' : getDeckName(deckId));
    var pack = {
      format: 'ai-study-flashcards-deck',
      version: '2.0',
      deckName: deckLabel,
      exportedAt: new Date().toISOString(),
      cards: sourceCards.map(function (c) {
        return {
          type: c.type,
          front: c.front,
          back: c.back,
          options: c.type === 'choice' ? c.options : [],
          answer_index: c.type === 'choice' ? c.answerIndex : null,
          hint: c.hint || '',
          tag: c.tags && c.tags.length > 0 ? c.tags[0] : '',
        };
      }),
    };
    var jsonText = JSON.stringify(pack, null, 2);
    writeClipboardViaHost(jsonText)
      .then(function () {
        showHostToast(
          '已复制「' + deckLabel + '」共 ' + sourceCards.length + ' 张卡的 JSON 到剪贴板',
          'success'
        );
      })
      .catch(function (err) {
        showHostToast((err && err.message) || '复制卡组 JSON 失败', 'error');
      });
  }

  function openDeckModal(deck) {
    state.editingDeckId = deck ? deck.id : null;
    els.deckModalTitle.textContent = deck ? '重命名卡组' : '新建分类卡组';
    els.deckNameInput.value = deck ? deck.name : '';
    renderGoalSelects();
    els.deckGoalSelect.value = deck && deck.goalId ? String(deck.goalId) : '';
    els.deckModalError.classList.add('is-hidden');
    els.deckModalError.textContent = '';
    els.deckModalBackdrop.classList.remove('is-hidden');
    els.deckNameInput.focus();
  }

  function closeDeckModal() {
    els.deckModalBackdrop.classList.add('is-hidden');
    state.editingDeckId = null;
  }

  function saveDeckFromModal() {
    var name = canonicalDeckName(els.deckNameInput.value);
    if (!name) {
      els.deckModalError.textContent = '请输入卡组名称，例如：四级英语 或 考公 / 资料分析';
      els.deckModalError.classList.remove('is-hidden');
      els.deckNameInput.focus();
      return;
    }

    var dup = state.decks.some(function (d) {
      return d.id !== state.editingDeckId && d.name.toLowerCase() === name.toLowerCase();
    });
    if (dup) {
      els.deckModalError.textContent = '已存在同名卡组，请换一个名称。';
      els.deckModalError.classList.remove('is-hidden');
      els.deckNameInput.focus();
      return;
    }

    var goalIdRaw = els.deckGoalSelect.value;
    var goalId = goalIdRaw ? Number(goalIdRaw) : null;
    var goalTitle = '';
    if (goalId) {
      for (var g = 0; g < state.goals.length; g++) {
        if (state.goals[g].id === goalId) {
          goalTitle = String(state.goals[g].title || '').trim();
          break;
        }
      }
    }

    if (state.editingDeckId) {
      var target = findDeckById(state.editingDeckId);
      if (target) {
        target.name = name;
        target.goalId = goalId;
        target.goalTitle = goalTitle;
      }
      closeDeckModal();
      renderAll();
      void persistState();
      showHostToast('已更新卡组「' + name + '」', 'success');
    } else {
      var newDeck = {
        id: createId('deck'),
        name: name,
        goalId: goalId,
        goalTitle: goalTitle,
        createdAt: new Date().toISOString(),
      };
      state.decks.push(newDeck);
      state.selectedDeckId = newDeck.id;
      closeDeckModal();
      rebuildStudyQueue(null, false);
      renderAll();
      // 同步选中到工坊下拉框，方便立刻制卡
      els.forgeDeckSelect.value = newDeck.id;
      els.syncDeckSelect.value = newDeck.id;
      els.manualDeck.value = newDeck.id;
      void persistState();
      showHostToast('已新建卡组「' + name + '」', 'success');
    }
  }

  function openDeckDeleteModal(deck) {
    if (!deck) return;
    if (state.decks.length <= 1) {
      showHostToast('至少需要保留 1 个卡组，你可以直接重命名当前卡组', 'warning');
      return;
    }
    state.deletingDeckId = deck.id;
    var stats = getDeckStats(deck.id);

    els.deckDeleteTarget.textContent = '';
    for (var i = 0; i < state.decks.length; i++) {
      if (state.decks[i].id === deck.id) continue;
      var opt = document.createElement('option');
      opt.value = state.decks[i].id;
      opt.textContent = state.decks[i].name;
      els.deckDeleteTarget.appendChild(opt);
    }

    if (stats.total > 0) {
      els.deckDeleteDesc.textContent =
        '卡组「' + deck.name + '」内包含 ' + stats.total + ' 张闪卡，请选择删除前的处理方式：';
      els.deckDeleteStrategy.classList.remove('is-hidden');
      var moveRadio = document.querySelector('input[name="deck-delete-mode"][value="move"]');
      if (moveRadio) moveRadio.checked = true;
      els.deckDeleteTarget.disabled = false;
    } else {
      els.deckDeleteDesc.textContent = '确认删除空卡组「' + deck.name + '」？';
      els.deckDeleteStrategy.classList.add('is-hidden');
    }
    els.deckDeleteBackdrop.classList.remove('is-hidden');
  }

  function closeDeckDeleteModal() {
    els.deckDeleteBackdrop.classList.add('is-hidden');
    state.deletingDeckId = null;
  }

  function confirmDeleteDeck() {
    var deck = findDeckById(state.deletingDeckId);
    if (!deck || state.decks.length <= 1) {
      closeDeckDeleteModal();
      return;
    }
    var stats = getDeckStats(deck.id);
    var modeRadio = document.querySelector('input[name="deck-delete-mode"]:checked');
    var mode = modeRadio ? modeRadio.value : 'move';
    var transferTargetId = els.deckDeleteTarget.value;

    if (stats.total > 0) {
      if (mode === 'move' && transferTargetId && findDeckById(transferTargetId)) {
        for (var i = 0; i < state.cards.length; i++) {
          if (state.cards[i].deckId === deck.id) {
            state.cards[i].deckId = transferTargetId;
          }
        }
      } else {
        state.cards = state.cards.filter(function (c) {
          return c.deckId !== deck.id;
        });
      }
    }

    state.decks = state.decks.filter(function (d) {
      return d.id !== deck.id;
    });
    if (state.selectedDeckId === deck.id) {
      state.selectedDeckId = ALL_DECKS_ID;
    }
    if (state.libDeckFilter === deck.id) {
      state.libDeckFilter = ALL_DECKS_ID;
    }

    closeDeckDeleteModal();
    rebuildStudyQueue(null, false);
    renderAll();
    void persistState();
    showHostToast(
      stats.total > 0 && mode === 'move'
        ? '已删除卡组「' + deck.name + '」，' + stats.total + ' 张闪卡已安全转移'
        : '已删除卡组「' + deck.name + '」',
      'info'
    );
  }

  /* --------------------------------------------------------------------------
   * 七、DOM 引用集中注册
   * -------------------------------------------------------------------------- */
  var els = {
    tabStudy: document.getElementById('tab-study'),
    tabLibrary: document.getElementById('tab-library'),
    tabStudio: document.getElementById('tab-studio'),
    tabDueBadge: document.getElementById('tab-due-badge'),
    tabTotalBadge: document.getElementById('tab-total-badge'),
    tabDraftBadge: document.getElementById('tab-draft-badge'),
    statReviewedToday: document.getElementById('stat-reviewed-today'),
    statMasteryPct: document.getElementById('stat-mastery-pct'),
    statMasteryBar: document.getElementById('stat-mastery-bar'),
    statStoragePill: document.getElementById('stat-storage-pill'),
    statStorageText: document.getElementById('stat-storage-text'),
    btnQuickNewCard: document.getElementById('btn-quick-new-card'),
    standaloneBanner: document.getElementById('standalone-banner'),
    standaloneBannerText: document.getElementById('standalone-banner-text'),

    // 视图 1：桌台
    viewStudy: document.getElementById('view-study'),
    shelfDeckCount: document.getElementById('shelf-deck-count'),
    btnNewDeckTop: document.getElementById('btn-new-deck-top'),
    deckShelfList: document.getElementById('deck-shelf-list'),
    btnNewDeckBottom: document.getElementById('btn-new-deck-bottom'),
    pileDeckTitle: document.getElementById('pile-deck-title'),
    pileScopeGroup: document.getElementById('pile-scope-group'),
    drawPileBtn: document.getElementById('draw-pile-btn'),
    drawPileCount: document.getElementById('draw-pile-count'),
    drawPileSub: document.getElementById('draw-pile-sub'),
    drawPileEmpty: document.getElementById('draw-pile-empty'),
    pileEmptyLabel: document.getElementById('pile-empty-label'),
    btnPileSwitchAll: document.getElementById('btn-pile-switch-all'),
    btnPileGoStudio: document.getElementById('btn-pile-go-studio'),
    btnPileShuffle: document.getElementById('btn-pile-shuffle'),
    btnPileNext: document.getElementById('btn-pile-next'),
    pileMasterySummary: document.getElementById('pile-mastery-summary'),
    stageQueueStatus: document.getElementById('stage-queue-status'),
    btnStageEdit: document.getElementById('btn-stage-edit'),
    btnStagePrev: document.getElementById('btn-stage-prev'),
    btnStageNext: document.getElementById('btn-stage-next'),
    stageReadySlot: document.getElementById('stage-ready-slot'),
    stageReadyTitle: document.getElementById('stage-ready-title'),
    stageReadyDesc: document.getElementById('stage-ready-desc'),
    btnStageDraw: document.getElementById('btn-stage-draw'),
    stageActiveWrap: document.getElementById('stage-active-wrap'),
    cardScene: document.querySelector('.card-scene'),
    card3d: document.getElementById('card-3d'),
    cardFrontFace: document.getElementById('card-front-face'),
    cardFrontBadges: document.getElementById('card-front-badges'),
    cardSrsPill: document.getElementById('card-srs-pill'),
    cardFrontKicker: document.getElementById('card-front-kicker'),
    cardFrontText: document.getElementById('card-front-text'),
    cardChoiceList: document.getElementById('card-choice-list'),
    cardChoiceVerdict: document.getElementById('card-choice-verdict'),
    cardHintBox: document.getElementById('card-hint-box'),
    cardHintText: document.getElementById('card-hint-text'),
    btnToggleHint: document.getElementById('btn-toggle-hint'),
    btnToggleHintLabel: document.getElementById('btn-toggle-hint-label'),
    btnFlipToBack: document.getElementById('btn-flip-to-back'),
    cardBackBadges: document.getElementById('card-back-badges'),
    btnFlipToFront: document.getElementById('btn-flip-to-front'),
    cardBackAnswerBanner: document.getElementById('card-back-answer-banner'),
    cardBackText: document.getElementById('card-back-text'),
    cardBackHintNote: document.getElementById('card-back-hint-note'),
    ratingPreHint: document.getElementById('rating-pre-hint'),
    ratingButtons: document.getElementById('rating-buttons'),
    rateGoodHint: document.getElementById('rate-good-hint'),
    stageEmptyState: document.getElementById('stage-empty-state'),
    stageEmptyIcon: document.getElementById('stage-empty-icon'),
    stageEmptyTitle: document.getElementById('stage-empty-title'),
    stageEmptyDesc: document.getElementById('stage-empty-desc'),
    btnEmptyShowAll: document.getElementById('btn-empty-show-all'),
    btnEmptyGoForge: document.getElementById('btn-empty-go-forge'),
    btnEmptyGoSync: document.getElementById('btn-empty-go-sync'),
    btnEmptyNewCard: document.getElementById('btn-empty-new-card'),

    // 视图 2：卡片库
    viewLibrary: document.getElementById('view-library'),
    libDeckFilter: document.getElementById('lib-deck-filter'),
    libTypeGroup: document.getElementById('lib-type-group'),
    libSourceGroup: document.getElementById('lib-source-group'),
    libSearch: document.getElementById('lib-search'),
    btnLibExportJson: document.getElementById('btn-lib-export-json'),
    librarySummary: document.getElementById('library-summary'),
    libraryList: document.getElementById('library-list'),
    libraryEmpty: document.getElementById('library-empty'),

    // 视图 3：制卡工坊
    viewStudio: document.getElementById('view-studio'),
    subtabForge: document.getElementById('subtab-forge'),
    subtabSync: document.getElementById('subtab-sync'),
    subtabManual: document.getElementById('subtab-manual'),
    syncTriageBadge: document.getElementById('sync-triage-badge'),
    studioPanelForge: document.getElementById('studio-panel-forge'),
    studioPanelSync: document.getElementById('studio-panel-sync'),
    studioPanelManual: document.getElementById('studio-panel-manual'),
    forgeDeckSelect: document.getElementById('forge-deck-select'),
    btnForgeNewDeck: document.getElementById('btn-forge-new-deck'),
    forgeGoalSelect: document.getElementById('forge-goal-select'),
    forgeStyleSelect: document.getElementById('forge-style-select'),
    forgeMaxCards: document.getElementById('forge-max-cards'),
    forgeSourceCounter: document.getElementById('forge-source-counter'),
    btnForgeClearSource: document.getElementById('btn-forge-clear-source'),
    forgeSourceText: document.getElementById('forge-source-text'),
    btnCopyPrompt: document.getElementById('btn-copy-prompt'),
    btnApiGenerate: document.getElementById('btn-api-generate'),
    iconApiGenerate: document.getElementById('icon-api-generate'),
    btnApiGenerateLabel: document.getElementById('btn-api-generate-label'),
    forgeApiStatus: document.getElementById('forge-api-status'),
    btnClearImport: document.getElementById('btn-clear-import'),
    forgeImportText: document.getElementById('forge-import-text'),
    btnParseImport: document.getElementById('btn-parse-import'),
    inputPackFile: document.getElementById('input-pack-file'),
    forgeImportFeedback: document.getElementById('forge-import-feedback'),
    forgePreviewSection: document.getElementById('forge-preview-section'),
    forgePreviewSummary: document.getElementById('forge-preview-summary'),
    btnPreviewSelectAll: document.getElementById('btn-preview-select-all'),
    btnPreviewDeselectAll: document.getElementById('btn-preview-deselect-all'),
    btnPreviewClear: document.getElementById('btn-preview-clear'),
    btnCommitDrafts: document.getElementById('btn-commit-drafts'),
    btnCommitDraftsLabel: document.getElementById('btn-commit-drafts-label'),
    forgePreviewList: document.getElementById('forge-preview-list'),

    // 同步分流面板
    btnFetchMaterials: document.getElementById('btn-fetch-host-materials'),
    iconSyncFetch: document.getElementById('icon-sync-fetch'),
    btnFetchMaterialsLabel: document.getElementById('btn-fetch-materials-label'),
    btnSyncClearAll: document.getElementById('btn-sync-clear-all'),
    btnSyncRestoreIgnored: document.getElementById('btn-sync-restore-ignored'),
    btnSyncRestoreLabel: document.getElementById('btn-sync-restore-label'),
    syncLastSummary: document.getElementById('sync-last-summary'),
    syncDeckSelect: document.getElementById('sync-deck-select'),
    syncShortCount: document.getElementById('sync-short-count'),
    btnSyncSelectShort: document.getElementById('btn-sync-select-short'),
    btnSyncCommitShort: document.getElementById('btn-sync-commit-short'),
    syncShortList: document.getElementById('sync-short-list'),
    syncLongCount: document.getElementById('sync-long-count'),
    syncLongList: document.getElementById('sync-long-list'),

    // 工坊手动单卡面板
    manualTypeSwitch: document.getElementById('manual-type-switch'),
    manualDeck: document.getElementById('manual-deck'),
    manualGoal: document.getElementById('manual-goal'),
    manualFrontLabel: document.getElementById('manual-front-label'),
    manualCounterFront: document.getElementById('manual-counter-front'),
    manualFront: document.getElementById('manual-front'),
    manualChoiceFields: document.getElementById('manual-choice-fields'),
    manualOpts: [
      document.getElementById('manual-opt-0'),
      document.getElementById('manual-opt-1'),
      document.getElementById('manual-opt-2'),
      document.getElementById('manual-opt-3'),
    ],
    manualCounterBack: document.getElementById('manual-counter-back'),
    manualBack: document.getElementById('manual-back'),
    manualHint: document.getElementById('manual-hint'),
    manualTags: document.getElementById('manual-tags'),
    manualError: document.getElementById('manual-error'),
    btnManualReset: document.getElementById('btn-manual-reset'),
    btnManualSave: document.getElementById('btn-manual-save'),

    // 弹窗 1：单卡编辑/新建
    cardModalBackdrop: document.getElementById('card-modal-backdrop'),
    cardModalTitle: document.getElementById('card-modal-title'),
    modalTypeSwitch: document.getElementById('modal-type-switch'),
    btnCardModalClose: document.getElementById('btn-card-modal-close'),
    modalDeck: document.getElementById('modal-deck'),
    modalGoal: document.getElementById('modal-goal'),
    modalCounterFront: document.getElementById('modal-counter-front'),
    modalFront: document.getElementById('modal-front'),
    modalChoiceFields: document.getElementById('modal-choice-fields'),
    modalOpts: [
      document.getElementById('modal-opt-0'),
      document.getElementById('modal-opt-1'),
      document.getElementById('modal-opt-2'),
      document.getElementById('modal-opt-3'),
    ],
    modalCounterBack: document.getElementById('modal-counter-back'),
    modalBack: document.getElementById('modal-back'),
    modalHint: document.getElementById('modal-hint'),
    modalTags: document.getElementById('modal-tags'),
    cardModalError: document.getElementById('card-modal-error'),
    btnCardModalCancel: document.getElementById('btn-card-modal-cancel'),
    btnCardModalSave: document.getElementById('btn-card-modal-save'),

    // 弹窗 2：卡组新建/重命名
    deckModalBackdrop: document.getElementById('deck-modal-backdrop'),
    deckModalTitle: document.getElementById('deck-modal-title'),
    btnDeckModalClose: document.getElementById('btn-deck-modal-close'),
    deckNameInput: document.getElementById('deck-name-input'),
    deckNamePresets: document.getElementById('deck-name-presets'),
    deckGoalSelect: document.getElementById('deck-goal-select'),
    deckModalError: document.getElementById('deck-modal-error'),
    btnDeckModalCancel: document.getElementById('btn-deck-modal-cancel'),
    btnDeckModalSave: document.getElementById('btn-deck-modal-save'),

    // 弹窗 3：卡组删除
    deckDeleteBackdrop: document.getElementById('deck-delete-backdrop'),
    btnDeckDeleteClose: document.getElementById('btn-deck-delete-close'),
    deckDeleteDesc: document.getElementById('deck-delete-desc'),
    deckDeleteStrategy: document.getElementById('deck-delete-strategy'),
    deckDeleteTarget: document.getElementById('deck-delete-target'),
    btnDeckDeleteCancel: document.getElementById('btn-deck-delete-cancel'),
    btnDeckDeleteConfirm: document.getElementById('btn-deck-delete-confirm'),
  };

  function showNoticeBanner(text) {
    els.standaloneBannerText.textContent = text;
    els.standaloneBanner.classList.remove('is-hidden');
  }

  function createBadgeEl(text, extraClass) {
    var span = document.createElement('span');
    span.className = extraClass ? 'badge ' + extraClass : 'badge';
    span.textContent = text;
    return span;
  }

  function sourceLabel(source) {
    if (source === 'reflection') return '认知卡';
    if (source === 'note') return '学习笔记';
    if (source === 'ai') return 'API 拆卡';
    if (source === 'import') return '外链导入';
    return '自建';
  }

  /* --------------------------------------------------------------------------
   * 八、安全 DOM 渲染（零 innerHTML 拼接用户输入）
   * -------------------------------------------------------------------------- */
  function renderTelemetry() {
    ensureDailyStatsFresh();
    var stats = getDeckStats(ALL_DECKS_ID);
    els.tabDueBadge.textContent = String(stats.due);
    els.tabTotalBadge.textContent = String(stats.total);

    var draftCount = state.draftCards.length;
    els.tabDraftBadge.textContent = String(draftCount);
    els.tabDraftBadge.classList.toggle('is-hidden', draftCount === 0);

    els.statReviewedToday.textContent = String(state.dailyStats.reviewedCount || 0);
    els.statMasteryPct.textContent = stats.masteryPct + '%';
    els.statMasteryBar.style.width = stats.masteryPct + '%';
    els.statStorageText.textContent = formatStorageLabel(state.storageBytes);
    els.statStoragePill.classList.toggle('is-warn', state.storageBytes >= STORAGE_WARN_BYTES);
  }

  function renderDeckSelects() {
    var targets = [
      { el: els.libDeckFilter, includeAll: true, keepVal: state.libDeckFilter },
      { el: els.forgeDeckSelect, includeAll: false },
      { el: els.syncDeckSelect, includeAll: false },
      { el: els.manualDeck, includeAll: false },
      { el: els.modalDeck, includeAll: false },
    ];

    var fallbackId = getDefaultTargetDeckId();

    for (var t = 0; t < targets.length; t++) {
      var cfg = targets[t];
      var prev = cfg.keepVal !== undefined ? cfg.keepVal : cfg.el.value;
      cfg.el.textContent = '';
      if (cfg.includeAll) {
        var allOpt = document.createElement('option');
        allOpt.value = ALL_DECKS_ID;
        allOpt.textContent = '全部卡组';
        cfg.el.appendChild(allOpt);
      }
      for (var d = 0; d < state.decks.length; d++) {
        var opt = document.createElement('option');
        opt.value = state.decks[d].id;
        opt.textContent = state.decks[d].name;
        cfg.el.appendChild(opt);
      }
      if (
        (cfg.includeAll && prev === ALL_DECKS_ID) ||
        (prev && findDeckById(prev))
      ) {
        cfg.el.value = prev;
      } else {
        cfg.el.value = cfg.includeAll ? ALL_DECKS_ID : fallbackId;
      }
    }
  }

  function renderGoalSelects() {
    var selects = [els.forgeGoalSelect, els.manualGoal, els.modalGoal, els.deckGoalSelect];
    for (var s = 0; s < selects.length; s++) {
      var sel = selects[s];
      var prev = sel.value;
      sel.textContent = '';
      var noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '不关联目标';
      sel.appendChild(noneOpt);

      for (var g = 0; g < state.goals.length; g++) {
        var goal = state.goals[g];
        if (!goal || typeof goal.id !== 'number') continue;
        var opt = document.createElement('option');
        opt.value = String(goal.id);
        opt.textContent = String(goal.title || '学习目标');
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
    }
  }

  function buildDeckBoxNode(deck, displayName, isVirtualAll) {
    var stats = getDeckStats(isVirtualAll ? ALL_DECKS_ID : deck.id);
    var isActive = isVirtualAll
      ? state.selectedDeckId === ALL_DECKS_ID
      : state.selectedDeckId === deck.id;

    var box = document.createElement('div');
    box.className = isActive ? 'deck-box is-active' : 'deck-box';
    box.setAttribute('role', 'option');
    box.setAttribute('aria-selected', String(isActive));
    box.setAttribute('tabindex', '0');

    var selectThisDeck = function () {
      var targetId = isVirtualAll ? ALL_DECKS_ID : deck.id;
      if (state.selectedDeckId === targetId) return;
      state.selectedDeckId = targetId;
      rebuildStudyQueue(null, false);
      renderDeckShelf();
      renderStudyTabletop();
      void persistState();
    };

    box.addEventListener('click', selectThisDeck);
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectThisDeck();
      }
    });

    var topRow = document.createElement('div');
    topRow.className = 'deck-box-top';

    var nameEl = document.createElement('span');
    nameEl.className = 'deck-box-name';
    nameEl.textContent = displayName;
    nameEl.title = isVirtualAll ? '查看全部卡组汇总' : deck.name;

    var duePill = document.createElement('span');
    duePill.className = stats.due > 0 ? 'deck-due-pill' : 'deck-due-pill is-zero';
    duePill.textContent = stats.due > 0 ? String(stats.due) : '清';
    duePill.title = stats.due > 0 ? '今日待复习 ' + stats.due + ' 张' : '今日待复习已清空';

    topRow.appendChild(nameEl);
    topRow.appendChild(duePill);

    var metaRow = document.createElement('div');
    metaRow.className = 'deck-box-meta';
    var totalSpan = document.createElement('span');
    totalSpan.textContent = '共 ' + stats.total + ' 张';
    var pctSpan = document.createElement('span');
    pctSpan.textContent = '掌握 ' + stats.masteryPct + '%';
    metaRow.appendChild(totalSpan);
    metaRow.appendChild(pctSpan);

    var barTrack = document.createElement('div');
    barTrack.className = 'deck-box-bar-track';
    var barFill = document.createElement('div');
    barFill.className = 'deck-box-bar-fill';
    barFill.style.width = stats.masteryPct + '%';
    barTrack.appendChild(barFill);

    box.appendChild(topRow);
    box.appendChild(metaRow);
    box.appendChild(barTrack);

    if (!isVirtualAll) {
      var actions = document.createElement('div');
      actions.className = 'deck-box-actions';

      var btnRename = document.createElement('button');
      btnRename.type = 'button';
      btnRename.className = 'icon-btn';
      btnRename.title = '重命名卡组';
      btnRename.appendChild(createSvgIcon(ICON_PATHS.edit));
      btnRename.addEventListener('click', function (e) {
        e.stopPropagation();
        openDeckModal(deck);
      });

      var btnExport = document.createElement('button');
      btnExport.type = 'button';
      btnExport.className = 'icon-btn';
      btnExport.title = '复制该卡组 JSON（支持分享与备份）';
      btnExport.appendChild(createSvgIcon(ICON_PATHS.copy));
      btnExport.addEventListener('click', function (e) {
        e.stopPropagation();
        exportDeckCardsToClipboard(deck.id);
      });

      var btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'icon-btn icon-btn--danger';
      btnDel.title = '删除卡组';
      btnDel.appendChild(createSvgIcon(ICON_PATHS.trash));
      btnDel.addEventListener('click', function (e) {
        e.stopPropagation();
        openDeckDeleteModal(deck);
      });

      actions.appendChild(btnRename);
      actions.appendChild(btnExport);
      actions.appendChild(btnDel);
      box.appendChild(actions);
    }

    return box;
  }

  function renderDeckShelf() {
    els.shelfDeckCount.textContent = state.decks.length + ' 组';
    els.deckShelfList.textContent = '';

    var frag = document.createDocumentFragment();
    // 顶部“全部卡组”总览盒
    frag.appendChild(buildDeckBoxNode(null, '全部卡组', true));

    // 按 `/` 自动归类为独立卡组与二级分组
    var standalone = [];
    var groupsMap = {};
    var groupOrder = [];

    for (var i = 0; i < state.decks.length; i++) {
      var deck = state.decks[i];
      var info = parseDeckHierarchy(deck.name);
      if (info.group) {
        if (!groupsMap[info.group]) {
          groupsMap[info.group] = [];
          groupOrder.push(info.group);
        }
        groupsMap[info.group].push({ deck: deck, leaf: info.leaf });
      } else {
        standalone.push({ deck: deck, leaf: info.leaf });
      }
    }

    for (var s = 0; s < standalone.length; s++) {
      frag.appendChild(buildDeckBoxNode(standalone[s].deck, standalone[s].leaf, false));
    }

    for (var g = 0; g < groupOrder.length; g++) {
      (function (groupName) {
        var entries = groupsMap[groupName];
        var isCollapsed = Boolean(state.collapsedGroups[groupName]);
        var groupDue = 0;
        var groupTotal = 0;
        for (var k = 0; k < entries.length; k++) {
          var st = getDeckStats(entries[k].deck.id);
          groupDue += st.due;
          groupTotal += st.total;
        }

        var groupWrap = document.createElement('div');
        groupWrap.className = isCollapsed ? 'deck-group is-collapsed' : 'deck-group';

        var headerBtn = document.createElement('button');
        headerBtn.type = 'button';
        headerBtn.className = 'deck-group-header';
        headerBtn.addEventListener('click', function () {
          state.collapsedGroups[groupName] = !state.collapsedGroups[groupName];
          renderDeckShelf();
          void persistState();
        });

        var titleSpan = document.createElement('span');
        titleSpan.className = 'deck-group-title';
        titleSpan.appendChild(createSvgIcon(ICON_PATHS.chevron, 'deck-group-chevron'));
        var labelText = document.createElement('span');
        labelText.textContent = groupName;
        titleSpan.appendChild(labelText);

        var countSpan = document.createElement('span');
        countSpan.className = 'shelf-count';
        countSpan.textContent = (groupDue > 0 ? groupDue + ' 待复习 / ' : '') + groupTotal + ' 张';

        headerBtn.appendChild(titleSpan);
        headerBtn.appendChild(countSpan);

        var itemsWrap = document.createElement('div');
        itemsWrap.className = 'deck-group-items';
        for (var j = 0; j < entries.length; j++) {
          itemsWrap.appendChild(buildDeckBoxNode(entries[j].deck, entries[j].leaf, false));
        }

        groupWrap.appendChild(headerBtn);
        groupWrap.appendChild(itemsWrap);
        frag.appendChild(groupWrap);
      })(groupOrder[g]);
    }

    els.deckShelfList.appendChild(frag);
  }

  function renderDrawPile() {
    var activeDeckTitle =
      state.selectedDeckId === ALL_DECKS_ID ? '全部卡组' : getDeckName(state.selectedDeckId);
    var deckStats = getDeckStats(state.selectedDeckId);
    var queueLen = state.queueIds.length;

    els.pileDeckTitle.textContent = activeDeckTitle;
    els.pileDeckTitle.title = activeDeckTitle;
    els.pileMasterySummary.textContent =
      '本组掌握 ' + deckStats.mastered + ' / ' + deckStats.total + ' 张';

    var scopeBtns = els.pileScopeGroup.querySelectorAll('.scope-btn');
    for (var i = 0; i < scopeBtns.length; i++) {
      scopeBtns[i].classList.toggle(
        'is-active',
        scopeBtns[i].getAttribute('data-scope') === state.studyScope
      );
    }

    var hasCards = queueLen > 0;
    els.drawPileBtn.classList.toggle('is-hidden', !hasCards);
    els.drawPileEmpty.classList.toggle('is-hidden', hasCards);
    els.btnPileShuffle.disabled = queueLen <= 1;
    els.btnPileNext.disabled = queueLen <= 1;

    if (!hasCards) {
      var hasAnyInDeck = deckStats.total > 0;
      els.pileEmptyLabel.textContent = hasAnyInDeck ? '本组今日已清空' : '卡组暂为空';
      els.btnPileSwitchAll.classList.toggle(
        'is-hidden',
        !hasAnyInDeck || state.studyScope === 'all'
      );
      return;
    }

    var remainingOnPile = state.cardDrawn ? Math.max(0, queueLen - 1) : queueLen;
    var depth = Math.min(5, Math.max(1, queueLen >= 10 ? 5 : queueLen >= 5 ? 4 : queueLen >= 3 ? 3 : queueLen >= 2 ? 2 : 1));
    els.drawPileBtn.className = 'draw-pile depth-' + depth;

    if (!state.cardDrawn) {
      els.drawPileCount.textContent = '待抽 ' + queueLen + ' 张';
      els.drawPileSub.textContent = '点击抽牌 · Space';
    } else if (remainingOnPile > 0) {
      els.drawPileCount.textContent = '余 ' + remainingOnPile + ' 张';
      els.drawPileSub.textContent = '点击换下一张';
    } else {
      els.drawPileCount.textContent = '最后 1 张';
      els.drawPileSub.textContent = '已在右侧桌台';
    }
  }

  function renderStageCard() {
    var card = getCurrentStudyCard();
    var queueLen = state.queueIds.length;
    var deckStats = getDeckStats(state.selectedDeckId);
    var activeDeckTitle =
      state.selectedDeckId === ALL_DECKS_ID ? '全部卡组' : getDeckName(state.selectedDeckId);

    // 无可抽卡片 -> 空态
    if (!card || queueLen === 0) {
      els.stageReadySlot.classList.add('is-hidden');
      els.stageActiveWrap.classList.add('is-hidden');
      els.stageEmptyState.classList.remove('is-hidden');
      els.btnStageEdit.classList.add('is-hidden');
      els.btnStagePrev.classList.add('is-hidden');
      els.btnStageNext.classList.add('is-hidden');

      var hasAny = deckStats.total > 0;
      els.stageEmptyIcon.classList.toggle('is-done', hasAny);
      els.btnEmptyShowAll.classList.toggle('is-hidden', !hasAny || state.studyScope === 'all');
      els.stageQueueStatus.textContent = activeDeckTitle + ' · 0 张待抽';

      if (!hasAny) {
        els.stageEmptyTitle.textContent =
          state.selectedDeckId === ALL_DECKS_ID
            ? '卡组桌台还是空的'
            : '「' + activeDeckTitle + '」还没有闪卡';
        els.stageEmptyDesc.textContent =
          '前往「制卡工坊」可 0 Token 一键复制提示词给外部免费 AI 拆卡、用本机 API 原子拆卡、智能同步学习笔记，或手动新建问答与四选一闪卡。';
      } else {
        els.stageEmptyTitle.textContent = '「' + activeDeckTitle + '」今日待复习已全部清空';
        els.stageEmptyDesc.textContent =
          '今天已完成 ' +
          String(state.dailyStats.reviewedCount || 0) +
          ' 次复习，干得漂亮！你可以点「重温本组全部卡片」自由抽背，或切换左侧其他卡组。';
      }
      return;
    }

    // 有牌但尚未抽出 -> 桌面待抽着陆槽
    if (!state.cardDrawn) {
      els.stageReadySlot.classList.remove('is-hidden');
      els.stageActiveWrap.classList.add('is-hidden');
      els.stageEmptyState.classList.add('is-hidden');
      els.btnStageEdit.classList.add('is-hidden');
      els.btnStagePrev.classList.add('is-hidden');
      els.btnStageNext.classList.add('is-hidden');

      els.stageQueueStatus.textContent =
        activeDeckTitle +
        ' · ' +
        (state.studyScope === 'due' ? '今日待复习 ' : '全部卡片 ') +
        queueLen +
        ' 张已就绪';
      els.stageReadyTitle.textContent = '「' + activeDeckTitle + '」已铺牌 · 共 ' + queueLen + ' 张';
      els.stageReadyDesc.textContent =
        '点击旁侧实体待抽牌堆顶牌，或直接按 Space 抽取第一张闪卡滑上桌台。';
      return;
    }

    // 桌面在场 3D 卡牌
    els.stageReadySlot.classList.add('is-hidden');
    els.stageActiveWrap.classList.remove('is-hidden');
    els.stageEmptyState.classList.add('is-hidden');
    els.btnStageEdit.classList.remove('is-hidden');
    els.btnStagePrev.classList.toggle('is-hidden', queueLen <= 1);
    els.btnStageNext.classList.toggle('is-hidden', queueLen <= 1);

    var currentPos = Math.min(state.queueCursor + 1, queueLen);
    els.stageQueueStatus.textContent =
      activeDeckTitle +
      ' · ' +
      (state.studyScope === 'due' ? '待复习' : '全部') +
      ' 第 ' +
      currentPos +
      ' / ' +
      queueLen +
      ' 张';

    // 正面与背面徽标
    function fillBadges(container) {
      container.textContent = '';
      container.appendChild(createBadgeEl(getDeckName(card.deckId), 'badge--deck'));
      container.appendChild(
        createBadgeEl(
          card.type === 'choice' ? '选择题' : '问答卡',
          card.type === 'choice' ? 'badge--type-choice' : 'badge--type-qa'
        )
      );
      for (var t = 0; t < Math.min(2, card.tags.length); t++) {
        container.appendChild(createBadgeEl(card.tags[t], ''));
      }
    }
    fillBadges(els.cardFrontBadges);
    fillBadges(els.cardBackBadges);

    if (card.reps === 0 && card.lapses === 0) {
      els.cardSrsPill.textContent = '新卡';
    } else if (isCardMastered(card)) {
      els.cardSrsPill.textContent = '已掌握 · ' + card.intervalDays + ' 天';
    } else {
      els.cardSrsPill.textContent = '复习 ' + card.reps + ' 次 · ' + card.intervalDays + ' 天';
    }

    els.cardFrontKicker.textContent =
      card.type === 'choice' ? '正面 · 请作答后再翻面看解析' : '正面 · 回忆核心结论或公式';
    els.cardFrontText.textContent = card.front;
    els.cardFrontText.classList.toggle(
      'is-compact-stem',
      card.type === 'choice' || card.front.length > 75
    );

    // 选择题选项渲染（原生支持 A/B/C/D 实时高亮判对错）
    var isChoice = card.type === 'choice' && card.options.length >= 2;
    els.cardChoiceList.classList.toggle('is-hidden', !isChoice);
    els.cardChoiceList.textContent = '';
    els.cardChoiceVerdict.classList.add('is-hidden');

    if (isChoice) {
      var answered = state.selectedChoiceIndex !== null;
      for (var i = 0; i < card.options.length; i++) {
        (function (optIndex) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'choice-option-btn';
          btn.disabled = answered;

          var isTrueAnswer = optIndex === card.answerIndex;
          var isUserPick = optIndex === state.selectedChoiceIndex;
          var markText = '';

          if (answered) {
            if (isTrueAnswer) {
              btn.classList.add('is-correct');
              markText = '正确';
            } else if (isUserPick) {
              btn.classList.add('is-wrong');
              markText = '所选有误';
            }
          }

          var keySpan = document.createElement('span');
          keySpan.className = 'choice-option-key';
          keySpan.textContent = OPTION_LETTERS[optIndex] || String(optIndex + 1);

          var textSpan = document.createElement('span');
          textSpan.className = 'choice-option-text';
          textSpan.textContent = card.options[optIndex];

          btn.appendChild(keySpan);
          btn.appendChild(textSpan);
          if (markText) {
            var markSpan = document.createElement('span');
            markSpan.className = 'choice-option-mark';
            markSpan.textContent = markText;
            btn.appendChild(markSpan);
          }

          btn.addEventListener('click', function (e) {
            e.stopPropagation();
            selectChoiceOption(optIndex);
          });
          els.cardChoiceList.appendChild(btn);
        })(i);
      }

      if (answered) {
        var right = state.selectedChoiceIndex === card.answerIndex;
        var ansLetter = OPTION_LETTERS[card.answerIndex] || '?';
        els.cardChoiceVerdict.classList.remove('is-hidden', 'is-correct', 'is-wrong');
        els.cardChoiceVerdict.classList.add(right ? 'is-correct' : 'is-wrong');
        els.cardChoiceVerdict.textContent = right
          ? '回答正确（' + ansLetter + '）· 点击卡面或按 Space 翻面看精简解析'
          : '正确答案是 ' + ansLetter + ' · 点击卡面或按 Space 翻面查看解析';
      }
    }

    // 助记提示切换
    var hasHint = Boolean(card.hint);
    els.btnToggleHint.classList.toggle('is-hidden', !hasHint);
    els.cardHintBox.classList.toggle('is-hidden', !hasHint || !state.hintVisible);
    if (hasHint) {
      els.cardHintText.textContent = card.hint;
      els.btnToggleHintLabel.textContent = state.hintVisible ? '收起提示' : '助记提示';
    }

    // 背面内容
    if (isChoice && card.answerIndex !== null && card.options[card.answerIndex]) {
      var correctLetter = OPTION_LETTERS[card.answerIndex] || '?';
      els.cardBackAnswerBanner.classList.remove('is-hidden');
      els.cardBackAnswerBanner.textContent =
        '正确答案：' + correctLetter + ' · ' + card.options[card.answerIndex];
    } else {
      els.cardBackAnswerBanner.classList.add('is-hidden');
    }
    els.cardBackText.textContent = card.back;
    els.cardBackHintNote.classList.toggle('is-hidden', !hasHint);
    if (hasHint) {
      els.cardBackHintNote.textContent = '助记线索：' + card.hint;
    }

    // 真 3D 翻面态同步
    els.card3d.classList.toggle('is-flipped', state.flipped);
    els.ratingPreHint.classList.toggle('is-hidden', state.flipped);
    els.ratingButtons.classList.toggle('is-hidden', !state.flipped);

    var nextGoodDays = computeNextMasteredDays(card);
    els.rateGoodHint.textContent = '+' + nextGoodDays + ' 天复习';
  }

  function renderStudyTabletop() {
    renderDrawPile();
    renderStageCard();
  }

  function getFilteredLibraryCards() {
    var query = state.libSearchQuery.trim().toLowerCase();
    return state.cards.filter(function (card) {
      if (state.libDeckFilter !== ALL_DECKS_ID && card.deckId !== state.libDeckFilter) {
        return false;
      }
      if (state.libTypeFilter !== 'all' && card.type !== state.libTypeFilter) {
        return false;
      }
      if (state.libSourceFilter !== 'all' && card.source !== state.libSourceFilter) {
        return false;
      }
      if (query) {
        var haystack = [
          card.front,
          card.back,
          card.hint,
          getDeckName(card.deckId),
          card.goalTitle,
          card.options.join(' '),
          card.tags.join(' '),
        ]
          .join('\n')
          .toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });
  }

  function renderLibraryView() {
    var list = getFilteredLibraryCards();
    els.librarySummary.textContent = '共 ' + list.length + ' 张闪卡';
    els.libraryList.textContent = '';

    var isEmpty = list.length === 0;
    els.libraryEmpty.classList.toggle('is-hidden', !isEmpty);
    if (isEmpty) return;

    var frag = document.createDocumentFragment();
    for (var i = 0; i < list.length; i++) {
      (function (card) {
        var item = document.createElement('article');
        item.className = 'library-item';

        var top = document.createElement('div');
        top.className = 'library-item-top';

        var badges = document.createElement('div');
        badges.className = 'card-badges';
        badges.appendChild(createBadgeEl(getDeckName(card.deckId), 'badge--deck'));
        badges.appendChild(
          createBadgeEl(
            card.type === 'choice' ? '选择题' : '问答卡',
            card.type === 'choice' ? 'badge--type-choice' : 'badge--type-qa'
          )
        );
        badges.appendChild(createBadgeEl(sourceLabel(card.source), 'badge--' + card.source));
        if (isCardMastered(card)) {
          badges.appendChild(createBadgeEl('已掌握', 'badge--mastered'));
        } else if (isCardDue(card)) {
          badges.appendChild(createBadgeEl('待复习', 'badge--due'));
        }
        for (var t = 0; t < card.tags.length; t++) {
          badges.appendChild(createBadgeEl(card.tags[t], ''));
        }

        var actions = document.createElement('div');
        actions.className = 'library-item-actions';

        if (state.confirmDeleteCardId === card.id) {
          var confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn btn-danger btn-xs';
          confirmBtn.textContent = '确认删除';
          confirmBtn.addEventListener('click', function () {
            deleteCard(card.id);
          });

          var cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-ghost';
          cancelBtn.textContent = '取消';
          cancelBtn.addEventListener('click', function () {
            state.confirmDeleteCardId = null;
            renderLibraryView();
          });

          actions.appendChild(confirmBtn);
          actions.appendChild(cancelBtn);
        } else {
          // 跨卡组一键归类下拉
          var moveSel = document.createElement('select');
          moveSel.className = 'select-input move-deck-select';
          moveSel.title = '移动到其他卡组';
          for (var d = 0; d < state.decks.length; d++) {
            var opt = document.createElement('option');
            opt.value = state.decks[d].id;
            opt.textContent = state.decks[d].name;
            moveSel.appendChild(opt);
          }
          moveSel.value = card.deckId;
          moveSel.addEventListener('change', function () {
            var nextDeckId = moveSel.value;
            if (!nextDeckId || nextDeckId === card.deckId) return;
            card.deckId = nextDeckId;
            rebuildStudyQueue(null, false);
            renderAll();
            void persistState();
            showHostToast('已移入卡组「' + getDeckName(nextDeckId) + '」', 'success');
          });

          var editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn-ghost';
          editBtn.textContent = '编辑';
          editBtn.addEventListener('click', function () {
            openCardModal(card);
          });

          var resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'btn-ghost';
          resetBtn.textContent = '重置进度';
          resetBtn.addEventListener('click', function () {
            resetCardProgress(card.id);
          });

          var delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-ghost btn-ghost--danger';
          delBtn.textContent = '删除';
          delBtn.addEventListener('click', function () {
            state.confirmDeleteCardId = card.id;
            renderLibraryView();
          });

          actions.appendChild(moveSel);
          actions.appendChild(editBtn);
          actions.appendChild(resetBtn);
          actions.appendChild(delBtn);
        }

        top.appendChild(badges);
        top.appendChild(actions);

        var frontEl = document.createElement('div');
        frontEl.className = 'library-item-front';
        frontEl.textContent = card.front;

        item.appendChild(top);
        item.appendChild(frontEl);

        if (card.type === 'choice' && card.options.length >= 2) {
          var optWrap = document.createElement('div');
          optWrap.className = 'library-options-preview';
          for (var o = 0; o < card.options.length; o++) {
            var pill = document.createElement('span');
            pill.className = o === card.answerIndex ? 'lib-opt-pill is-answer' : 'lib-opt-pill';
            pill.textContent = (OPTION_LETTERS[o] || String(o + 1)) + '. ' + card.options[o];
            optWrap.appendChild(pill);
          }
          item.appendChild(optWrap);
        }

        var backEl = document.createElement('div');
        backEl.className = 'library-item-back';
        backEl.textContent = card.back + (card.hint ? '\n助记：' + card.hint : '');

        var meta = document.createElement('div');
        meta.className = 'library-item-meta';
        var scheduleSpan = document.createElement('span');
        scheduleSpan.textContent = formatReviewScheduleLabel(card);
        var repSpan = document.createElement('span');
        repSpan.textContent =
          '累计复习 ' + card.reps + ' 次 · 当前间隔 ' + card.intervalDays + ' 天';
        meta.appendChild(scheduleSpan);
        meta.appendChild(repSpan);

        item.appendChild(backEl);
        item.appendChild(meta);
        frag.appendChild(item);
      })(list[i]);
    }
    els.libraryList.appendChild(frag);
  }

  function renderPreviewSection() {
    var list = state.draftCards;
    els.forgePreviewSection.classList.toggle('is-hidden', list.length === 0);
    if (list.length === 0) return;

    var checkedCount = 0;
    for (var i = 0; i < list.length; i++) {
      if (list[i].checked) checkedCount += 1;
    }

    var targetDeckName = getDeckName(els.forgeDeckSelect.value || getDefaultTargetDeckId());
    els.forgePreviewSummary.textContent =
      '已勾选 ' + checkedCount + ' / 共 ' + list.length + ' 张 · 目标卡组「' + targetDeckName + '」';
    els.btnCommitDrafts.disabled = checkedCount === 0;
    els.btnCommitDraftsLabel.textContent = '存入已选 ' + checkedCount + ' 张到卡组';

    els.forgePreviewList.textContent = '';
    var frag = document.createDocumentFragment();

    for (var idx = 0; idx < list.length; idx++) {
      (function (draft, orderNo) {
        var box = document.createElement('div');
        box.className = draft.checked ? 'draft-card-item' : 'draft-card-item is-unchecked';

        var top = document.createElement('div');
        top.className = 'draft-card-top';

        var checkLabel = document.createElement('label');
        checkLabel.className = 'draft-check-label';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(draft.checked);
        cb.addEventListener('change', function () {
          draft.checked = cb.checked;
          renderPreviewSection();
        });
        var numSpan = document.createElement('span');
        numSpan.textContent = '第 ' + (orderNo + 1) + ' 张';
        checkLabel.appendChild(cb);
        checkLabel.appendChild(numSpan);
        checkLabel.appendChild(
          createBadgeEl(
            draft.type === 'choice' ? '选择题' : '问答卡',
            draft.type === 'choice' ? 'badge--type-choice' : 'badge--type-qa'
          )
        );

        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-ghost btn-ghost--danger';
        delBtn.textContent = '剔除';
        delBtn.addEventListener('click', function () {
          state.draftCards = state.draftCards.filter(function (x) {
            return x.draftId !== draft.draftId;
          });
          renderPreviewSection();
          renderTelemetry();
        });

        top.appendChild(checkLabel);
        top.appendChild(delBtn);

        var frontInput = document.createElement('input');
        frontInput.type = 'text';
        frontInput.className = 'text-input';
        frontInput.maxLength = 400;
        frontInput.value = draft.front;
        frontInput.placeholder = '正面问题';
        frontInput.addEventListener('input', function () {
          draft.front = frontInput.value;
        });

        var backArea = document.createElement('textarea');
        backArea.className = 'textarea-input';
        backArea.rows = 2;
        backArea.maxLength = 1200;
        backArea.value = draft.back;
        backArea.placeholder = '背面结论或解析';
        backArea.addEventListener('input', function () {
          draft.back = backArea.value;
        });

        box.appendChild(top);
        box.appendChild(frontInput);

        if (draft.type === 'choice' && draft.options.length >= 2) {
          var optGrid = document.createElement('div');
          optGrid.className = 'draft-mini-options';
          for (var o = 0; o < draft.options.length; o++) {
            (function (oIdx) {
              var row = document.createElement('div');
              row.className = 'draft-opt-row';
              var radio = document.createElement('input');
              radio.type = 'radio';
              radio.name = 'draft-ans-' + draft.draftId;
              radio.checked = draft.answerIndex === oIdx;
              radio.title = '设为正确答案';
              radio.addEventListener('change', function () {
                if (radio.checked) draft.answerIndex = oIdx;
              });
              var letter = document.createElement('span');
              letter.className = 'choice-key-badge';
              letter.textContent = OPTION_LETTERS[oIdx] || String(oIdx + 1);
              var inp = document.createElement('input');
              inp.type = 'text';
              inp.className = 'text-input';
              inp.maxLength = 120;
              inp.value = draft.options[oIdx];
              inp.addEventListener('input', function () {
                draft.options[oIdx] = inp.value;
              });
              row.appendChild(radio);
              row.appendChild(letter);
              row.appendChild(inp);
              optGrid.appendChild(row);
            })(o);
          }
          box.appendChild(optGrid);
        }

        box.appendChild(backArea);

        var metaRow = document.createElement('div');
        metaRow.className = 'draft-meta-row';
        var hintInput = document.createElement('input');
        hintInput.type = 'text';
        hintInput.className = 'text-input';
        hintInput.maxLength = 120;
        hintInput.value = draft.hint || '';
        hintInput.placeholder = '助记线索（可选）';
        hintInput.addEventListener('input', function () {
          draft.hint = hintInput.value;
        });
        var tagInput = document.createElement('input');
        tagInput.type = 'text';
        tagInput.className = 'text-input';
        tagInput.maxLength = 24;
        tagInput.value = draft.tag || '';
        tagInput.placeholder = '标签（可选）';
        tagInput.addEventListener('input', function () {
          draft.tag = tagInput.value;
        });
        metaRow.appendChild(hintInput);
        metaRow.appendChild(tagInput);
        box.appendChild(metaRow);

        frag.appendChild(box);
      })(list[idx], idx);
    }

    els.forgePreviewList.appendChild(frag);
  }

  function renderSyncPanel() {
    var shortCount = state.syncShortItems.length;
    var longCount = state.syncLongItems.length;
    var totalCount = shortCount + longCount;
    var ignoredCount = Object.keys(state.ignoredSyncKeys).length;

    els.syncShortCount.textContent = shortCount + ' 条';
    els.syncLongCount.textContent = longCount + ' 条';
    els.syncTriageBadge.textContent = String(totalCount);
    els.syncTriageBadge.classList.toggle('is-hidden', totalCount === 0);
    els.btnSyncClearAll.classList.toggle('is-hidden', totalCount === 0);
    els.btnSyncRestoreIgnored.classList.toggle('is-hidden', ignoredCount === 0);
    els.btnSyncRestoreLabel.textContent = '恢复已移除 (' + ignoredCount + ')';

    if (totalCount > 0) {
      els.syncLastSummary.textContent =
        '已按 180 字阈值自动分流：' +
        shortCount +
        ' 条短内容可直接入卡，' +
        longCount +
        ' 条长讲义建议先拆成原子短卡（仅暂存于当前页面内存，不占闪卡存储）。';
    } else {
      els.syncLastSummary.textContent =
        ignoredCount > 0
          ? '待处理列表已清空（另有 ' + ignoredCount + ' 条已移除素材，需要时可一键恢复）。'
          : '尚未拉取本次素材，点击按钮自动按字数分流（≤ 180 字直收 / > 180 字引导拆卡）';
    }

    // 计算已选未入库短卡数
    var checkedShort = 0;
    for (var s = 0; s < shortCount; s++) {
      var si = state.syncShortItems[s];
      if (!si.alreadyImported && state.syncSelectedShortKeys[si.key]) {
        checkedShort += 1;
      }
    }
    els.btnSyncCommitShort.disabled = checkedShort === 0;
    els.btnSyncCommitShort.textContent =
      checkedShort > 0 ? '收入已选 ' + checkedShort + ' 条' : '收入已选';

    // 渲染左栏短卡直收区
    els.syncShortList.textContent = '';
    if (shortCount === 0) {
      var emptyShort = document.createElement('div');
      emptyShort.className = 'triage-empty';
      emptyShort.textContent =
        totalCount === 0
          ? '点击上方「拉取本地认知卡与学习舱笔记」，系统将自动筛选 ≤ 180 字的精炼素材。'
          : '本次拉取中没有 ≤ 180 字的短素材，长内容已自动归类至右侧待拆区。';
      els.syncShortList.appendChild(emptyShort);
    } else {
      var sFrag = document.createDocumentFragment();
      for (var i = 0; i < shortCount; i++) {
        (function (item) {
          var cardEl = document.createElement('div');
          cardEl.className = 'triage-item';

          var head = document.createElement('div');
          head.className = 'triage-item-head';

          var checkWrap = document.createElement('label');
          checkWrap.className = 'triage-check-wrap';
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.disabled = item.alreadyImported;
          cb.checked = !item.alreadyImported && Boolean(state.syncSelectedShortKeys[item.key]);
          cb.addEventListener('change', function () {
            if (cb.checked) state.syncSelectedShortKeys[item.key] = true;
            else delete state.syncSelectedShortKeys[item.key];
            renderSyncPanel();
          });

          var title = document.createElement('span');
          title.className = 'triage-item-title';
          title.textContent = item.title;

          checkWrap.appendChild(cb);
          checkWrap.appendChild(title);

          var rightBadges = document.createElement('div');
          rightBadges.className = 'card-badges';
          rightBadges.appendChild(createBadgeEl(sourceLabel(item.source), 'badge--' + item.source));
          rightBadges.appendChild(createBadgeEl(item.charCount + ' 字', ''));
          if (item.alreadyImported) {
            rightBadges.appendChild(createBadgeEl('已入库', 'badge--mastered'));
          }
          var dismissShortBtn = document.createElement('button');
          dismissShortBtn.type = 'button';
          dismissShortBtn.className = 'btn-ghost btn-ghost--danger';
          dismissShortBtn.textContent = '移除';
          dismissShortBtn.title = '从待处理列表移除（不影响原始学习资料）';
          dismissShortBtn.addEventListener('click', function () {
            dismissSyncItem(item.key, false);
          });
          rightBadges.appendChild(dismissShortBtn);

          head.appendChild(checkWrap);
          head.appendChild(rightBadges);

          var preview = document.createElement('div');
          preview.className = 'triage-item-preview';
          preview.textContent = item.back;

          cardEl.appendChild(head);
          cardEl.appendChild(preview);
          sFrag.appendChild(cardEl);
        })(state.syncShortItems[i]);
      }
      els.syncShortList.appendChild(sFrag);
    }

    // 渲染右栏长讲义待拆区（> 180 字）
    els.syncLongList.textContent = '';
    if (longCount === 0) {
      var emptyLong = document.createElement('div');
      emptyLong.className = 'triage-empty';
      emptyLong.textContent =
        totalCount === 0
          ? '超过 180 字的课程总结与长讲义将归类于此，防止整篇塞进 1 张卡。'
          : '本次拉取中没有超过 180 字的长讲义。';
      els.syncLongList.appendChild(emptyLong);
    } else {
      var lFrag = document.createDocumentFragment();
      for (var j = 0; j < longCount; j++) {
        (function (item) {
          var cardEl = document.createElement('div');
          cardEl.className = 'triage-item';

          var head = document.createElement('div');
          head.className = 'triage-item-head';

          var title = document.createElement('span');
          title.className = 'triage-item-title';
          title.textContent = item.title;

          var rightBadges = document.createElement('div');
          rightBadges.className = 'card-badges';
          rightBadges.appendChild(createBadgeEl(sourceLabel(item.source), 'badge--' + item.source));
          rightBadges.appendChild(createBadgeEl(item.charCount + ' 字 · 建议拆卡', 'badge--due'));

          head.appendChild(title);
          head.appendChild(rightBadges);

          var preview = document.createElement('div');
          preview.className = 'triage-item-preview';
          preview.textContent = item.measureText;

          var actions = document.createElement('div');
          actions.className = 'triage-item-actions';

          var btnFree = document.createElement('button');
          btnFree.type = 'button';
          btnFree.className = 'btn btn-primary btn-xs';
          btnFree.textContent = '复制给免费 AI 拆卡（0 Token）';
          btnFree.addEventListener('click', function () {
            routeLongMaterialToForge(item, 'free');
          });

          var btnApi = document.createElement('button');
          btnApi.type = 'button';
          btnApi.className = 'btn btn-secondary btn-xs';
          btnApi.textContent = '用内置 API 一键拆卡';
          btnApi.addEventListener('click', function () {
            routeLongMaterialToForge(item, 'api');
          });

          var btnDismissLong = document.createElement('button');
          btnDismissLong.type = 'button';
          btnDismissLong.className = 'btn-ghost btn-ghost--danger';
          btnDismissLong.textContent = '移除';
          btnDismissLong.title = '从待拆列表移除（不删原始学习笔记，随时可恢复）';
          btnDismissLong.addEventListener('click', function () {
            dismissSyncItem(item.key, true);
          });

          actions.appendChild(btnFree);
          actions.appendChild(btnApi);
          actions.appendChild(btnDismissLong);

          cardEl.appendChild(head);
          cardEl.appendChild(preview);
          cardEl.appendChild(actions);
          lFrag.appendChild(cardEl);
        })(state.syncLongItems[j]);
      }
      els.syncLongList.appendChild(lFrag);
    }
  }

  function switchStudioSubtab(subtab) {
    state.studioSubtab = subtab;
    els.subtabForge.classList.toggle('is-active', subtab === 'forge');
    els.subtabSync.classList.toggle('is-active', subtab === 'sync');
    els.subtabManual.classList.toggle('is-active', subtab === 'manual');
    els.studioPanelForge.classList.toggle('is-hidden', subtab !== 'forge');
    els.studioPanelSync.classList.toggle('is-hidden', subtab !== 'sync');
    els.studioPanelManual.classList.toggle('is-hidden', subtab !== 'manual');
  }

  function renderViewVisibility() {
    var v = state.view;
    els.tabStudy.classList.toggle('is-active', v === 'study');
    els.tabStudy.setAttribute('aria-selected', String(v === 'study'));
    els.tabLibrary.classList.toggle('is-active', v === 'library');
    els.tabLibrary.setAttribute('aria-selected', String(v === 'library'));
    els.tabStudio.classList.toggle('is-active', v === 'studio');
    els.tabStudio.setAttribute('aria-selected', String(v === 'studio'));

    els.viewStudy.classList.toggle('is-hidden', v !== 'study');
    els.viewLibrary.classList.toggle('is-hidden', v !== 'library');
    els.viewStudio.classList.toggle('is-hidden', v !== 'studio');
    switchStudioSubtab(state.studioSubtab);
  }

  function renderAll() {
    renderViewVisibility();
    renderTelemetry();
    renderDeckSelects();
    renderGoalSelects();
    renderDeckShelf();
    if (state.view === 'study') {
      renderStudyTabletop();
    } else if (state.view === 'library') {
      renderLibraryView();
    } else if (state.view === 'studio') {
      renderPreviewSection();
      renderSyncPanel();
    }
  }

  /* --------------------------------------------------------------------------
   * 九、单卡新建 / 编辑 / 重置 / 删除（同时支持弹窗与工坊通道 C）
   * -------------------------------------------------------------------------- */
  function readChoiceFormFields(cardType, optInputs, radioName) {
    if (cardType !== 'choice') {
      return { ok: true, options: [], answerIndex: null };
    }
    var rawOptions = [];
    var origToCompact = {};
    for (var i = 0; i < optInputs.length; i++) {
      var val = optInputs[i].value.trim().slice(0, 120);
      if (val) {
        origToCompact[i] = rawOptions.length;
        rawOptions.push(val);
      }
    }
    if (rawOptions.length < 2) {
      return { ok: false, error: '选择题至少需要填写 2 个非空选项（例如选项 A 与 B）。' };
    }
    var checkedRadio = document.querySelector('input[name="' + radioName + '"]:checked');
    var selectedOrig = checkedRadio ? Number(checkedRadio.value) : 0;
    if (origToCompact[selectedOrig] === undefined) {
      return { ok: false, error: '请将「正确答案」单选框勾选在已填写内容的选项上。' };
    }
    return {
      ok: true,
      options: rawOptions,
      answerIndex: origToCompact[selectedOrig],
    };
  }

  function parseTagInput(text) {
    return String(text || '')
      .split(/[,，、\s]+/)
      .map(function (t) {
        return t.trim().slice(0, 24);
      })
      .filter(Boolean)
      .slice(0, 6);
  }

  function setModalCardType(nextType) {
    state.modalCardType = nextType === 'choice' ? 'choice' : 'qa';
    var btns = els.modalTypeSwitch.querySelectorAll('.scope-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle(
        'is-active',
        btns[i].getAttribute('data-card-type') === state.modalCardType
      );
    }
    els.modalChoiceFields.classList.toggle('is-hidden', state.modalCardType !== 'choice');
  }

  function setManualCardType(nextType) {
    state.manualCardType = nextType === 'choice' ? 'choice' : 'qa';
    var btns = els.manualTypeSwitch.querySelectorAll('.scope-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle(
        'is-active',
        btns[i].getAttribute('data-card-type') === state.manualCardType
      );
    }
    els.manualChoiceFields.classList.toggle('is-hidden', state.manualCardType !== 'choice');
    els.manualFrontLabel.textContent =
      state.manualCardType === 'choice'
        ? '选择题 / 完形填空题干（简短精炼）'
        : '正面问题（建议 ≤ 60 字，只考 1 个点）';
  }

  function updateCardModalCounters() {
    els.modalCounterFront.textContent = els.modalFront.value.length + ' / 400';
    els.modalCounterBack.textContent = els.modalBack.value.length + ' / 1200';
  }

  function updateManualCounters() {
    els.manualCounterFront.textContent = els.manualFront.value.length + ' / 400';
    els.manualCounterBack.textContent = els.manualBack.value.length + ' / 1200';
  }

  function updateForgeSourceCounter() {
    els.forgeSourceCounter.textContent = els.forgeSourceText.value.length + ' / 10000 字';
  }

  function openCardModal(card) {
    state.editingCardId = card ? card.id : null;
    els.cardModalTitle.textContent = card ? '编辑闪卡' : '新建单张闪卡';
    renderDeckSelects();
    renderGoalSelects();

    els.modalDeck.value = card ? card.deckId : getDefaultTargetDeckId();
    els.modalGoal.value = card && card.goalId ? String(card.goalId) : '';
    els.modalFront.value = card ? card.front : '';
    els.modalBack.value = card ? card.back : '';
    els.modalHint.value = card ? card.hint || '' : '';
    els.modalTags.value = card && card.tags.length ? card.tags.join(', ') : '';

    var cType = card && card.type === 'choice' ? 'choice' : 'qa';
    setModalCardType(cType);
    for (var i = 0; i < 4; i++) {
      els.modalOpts[i].value = card && card.options && card.options[i] ? card.options[i] : '';
    }
    var ansIdx = card && typeof card.answerIndex === 'number' ? card.answerIndex : 0;
    var radio = document.querySelector('input[name="modal-answer-idx"][value="' + ansIdx + '"]');
    if (radio) radio.checked = true;

    els.cardModalError.classList.add('is-hidden');
    els.cardModalError.textContent = '';
    updateCardModalCounters();
    els.cardModalBackdrop.classList.remove('is-hidden');
    els.modalFront.focus();
  }

  function closeCardModal() {
    els.cardModalBackdrop.classList.add('is-hidden');
    state.editingCardId = null;
  }

  function saveCardFromModal() {
    var deckId = els.modalDeck.value || getDefaultTargetDeckId();
    var front = els.modalFront.value.trim();
    var back = els.modalBack.value.trim();
    var hint = els.modalHint.value.trim().slice(0, 120);
    var tags = parseTagInput(els.modalTags.value);
    var goalIdRaw = els.modalGoal.value;
    var goalId = goalIdRaw ? Number(goalIdRaw) : null;
    var goalTitle = '';
    if (goalId) {
      for (var g = 0; g < state.goals.length; g++) {
        if (state.goals[g].id === goalId) {
          goalTitle = String(state.goals[g].title || '').trim();
          break;
        }
      }
    }

    if (!front) {
      els.cardModalError.textContent = '请填写正面问题或题干。';
      els.cardModalError.classList.remove('is-hidden');
      els.modalFront.focus();
      return;
    }
    var choiceRes = readChoiceFormFields(state.modalCardType, els.modalOpts, 'modal-answer-idx');
    if (!choiceRes.ok) {
      els.cardModalError.textContent = choiceRes.error;
      els.cardModalError.classList.remove('is-hidden');
      return;
    }
    if (!back) {
      els.cardModalError.textContent = '请填写背面答案或核心解析。';
      els.cardModalError.classList.remove('is-hidden');
      els.modalBack.focus();
      return;
    }

    if (state.editingCardId) {
      var target = findCardById(state.editingCardId);
      if (target) {
        target.deckId = deckId;
        target.type = state.modalCardType;
        target.front = front.slice(0, 600);
        target.back = back.slice(0, 1600);
        target.options = choiceRes.options;
        target.answerIndex = choiceRes.answerIndex;
        target.hint = hint;
        target.goalId = goalId;
        target.goalTitle = goalTitle;
        target.tags = tags;
        target.userEdited = true;
      }
      closeCardModal();
      rebuildStudyQueue(target ? target.id : null, state.cardDrawn);
      renderAll();
      void persistState();
      showHostToast('已更新闪卡内容', 'success');
    } else {
      var newCard = {
        id: createId('card'),
        deckId: deckId,
        type: state.modalCardType,
        front: front.slice(0, 600),
        back: back.slice(0, 1600),
        options: choiceRes.options,
        answerIndex: choiceRes.answerIndex,
        hint: hint,
        sourceKey: '',
        source: 'custom',
        goalId: goalId,
        goalTitle: goalTitle,
        tags: tags,
        intervalDays: 0,
        reps: 0,
        lapses: 0,
        nextReviewDate: todayDateStr(),
        lastReviewedAt: '',
        createdAt: new Date().toISOString(),
        userEdited: true,
      };
      state.cards.unshift(newCard);
      closeCardModal();
      rebuildStudyQueue(newCard.id, state.cardDrawn);
      renderAll();
      void persistState();
      showHostToast('已新建闪卡并存入「' + getDeckName(deckId) + '」', 'success');
    }
  }

  function resetManualForm() {
    els.manualFront.value = '';
    els.manualBack.value = '';
    els.manualHint.value = '';
    els.manualTags.value = '';
    for (var i = 0; i < 4; i++) {
      els.manualOpts[i].value = '';
    }
    var r0 = document.querySelector('input[name="manual-answer-idx"][value="0"]');
    if (r0) r0.checked = true;
    els.manualError.classList.add('is-hidden');
    updateManualCounters();
  }

  function saveManualFormCard() {
    var deckId = els.manualDeck.value || getDefaultTargetDeckId();
    var front = els.manualFront.value.trim();
    var back = els.manualBack.value.trim();
    var hint = els.manualHint.value.trim().slice(0, 120);
    var tags = parseTagInput(els.manualTags.value);
    var goalIdRaw = els.manualGoal.value;
    var goalId = goalIdRaw ? Number(goalIdRaw) : null;
    var goalTitle = '';
    if (goalId) {
      for (var g = 0; g < state.goals.length; g++) {
        if (state.goals[g].id === goalId) {
          goalTitle = String(state.goals[g].title || '').trim();
          break;
        }
      }
    }

    if (!front) {
      els.manualError.textContent = '请填写正面问题或题干。';
      els.manualError.classList.remove('is-hidden');
      els.manualFront.focus();
      return;
    }
    var choiceRes = readChoiceFormFields(state.manualCardType, els.manualOpts, 'manual-answer-idx');
    if (!choiceRes.ok) {
      els.manualError.textContent = choiceRes.error;
      els.manualError.classList.remove('is-hidden');
      return;
    }
    if (!back) {
      els.manualError.textContent = '请填写背面答案与精简解析。';
      els.manualError.classList.remove('is-hidden');
      els.manualBack.focus();
      return;
    }

    state.cards.unshift({
      id: createId('card'),
      deckId: deckId,
      type: state.manualCardType,
      front: front.slice(0, 600),
      back: back.slice(0, 1600),
      options: choiceRes.options,
      answerIndex: choiceRes.answerIndex,
      hint: hint,
      sourceKey: '',
      source: 'custom',
      goalId: goalId,
      goalTitle: goalTitle,
      tags: tags,
      intervalDays: 0,
      reps: 0,
      lapses: 0,
      nextReviewDate: todayDateStr(),
      lastReviewedAt: '',
      createdAt: new Date().toISOString(),
      userEdited: true,
    });

    resetManualForm();
    rebuildStudyQueue(null, false);
    renderAll();
    void persistState();
    showHostToast('已保存至「' + getDeckName(deckId) + '」，可继续新建下一张', 'success');
    els.manualFront.focus();
  }

  function resetCardProgress(cardId) {
    var card = findCardById(cardId);
    if (!card) return;
    card.intervalDays = 0;
    card.reps = 0;
    card.nextReviewDate = todayDateStr();
    rebuildStudyQueue(null, state.cardDrawn);
    renderAll();
    void persistState();
    showHostToast('已将该卡片重置为今日待复习', 'info');
  }

  function deleteCard(cardId) {
    state.cards = state.cards.filter(function (c) {
      return c.id !== cardId;
    });
    state.confirmDeleteCardId = null;
    rebuildStudyQueue(null, state.cardDrawn);
    renderAll();
    void persistState();
    showHostToast('已删除闪卡', 'info');
  }

  /* --------------------------------------------------------------------------
   * 十、交互事件与键盘快捷键
   * -------------------------------------------------------------------------- */
  function bindEvents() {
    // 顶部主视图切换
    els.tabStudy.addEventListener('click', function () {
      state.view = 'study';
      rebuildStudyQueue(null, state.cardDrawn);
      renderAll();
    });
    els.tabLibrary.addEventListener('click', function () {
      state.view = 'library';
      state.confirmDeleteCardId = null;
      renderAll();
    });
    els.tabStudio.addEventListener('click', function () {
      state.view = 'studio';
      renderAll();
    });

    els.btnQuickNewCard.addEventListener('click', function () {
      openCardModal(null);
    });

    // 卡组架操作
    els.btnNewDeckTop.addEventListener('click', function () {
      openDeckModal(null);
    });
    els.btnNewDeckBottom.addEventListener('click', function () {
      openDeckModal(null);
    });
    els.btnForgeNewDeck.addEventListener('click', function () {
      openDeckModal(null);
    });

    // 抽牌堆与桌台控制
    els.pileScopeGroup.addEventListener('click', function (e) {
      var btn = e.target.closest('.scope-btn');
      if (!btn) return;
      var nextScope = btn.getAttribute('data-scope');
      if (nextScope !== 'due' && nextScope !== 'all') return;
      if (state.studyScope === nextScope) return;
      state.studyScope = nextScope;
      rebuildStudyQueue(null, false);
      renderStudyTabletop();
    });

    els.drawPileBtn.addEventListener('click', function () {
      if (!state.cardDrawn) {
        drawCardFromPile();
      } else if (state.queueIds.length > 1) {
        stepQueue(1);
      } else {
        flipActiveCard();
      }
    });

    els.btnStageDraw.addEventListener('click', drawCardFromPile);
    els.btnPileShuffle.addEventListener('click', shuffleStudyQueue);
    els.btnPileNext.addEventListener('click', function () {
      stepQueue(1);
    });
    els.btnStagePrev.addEventListener('click', function () {
      stepQueue(-1);
    });
    els.btnStageNext.addEventListener('click', function () {
      stepQueue(1);
    });
    els.btnStageEdit.addEventListener('click', function () {
      var card = getCurrentStudyCard();
      if (card) openCardModal(card);
    });

    els.btnPileSwitchAll.addEventListener('click', function () {
      state.studyScope = 'all';
      rebuildStudyQueue(null, false);
      renderStudyTabletop();
    });
    els.btnEmptyShowAll.addEventListener('click', function () {
      state.studyScope = 'all';
      rebuildStudyQueue(null, false);
      renderStudyTabletop();
    });
    els.btnPileGoStudio.addEventListener('click', function () {
      state.view = 'studio';
      state.studioSubtab = 'forge';
      renderAll();
    });
    els.btnEmptyGoForge.addEventListener('click', function () {
      state.view = 'studio';
      state.studioSubtab = 'forge';
      renderAll();
    });
    els.btnEmptyGoSync.addEventListener('click', function () {
      state.view = 'studio';
      state.studioSubtab = 'sync';
      renderAll();
      if (hostConnected && state.syncShortItems.length === 0 && state.syncLongItems.length === 0) {
        fetchAndTriageHostMaterials();
      }
    });
    els.btnEmptyNewCard.addEventListener('click', function () {
      openCardModal(null);
    });

    // 3D 卡面交互
    els.cardFrontFace.addEventListener('click', function () {
      if (!state.flipped) {
        flipActiveCard(true);
      }
    });
    els.btnFlipToBack.addEventListener('click', function (e) {
      e.stopPropagation();
      flipActiveCard(true);
    });
    els.btnFlipToFront.addEventListener('click', function (e) {
      e.stopPropagation();
      flipActiveCard(false);
    });
    els.btnToggleHint.addEventListener('click', function (e) {
      e.stopPropagation();
      state.hintVisible = !state.hintVisible;
      renderStageCard();
    });

    els.ratingButtons.addEventListener('click', function (e) {
      var btn = e.target.closest('.rate-btn');
      if (!btn) return;
      var rating = btn.getAttribute('data-rate');
      if (rating === 'again' || rating === 'hard' || rating === 'good') {
        rateCurrentCard(rating);
      }
    });

    // 卡片库筛选与导出
    els.libDeckFilter.addEventListener('change', function () {
      state.libDeckFilter = els.libDeckFilter.value || ALL_DECKS_ID;
      renderLibraryView();
    });
    els.libTypeGroup.addEventListener('click', function (e) {
      var btn = e.target.closest('.chip');
      if (!btn) return;
      state.libTypeFilter = btn.getAttribute('data-card-type') || 'all';
      var chips = els.libTypeGroup.querySelectorAll('.chip');
      for (var i = 0; i < chips.length; i++) {
        chips[i].classList.toggle(
          'is-active',
          chips[i].getAttribute('data-card-type') === state.libTypeFilter
        );
      }
      renderLibraryView();
    });
    els.libSourceGroup.addEventListener('click', function (e) {
      var btn = e.target.closest('.chip');
      if (!btn) return;
      state.libSourceFilter = btn.getAttribute('data-source') || 'all';
      var chips = els.libSourceGroup.querySelectorAll('.chip');
      for (var i = 0; i < chips.length; i++) {
        chips[i].classList.toggle(
          'is-active',
          chips[i].getAttribute('data-source') === state.libSourceFilter
        );
      }
      renderLibraryView();
    });
    els.libSearch.addEventListener('input', function () {
      state.libSearchQuery = els.libSearch.value || '';
      renderLibraryView();
    });
    els.btnLibExportJson.addEventListener('click', function () {
      var list = getFilteredLibraryCards();
      var label =
        state.libDeckFilter === ALL_DECKS_ID ? '当前筛选闪卡' : getDeckName(state.libDeckFilter);
      exportDeckCardsToClipboard(state.libDeckFilter, list, label);
    });

    // 制卡工坊子标签与双通道动作
    els.subtabForge.addEventListener('click', function () {
      switchStudioSubtab('forge');
      renderPreviewSection();
    });
    els.subtabSync.addEventListener('click', function () {
      switchStudioSubtab('sync');
      renderSyncPanel();
    });
    els.subtabManual.addEventListener('click', function () {
      switchStudioSubtab('manual');
    });

    els.forgeDeckSelect.addEventListener('change', function () {
      renderPreviewSection();
    });
    els.forgeSourceText.addEventListener('input', updateForgeSourceCounter);
    els.btnForgeClearSource.addEventListener('click', function () {
      els.forgeSourceText.value = '';
      updateForgeSourceCounter();
      setForgeFeedback(els.forgeApiStatus, '', '');
    });
    els.btnCopyPrompt.addEventListener('click', copyZeroTokenPromptFromForge);
    els.btnApiGenerate.addEventListener('click', runApiGenerateFlashcards);

    els.btnClearImport.addEventListener('click', function () {
      els.forgeImportText.value = '';
      setForgeFeedback(els.forgeImportFeedback, '', '');
    });
    els.btnParseImport.addEventListener('click', parseImportBoxIntoPreview);
    els.inputPackFile.addEventListener('change', function () {
      var file = els.inputPackFile.files && els.inputPackFile.files[0];
      els.inputPackFile.value = '';
      if (!file) return;
      if (file.size > 1048576) {
        setForgeFeedback(els.forgeImportFeedback, '卡包文件过大（上限 1 MB），请拆分后上传', 'error');
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        els.forgeImportText.value = String(reader.result || '');
        parseImportBoxIntoPreview();
      };
      reader.onerror = function () {
        setForgeFeedback(els.forgeImportFeedback, '读取本地卡包文件失败', 'error');
      };
      reader.readAsText(file, 'UTF-8');
    });

    els.btnPreviewSelectAll.addEventListener('click', function () {
      for (var i = 0; i < state.draftCards.length; i++) state.draftCards[i].checked = true;
      renderPreviewSection();
    });
    els.btnPreviewDeselectAll.addEventListener('click', function () {
      for (var i = 0; i < state.draftCards.length; i++) state.draftCards[i].checked = false;
      renderPreviewSection();
    });
    els.btnPreviewClear.addEventListener('click', function () {
      state.draftCards = [];
      renderPreviewSection();
      renderTelemetry();
    });
    els.btnCommitDrafts.addEventListener('click', commitCheckedDraftCards);

    // 同步分流面板按钮
    els.btnFetchMaterials.addEventListener('click', fetchAndTriageHostMaterials);
    els.btnSyncClearAll.addEventListener('click', clearSyncTriageLists);
    els.btnSyncRestoreIgnored.addEventListener('click', restoreIgnoredSyncItems);
    els.btnSyncSelectShort.addEventListener('click', function () {
      for (var i = 0; i < state.syncShortItems.length; i++) {
        var it = state.syncShortItems[i];
        if (!it.alreadyImported) state.syncSelectedShortKeys[it.key] = true;
      }
      renderSyncPanel();
    });
    els.btnSyncCommitShort.addEventListener('click', commitSelectedShortSyncItems);

    // 工坊手动新建单卡表单
    els.manualTypeSwitch.addEventListener('click', function (e) {
      var btn = e.target.closest('.scope-btn');
      if (!btn) return;
      setManualCardType(btn.getAttribute('data-card-type'));
    });
    els.manualFront.addEventListener('input', updateManualCounters);
    els.manualBack.addEventListener('input', updateManualCounters);
    els.btnManualReset.addEventListener('click', resetManualForm);
    els.btnManualSave.addEventListener('click', saveManualFormCard);

    // 弹窗 1：单卡
    els.modalTypeSwitch.addEventListener('click', function (e) {
      var btn = e.target.closest('.scope-btn');
      if (!btn) return;
      setModalCardType(btn.getAttribute('data-card-type'));
    });
    els.btnCardModalClose.addEventListener('click', closeCardModal);
    els.btnCardModalCancel.addEventListener('click', closeCardModal);
    els.btnCardModalSave.addEventListener('click', saveCardFromModal);
    els.modalFront.addEventListener('input', updateCardModalCounters);
    els.modalBack.addEventListener('input', updateCardModalCounters);
    els.cardModalBackdrop.addEventListener('click', function (e) {
      if (e.target === els.cardModalBackdrop) closeCardModal();
    });

    // 弹窗 2：卡组新建/重命名
    els.btnDeckModalClose.addEventListener('click', closeDeckModal);
    els.btnDeckModalCancel.addEventListener('click', closeDeckModal);
    els.btnDeckModalSave.addEventListener('click', saveDeckFromModal);
    els.deckNamePresets.addEventListener('click', function (e) {
      var chip = e.target.closest('.chip');
      if (!chip) return;
      els.deckNameInput.value = chip.getAttribute('data-preset') || '';
      els.deckNameInput.focus();
    });
    els.deckModalBackdrop.addEventListener('click', function (e) {
      if (e.target === els.deckModalBackdrop) closeDeckModal();
    });

    // 弹窗 3：卡组删除
    els.btnDeckDeleteClose.addEventListener('click', closeDeckDeleteModal);
    els.btnDeckDeleteCancel.addEventListener('click', closeDeckDeleteModal);
    els.btnDeckDeleteConfirm.addEventListener('click', confirmDeleteDeck);
    els.deckDeleteBackdrop.addEventListener('click', function (e) {
      if (e.target === els.deckDeleteBackdrop) closeDeckDeleteModal();
    });
    els.deckDeleteStrategy.addEventListener('change', function (e) {
      if (e.target && e.target.name === 'deck-delete-mode') {
        els.deckDeleteTarget.disabled = e.target.value !== 'move';
      }
    });

    // 全局键盘快捷键
    window.addEventListener('keydown', function (e) {
      var cardModalOpen = !els.cardModalBackdrop.classList.contains('is-hidden');
      var deckModalOpen = !els.deckModalBackdrop.classList.contains('is-hidden');
      var delModalOpen = !els.deckDeleteBackdrop.classList.contains('is-hidden');

      if (cardModalOpen) {
        if (e.key === 'Escape') closeCardModal();
        else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          saveCardFromModal();
        }
        return;
      }
      if (deckModalOpen) {
        if (e.key === 'Escape') closeDeckModal();
        else if (e.key === 'Enter' && document.activeElement === els.deckNameInput) {
          e.preventDefault();
          saveDeckFromModal();
        }
        return;
      }
      if (delModalOpen) {
        if (e.key === 'Escape') closeDeckDeleteModal();
        return;
      }

      var tag = document.activeElement ? document.activeElement.tagName : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (state.view !== 'study') return;

      var card = getCurrentStudyCard();
      if (!card) return;

      if (e.code === 'Space' || e.key === ' ') {
        e.preventDefault();
        if (!state.cardDrawn) {
          drawCardFromPile();
        } else {
          flipActiveCard();
        }
        return;
      }

      if (!state.cardDrawn) return;

      if (!state.flipped) {
        var upper = String(e.key || '').toUpperCase();
        var optIdx = OPTION_LETTERS.indexOf(upper);
        if (optIdx >= 0 && card.type === 'choice' && optIdx < card.options.length) {
          e.preventDefault();
          selectChoiceOption(optIdx);
          return;
        }
        if (upper === 'H' && card.hint) {
          e.preventDefault();
          state.hintVisible = !state.hintVisible;
          renderStageCard();
          return;
        }
      } else {
        if (e.key === '1') {
          e.preventDefault();
          rateCurrentCard('again');
          return;
        }
        if (e.key === '2') {
          e.preventDefault();
          rateCurrentCard('hard');
          return;
        }
        if (e.key === '3') {
          e.preventDefault();
          rateCurrentCard('good');
          return;
        }
      }

      if (e.key === 'ArrowRight' && state.queueIds.length > 1) {
        e.preventDefault();
        stepQueue(1);
      } else if (e.key === 'ArrowLeft' && state.queueIds.length > 1) {
        e.preventDefault();
        stepQueue(-1);
      }
    });
  }

  /* --------------------------------------------------------------------------
   * 十一、初始化握手与数据恢复
   * -------------------------------------------------------------------------- */
  function bootstrap() {
    bindEvents();

    if (window.parent === window) {
      els.standaloneBanner.classList.remove('is-hidden');
      hydrateAndMigrateStorage({});
      rebuildStudyQueue(null, false);
      renderAll();
      return;
    }

    callHost('ready')
      .then(function (readyData) {
        hostConnected = true;
        applyThemePayload(readyData);
        return Promise.all([
          callHost('storage.get').catch(function () {
            return {};
          }),
          callHost('goals.list').catch(function () {
            return [];
          }),
        ]);
      })
      .then(function (loaded) {
        var stored = loaded[0] && typeof loaded[0] === 'object' ? loaded[0] : {};
        var goals = Array.isArray(loaded[1]) ? loaded[1] : [];

        state.goals = goals;
        var migrated = hydrateAndMigrateStorage(stored);
        rebuildStudyQueue(null, false);
        renderAll();

        if (migrated) {
          void persistState();
          showHostToast(
            '已为你无损升级至闪卡 2.0，原有 ' + state.cards.length + ' 张闪卡与进度已完整保留',
            'success'
          );
        }
      })
      .catch(function () {
        els.standaloneBanner.classList.remove('is-hidden');
        hydrateAndMigrateStorage({});
        rebuildStudyQueue(null, false);
        renderAll();
      });
  }

  bootstrap();
})();
