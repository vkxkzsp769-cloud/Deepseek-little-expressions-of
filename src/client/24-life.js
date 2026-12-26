/* ============================================================================
 * 24-life.js — 拟人化层：让球「活」起来的节奏、动作与视线。
 *
 * 三件事：
 *   1. 心跳：节拍不固定——偶尔来个连拍（像深呼吸两下），偶尔停久一点发呆；
 *   2. 动作：自旋 / 弹跳 / 撒花 / 甩头 / 眨眼，参数每次都不一样（可重可轻）；
 *   3. 视线：用户敲字时扭头看向输入框，敲完看回来；没人理时自己瞟一眼。
 * 所有动作都走引擎公开 API（setEmotion/spin/burst/bounce/setGaze），
 * 不碰引擎内部状态。
 * ========================================================================== */

/* 工作状态表情：跑任务时来回换。比 0.2.x 多加 36 联网加载 / 30 思考中，
 * 让长任务不只是在“处理中/检索/接收/复述”四个脸之间来回切。 */
var LIFE_WORK_EMOTIONS = ["32", "40", "31", "37", "36", "30"];

/**
 * 本轮该挑哪个工作表情。
 *
 * 关键改动：把「AI 判断出的心情」也放进池子里，并且给两倍权重。
 * 否则会出现这种情况——AI 明明判断出用户很生气（21），但任务一跑就是几分钟，
 * running 分支只认工作表情，用户在整个任务期间一张「生气脸」都看不到，
 * 于是「AI 调用的表情很少」。这里让 AI 的结果渗透进工作动画。
 */
function pickWorkEmotion() {
  var pool = LIFE_WORK_EMOTIONS.slice();
  var brain = uiStore.get().brain;
  var id = brain && brain.id;
  /* AI 有结果时：两倍权重塞进池子，约 1/3 的节拍会显示 AI 的心情 */
  if (id && LIFE_WORK_EMOTIONS.indexOf(id) < 0) {
    pool.push(id);
    pool.push(id);
  }
  return pick(pool);
}
var LIFE_FLASH_EMOTIONS = ["13", "16", "14", "10", "11", "19", "20", "21", "17", "12", "18"];
var LIFE_EAGER_EMOTIONS = ["07", "19", "33", "01", "05", "10", "36"];

/* 空闲时的表情池：按「情绪反应 60% / 生命周期 25% / 代理状态 15%」混着挑，
 * 不再让球在没事干的时候只剩待机/睡眠两张脸。 */
var LIFE_IDLE_EMOTION_GROUPS = [
  ["10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21"],
  ["01", "03", "04", "05", "07", "06"],
  ["30", "31", "33", "35", "36", "37", "38", "39", "41"]
];

/* 最近出现过的表情（跨工作/空闲共用），挑新表情时避开，减少“老是那几张脸”。 */
var LIFE_RECENT_IDS = [];
var LIFE_RECENT_MAX = 5;

/* 多久没人理（输入/点击/对话/心情/配置变化）之后，停止闲时小动作，
 * 把「自动犯困」交还给引擎的待机/睡眠。 */
var LIFE_IDLE_GRACE_MS = 45000;
var LIFE_ACTIVITY = { at: 0 };

function lifeNoteActivity() {
  LIFE_ACTIVITY.at = Date.now();
}

function lifeRemember(id) {
  if (!id) return;
  if (LIFE_RECENT_IDS[LIFE_RECENT_IDS.length - 1] !== id) LIFE_RECENT_IDS.push(id);
  while (LIFE_RECENT_IDS.length > LIFE_RECENT_MAX) LIFE_RECENT_IDS.shift();
}

/** 从池子里挑一个最近没出现过的；池子太小就退回整个池子。 */
function lifePickDistinct(pool) {
  var avoid = LIFE_RECENT_IDS.slice();
  var cur = uiStore.get().live;
  if (cur && avoid.indexOf(cur) < 0) avoid.push(cur);
  var candidates = [];
  for (var i = 0; i < pool.length; i++) {
    if (avoid.indexOf(pool[i]) < 0) candidates.push(pool[i]);
  }
  if (!candidates.length) candidates = pool.slice();
  return pick(candidates);
}

function lifePickIdleEmotion() {
  var r = Math.random();
  var pool = r < 0.6
    ? LIFE_IDLE_EMOTION_GROUPS[0]
    : r < 0.85 ? LIFE_IDLE_EMOTION_GROUPS[1] : LIFE_IDLE_EMOTION_GROUPS[2];
  return lifePickDistinct(pool);
}

/** 闲时小动作结束后要回到的底色：AI 心情（开着且有结果）-> 用户手选的表情。 */
function lifeBaseEmotion() {
  var ui = uiStore.get();
  var cfg = ui.cfg || {};
  if (cfg.brain === true && ui.brain && ui.brain.id) return ui.brain.id;
  return cfg.emotion || "02";
}

/* 节拍：轻/重两档 + 偶发连拍，避免机械的等间隔 */
var BEAT_LIGHT_MS = 3200;
var BEAT_HEAVY_MS = 9500;
var BEAT_IDLE_MS = 15000;

/* 用户敲字 → 球的视线先转过去看一眼 */
var COMPOSER_BLOCK_SELECTOR = [
  "textarea",
  "[contenteditable='true']",
  "[role='textbox']",
  ".cm-content",
  ".ProseMirror"
].join(",");

var composerCache = { el: null, at: 0 };

/** 找「用户正在打字的那个框」：优先取当前聚焦的可编辑元素，退而求其次取最大的编辑区。 */
function findComposer() {
  if (typeof document === "undefined") return null;
  var now = Date.now();
  var active = document.activeElement;
  if (active && active.closest && active.closest(COMPOSER_BLOCK_SELECTOR)) return active;
  if (composerCache.el && now - composerCache.at < 5000 && composerCache.el.isConnected) {
    return composerCache.el;
  }
  var nodes = document.querySelectorAll(COMPOSER_BLOCK_SELECTOR);
  var best = null;
  var bestArea = 0;
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var rect = node.getBoundingClientRect();
    var area = rect.width * rect.height;
    if (area > bestArea) { bestArea = area; best = node; }
  }
  composerCache = { el: best, at: now };
  return best;
}

function rectOf(target) {
  if (!target) return null;
  if (target.current) target = target.current;          /* React ref */
  if (!target.getBoundingClientRect) return null;
  var rect = target.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  return rect;
}

/* ============================== 视线 ============================== */

/**
 * 把视线对准某个矩形（引擎的 setGaze 取值范围 -1..1，2 - 3 对应 45° 左右的偏移）。
 * 返回是否成功设置。
 */
/** 由「球」和「目标」两个矩形算出注视方向（-1..1）。纯函数，便于单测。 */
function gazeVector(self, rect) {
  if (!self || !rect) return null;
  var nx = (rect.left + rect.width / 2 - (self.left + self.width / 2)) / ((self.width || 1) * 1.4);
  /* 垂直方向只往下看：输入框几乎总在球下方或同一水平线，对称缩放会算出负值
   * 把眼睛往上抬，看起来像在看天花板。 */
  var ny = (rect.top + rect.height / 2 - (self.top + self.height / 2)) / ((self.height || 1) * 1.4);
  return { x: clampNum(nx, -1, 1), y: clampNum(Math.max(0, ny), 0, 1) };
}

function gazeAt(fromRef, target) {
  var host = fromRef && fromRef.current;
  var ball = host && host.__dfbEngine;
  if (!ball || !ball.setGaze) return false;
  var vec = gazeVector(rectOf(host), rectOf(target));
  if (!vec) return false;
  ball.setGaze(vec.x, vec.y);
  return true;
}

/**
 * 敲字时看输入框：先扭头看一眼（像个被打断又注意到你的小宠物），
 * 敲完 / 停手后看回鼠标（清掉注视，交还给鼠标跟随）。
 */
function createComposerWatcher(hostRef) {
  var peekTimer = 0;
  var returnTimer = 0;
  var bound = null;

  function onInput(e) {
    var target = e && e.target;
    if (!target || !target.closest || !target.closest(COMPOSER_BLOCK_SELECTOR)) return;
    if (!peekTimer) {
      /* 只在该轮敲字开始时看一眼，不是每敲一个字都动 */
      if (gazeAt(hostRef, target)) {
        peekTimer = setTimeout(function () {
          peekTimer = 0;
          var host = hostRef.current;
          var ball = host && host.__dfbEngine;
          if (ball && ball.clearGaze) ball.clearGaze();
        }, 1100);
      }
    }
    if (returnTimer) clearTimeout(returnTimer);
    returnTimer = setTimeout(function () {
      returnTimer = 0;
      var host = hostRef.current;
      var ball = host && host.__dfbEngine;
      if (ball && ball.clearGaze) ball.clearGaze();
    }, 2500);
  }

  return {
    start: function () {
      document.addEventListener("input", onInput, true);
      bound = document.activeElement;
      return function () {
        document.removeEventListener("input", onInput, true);
        if (peekTimer) clearTimeout(peekTimer);
        if (returnTimer) clearTimeout(returnTimer);
        peekTimer = 0;
        returnTimer = 0;
        bound = null;
      };
    }
  };
}

/* ============================== 心跳与动作 ============================== */

/** 跑任务时的动作权重：让换表情/闪表情占大多数，动作类穿插，别一直同一张脸。 */
var WORK_ACTIONS = [
  "work", "work", "work", "work", "work",
  "flash", "flash", "eager", "eager", "shy",
  "bounce", "spin", "burst", "gaze"
];

/** 空闲时的动作权重：多数是“换个表情待一会儿”，偶尔连换两下或做个动作。 */
var IDLE_ACTIONS = [
  "emote", "emote", "emote", "emote", "emote", "emote",
  "flash", "flash", "eager",
  "bounce", "spin", "burst", "gaze"
];

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function randomBetween(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

/**
 * 跑任务期间的「生命循环」：不规则心跳 + 参数随机的动作。
 * 返回 { tick, stop }；tick 供构建机测试直接驱动。
 */
function startLifeLoop(hostRef, isRunning) {
  var timer = 0;
  var flashTimer = 0;
  var stopped = false;
  var beats = 0;

  function engine() {
    var el = hostRef && hostRef.current;
    var ball = el && el.__dfbEngine;
    return ball && ball.setEmotion ? ball : null;
  }

  function cfgNow() {
    return currentCfg() || {};
  }

  function alive() {
    return !stopped && cfgNow().anim !== false;
  }

  /** 跑任务模式：会话在跑且「自动工作状态」没被用户关掉。 */
  function workMode() {
    return alive() && isRunning() && cfgNow().auto !== false;
  }

  /** 空闲但还醒着：关掉自动犯困就一直是醒的；否则只在最近有过真实活动时活跃。 */
  function idleAwake() {
    var cfg = cfgNow();
    if (cfg.idle === false) return true;
    return Date.now() - LIFE_ACTIVITY.at < LIFE_IDLE_GRACE_MS;
  }

  /** 下一次心跳间隔：工作/空闲两套节奏，都带随机与偶发长停顿。 */
  function nextBeat(work) {
    beats++;
    if (work) {
      if (beats % 9 === 0) return BEAT_IDLE_MS + randomBetween(0, 6000);
      if (Math.random() < 0.24) return randomBetween(1800, 3200);   /* 连拍 */
      return randomBetween(BEAT_LIGHT_MS, BEAT_HEAVY_MS);
    }
    if (beats % 11 === 0) return randomBetween(12000, 18000);
    if (Math.random() < 0.4) return randomBetween(2500, 4500);
    return randomBetween(4000, 8000);
  }

  function setMood(id) {
    lifeRemember(id);
    uiStore.set({ taskMood: id });
    var ball = engine();
    if (ball) {
      ball.setEmotion(id);
      if (ball.resetIdle) ball.resetIdle();
    }
  }

  /** 闲时表情只短暂借用引擎，不写 taskMood / mood，不覆盖用户设置。 */
  function setAmbient(id) {
    lifeRemember(id);
    var ball = engine();
    if (!ball || !ball.setEmotion) return;
    ball.setEmotion(id);
    if (ball.resetIdle) ball.resetIdle();
  }

  /** 闲时表情结束后回到 AI 心情（若开着）或用户手选的表情。 */
  function restoreBase() {
    if (!alive() || workMode()) return;
    var ball = engine();
    if (!ball || !ball.setEmotion) return;
    var base = lifeBaseEmotion();
    if (!base) return;
    lifeRemember(base);
    ball.setEmotion(base);
    if (ball.resetIdle) ball.resetIdle();
  }

  function hold(ms) {
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(function () {
      flashTimer = 0;
      restoreBase();
    }, ms);
  }

  function act(action) {
    var ball = engine();
    if (!ball) return;
    if (action === "work") {
      var work = pickWorkEmotion();
      if (work !== uiStore.get().taskMood) setMood(work);
    } else if (action === "flash") {
      /* 闪一下情绪再回来：节奏 1.6-2.6 秒，长短随机 */
      setMood(pick(LIFE_FLASH_EMOTIONS));
      if (flashTimer) clearTimeout(flashTimer);
      flashTimer = setTimeout(function () {
        flashTimer = 0;
        if (!workMode()) return;
        setMood(pickWorkEmotion());
      }, randomBetween(1600, 2600));
    } else if (action === "eager") {
      /* 兴致上来：连换两次，像“我来我来” */
      setMood(pick(LIFE_EAGER_EMOTIONS));
      if (flashTimer) clearTimeout(flashTimer);
      flashTimer = setTimeout(function () {
        flashTimer = 0;
        if (!workMode()) return;
        setMood(pickWorkEmotion());
      }, randomBetween(900, 1500));
    } else if (action === "shy") {
      setMood("14");
      if (flashTimer) clearTimeout(flashTimer);
      flashTimer = setTimeout(function () {
        flashTimer = 0;
        if (!workMode()) return;
        setMood(pickWorkEmotion());
      }, randomBetween(1200, 2000));
    } else if (action === "bounce") {
      /* 轻弹 / 重弹：连续弹两下也有 */
      if (ball.bounce) {
        ball.bounce();
        if (Math.random() < 0.35) setTimeout(function () { if (alive() && ball.bounce) ball.bounce(); }, randomBetween(260, 420));
      }
    } else if (action === "spin") {
      if (ball.spin) ball.spin(Math.random() < 0.25 ? 2 : 1);
    } else if (action === "burst") {
      if (ball.burst) ball.burst(Math.random() < 0.3 ? 16 : 8);
    } else if (action === "gaze") {
      /* 自己瞟一眼别处：输入框 → 右边 → 回正 */
      var composer = findComposer();
      var ok = composer ? gazeAt(hostRef, composer) : false;
      if (!ok) {
        var ball2 = engine();
        if (ball2 && ball2.setGaze) ball2.setGaze(randomBetween(-0.8, 0.8), randomBetween(-0.5, 0.2));
      }
      setTimeout(function () {
        if (!alive()) return;
        var b = engine();
        if (b && b.clearGaze) b.clearGaze();
      }, randomBetween(700, 1400));
    }
  }

  /** 空闲时的动作：换表情待几秒、闪一下、连换两下，或者只是做个动作。 */
  function actAmbient(action) {
    var ball = engine();
    if (!ball) return;
    if (action === "emote") {
      setAmbient(lifePickIdleEmotion());
      hold(randomBetween(1800, 3400));
    } else if (action === "flash") {
      setAmbient(lifePickIdleEmotion());
      hold(randomBetween(1100, 1900));
    } else if (action === "eager") {
      setAmbient(lifePickIdleEmotion());
      if (flashTimer) clearTimeout(flashTimer);
      flashTimer = setTimeout(function () {
        flashTimer = 0;
        if (!alive() || workMode()) return;
        setAmbient(lifePickIdleEmotion());
        hold(randomBetween(1500, 2600));
      }, randomBetween(800, 1300));
    } else {
      act(action);          /* bounce / spin / burst / gaze */
    }
  }

  /** 一次心跳；只有关掉小动作就什么都不做（测试也可能直接调它）。 */
  function tick() {
    timer = 0;
    if (!alive()) { schedule(); return; }
    if (workMode()) {
      act(pick(WORK_ACTIONS));
      var ball = engine();
      if (ball && ball.resetIdle) ball.resetIdle();
    } else if (idleAwake()) {
      actAmbient(pick(IDLE_ACTIONS));
      var b2 = engine();
      if (b2 && b2.resetIdle) b2.resetIdle();
    }
    /* 不醒着（自动犯困生效且一段时间没人理）时什么都不做，让引擎自己待机/睡着 */
    schedule();
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(tick, nextBeat(workMode()));
  }

  /* 真实活动（不是我们自己的表情动画）才刷新「醒着」计时：
   * 用户输入/点击、会话跑动、新消息、AI 心情、说话、改配置。 */
  lifeNoteActivity();
  var lastSnap = uiStore.get();
  var unsubStore = uiStore.subscribe(function () {
    var next = uiStore.get();
    if (next.running !== lastSnap.running || next.brain !== lastSnap.brain || next.say !== lastSnap.say
      || next.pending !== lastSnap.pending || next.mood !== lastSnap.mood || next.model !== lastSnap.model
      || next.cfg !== lastSnap.cfg) {
      lifeNoteActivity();
    }
    lastSnap = next;
  });
  function onActivity() { lifeNoteActivity(); }
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("input", onActivity, true);
    document.addEventListener("pointerdown", onActivity, true);
    document.addEventListener("keydown", onActivity, true);
  }

  schedule();

  var stop = function () {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = 0; }
    if (flashTimer) { clearTimeout(flashTimer); flashTimer = 0; }
    try { unsubStore(); } catch (err) { /* ignore */ }
    if (typeof document !== "undefined" && document.removeEventListener) {
      document.removeEventListener("input", onActivity, true);
      document.removeEventListener("pointerdown", onActivity, true);
      document.removeEventListener("keydown", onActivity, true);
    }
  };
  stop.tick = tick;
  return stop;
}

/**
 * 任务刚结束的「松一口气」：给一个情绪化的收尾表情，再交回给大脑/待机。
 * 只是短暂一帧过渡，不改用户配置。
 */
function easeOut(hostRef, emotionId) {
  var el = hostRef && hostRef.current;
  var ball = el && el.__dfbEngine;
  if (!ball || !ball.setEmotion) return;
  ball.setEmotion(emotionId);
  if (ball.bounce) ball.bounce();
}
