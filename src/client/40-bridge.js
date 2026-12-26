/* ============================================================================
 * 40-bridge.js — dsh-ball-browser 悬浮窗桥（docs/INTERFACES.md v1 + 修订 A）
 *
 * 运行在 dsh-ball-browser 的「主 WebView」里时，App 会注入
 * window.DshBallApp.post(jsonString)。本文件把表情球的当前状态按照
 * BallState 信封推给 App，App 再转给安卓悬浮窗（球窗 + 气泡窗）。
 *
 * 数据流：
 *   页面 / 插件  --DshBallApp.post({type:'state', state})-->  App Bridge
 *   App Bridge  --window.__dshBallApp.host(json)----------->  本文件
 *   App Bridge  --window.__dshBallApp.cmd(json)------------>  本文件
 *
 * 普通浏览器里没有 window.DshBallApp：整段桥静默不启动，不轮询、不改页面。
 * 任何一步失败都吞掉，绝不影响 dsh 本体和页面里的球。
 * ========================================================================== */

var BALL_BRIDGE_PATH = "/dsh-ball-bridge";
var BALL_BRIDGE_HEARTBEAT_MS = 5000;   /* 无变化时最多 1 条 / 5 秒心跳 */
var BALL_BRIDGE_PUSH_GAP_MS = 120;     /* 变化即时推，但同一阵抖动里合并一下 */
var BALL_BRIDGE_CLASS = "dfb-bridge-host"; /* 挂在 <html> 上：隐藏页面内重复的球/气泡 */

/** 让 App 的悬浮窗接管显示（隐藏页面里的球）；overlay 关了再把页面球放出来。 */
function setBallBridgeHidden(hidden) {
  try {
    if (typeof document === "undefined" || !document.documentElement) return;
    if (hidden) document.documentElement.classList.add(BALL_BRIDGE_CLASS);
    else document.documentElement.classList.remove(BALL_BRIDGE_CLASS);
  } catch (err) { /* ignore */ }
}

/** 在引擎的 32 个表情表里找名字（找不到就空串）。 */
function ballBridgeEmotionName(id) {
  try {
    var found = findEmotion(emotionList(Util.Engine), id);
    return found ? found.name : "";
  } catch (err) {
    return "";
  }
}

/** 拍一张当前 BallState（见 docs/INTERFACES.md 第 1 节）。 */
function ballBridgeSnapshot() {
  var ui = uiStore.get() || {};
  var cfg = ui.cfg || {};
  var live = ui.live || ui.mood || cfg.emotion || "";
  var brain = ui.brain || {};
  var say = ui.say || null;

  var bubble = null;
  if (say && say.text) {
    bubble = {
      text: String(say.text),
      source: String(say.source || "local"),
      mood: String(say.mood || ""),
      /* App 用 seq 判断「这是一句新话」；say.at 是每句话的唯一时间戳 */
      seq: typeof say.at === "number" ? say.at : 0
    };
  }

  var pricing = null;
  try {
    var p = pricingState();
    if (p && p.tier) {
      pricing = {
        tier: String(p.tier),
        hhmm: String(p.hhmm || ""),
        label: p.tier === "peak" ? "高峰" : "空闲"
      };
    }
  } catch (err) { /* 时段信息缺失不影响推送表情 */ }

  return {
    v: 1,
    ts: Date.now(),
    src: "web",
    emotion: String(live || ""),
    emotionName: ballBridgeEmotionName(live),
    running: ui.running === true,
    mood: brain.id ? String(brain.id) : "",
    taskMood: ui.running !== true ? "" : (ui.taskMood ? String(ui.taskMood) : ""),
    reason: brain.reason ? String(brain.reason).slice(0, 60) : "",
    bubble: bubble,
    pricing: pricing,
    cfg: {
      size: normSize(cfg.size),
      /* 插件内部叫 ink/cream，App 的 settings 只认 dark/cream（见 OverlayService.overlayTheme） */
      theme: cfg.theme === "cream" ? "cream" : "dark",
      gaze: cfg.gaze !== false,
      bubble: cfg.bubble !== false
    }
  };
}

/** 去掉 ts 后的指纹：用来判断「状态有没有真的变」。 */
function ballBridgeFingerprint(state) {
  try {
    return JSON.stringify({
      emotion: state.emotion,
      running: state.running,
      mood: state.mood,
      taskMood: state.taskMood,
      reason: state.reason,
      bubble: state.bubble,
      pricing: state.pricing,
      cfg: state.cfg
    });
  } catch (err) {
    return "";
  }
}

/**
 * 启动桥。只有 window.DshBallApp 存在时才启动；启动失败静默返回 null。
 * @returns {Function|null} 停止函数（插件卸载时调用）
 */
function startBallBridge() {
  if (typeof window === "undefined") return null;
  var app = window.DshBallApp;
  if (!app || typeof app.post !== "function") return null;
  /* 已经有一份桥在跑（插件重复 apply）就不要再叠一层 */
  if (window.__dshBallApp && window.__dshBallApp.__dshFloatBall === true) return null;

  var stopped = false;
  var lastFingerprint = "";
  var lastPushAt = 0;
  var pushTimer = 0;
  var heartbeatTimer = 0;
  /* 默认按「App 的悬浮窗已接管」处理：页面里的球先藏起来，避免和系统悬浮窗
   * 出现两颗球、两个气泡。只有 App 明确说 overlay 关了，才把页面球放回来。 */
  var hiddenForApp = !(window.__dshBallAppHost && window.__dshBallAppHost.overlay === false);
  setBallBridgeHidden(hiddenForApp);

  function postToApp(payload) {
    if (stopped) return;
    try {
      app.post(JSON.stringify(payload));
    } catch (err) { /* App 的桥坏了也不影响页面 */ }
  }

  function hello() {
    postToApp({
      type: "hello",
      plugin: BALL_PKG,
      version: (module && module.exports && module.exports.version) || ""
    });
  }

  /** 把状态再存一份到宿主（App 后台轮询 /dsh-ball-bridge/status 兜底用）。 */
  function saveStateToHost(state) {
    try {
      if (typeof window.fetch !== "function") return;
      window.fetch(BALL_BRIDGE_PATH + "/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ state: state })
      }).catch(function () { /* 宿主没装路由 / 网络抖动：忽略 */ });
    } catch (err) { /* ignore */ }
  }

  function pushNow(force) {
    if (stopped) return;
    var state = ballBridgeSnapshot();
    var fp = ballBridgeFingerprint(state);
    if (!force && fp === lastFingerprint) return;
    var now = Date.now();
    if (!force && now - lastPushAt < BALL_BRIDGE_PUSH_GAP_MS) {
      schedule();
      return;
    }
    lastFingerprint = fp;
    lastPushAt = now;
    postToApp({ type: "state", state: state });
    saveStateToHost(state);
  }

  function schedule() {
    if (stopped || pushTimer) return;
    var wait = Math.max(0, BALL_BRIDGE_PUSH_GAP_MS - (Date.now() - lastPushAt));
    pushTimer = setTimeout(function () {
      pushTimer = 0;
      pushNow(false);
    }, wait);
  }

  /* App -> 页面：window.__dshBallApp.host(json) / .cmd(json) */
  window.__dshBallApp = {
    __dshFloatBall: true,
    host: function (json) {
      try {
        var info = typeof json === "string" ? JSON.parse(json) : json;
        if (!info || typeof info !== "object") return null;
        /* 页面 onPageFinished 时 App 会先把 pluginSeen 复位成 false 再推 host。
         * 这时补发一次 hello，让 App 重新认领插件；App 收到 hello 后回推的
         * host 里 pluginSeen 已是 true，不会再次触发 hello，所以不会循环。 */
        if (info.pluginSeen === false) hello();
        /* App 的 host 里带 overlay 开关：悬浮窗开了就藏页面球，关了就把页面球放回来 */
        if (typeof info.overlay === "boolean") {
          hiddenForApp = info.overlay;
          setBallBridgeHidden(hiddenForApp);
        }
        /* App 主动联系（回前台 / 点悬浮球）：算一次“有人理”，闲时小动作继续 */
        if (typeof lifeNoteActivity === "function") lifeNoteActivity();
        /* App 刚连上 / 页面回前台：补推一次当前状态。
         * 这里**不能**再回 hello，否则会 hello -> host -> hello 无限循环。 */
        pushNow(true);
        return true;
      } catch (err) {
        return false;
      }
    },
    cmd: function (json) {
      try {
        var c = typeof json === "string" ? JSON.parse(json) : json;
        if (!c || typeof c !== "object") return false;
        if (typeof lifeNoteActivity === "function") lifeNoteActivity();
        var name = typeof c.name === "string" ? c.name : "";
        if (name === "say") {
          var ui = uiStore.get() || {};
          var mood = String(ui.live || ui.mood || (ui.cfg && ui.cfg.emotion) || "02");
          var text = typeof c.text === "string" ? c.text : "";
          if (text) {
            if (FloatBallActions && typeof FloatBallActions.sayText === "function") {
              FloatBallActions.sayText(mood, text, "app");
            }
          } else if (FloatBallActions && typeof FloatBallActions.sayFor === "function") {
            FloatBallActions.sayFor(mood);
          }
          return true;
        }
        return false;
      } catch (err) {
        return false;
      }
    }
  };

  var unsubscribe = uiStore.subscribe(schedule);
  heartbeatTimer = setInterval(function () { pushNow(true); }, BALL_BRIDGE_HEARTBEAT_MS);

  hello();
  pushNow(true);

  return function stopBallBridge() {
    if (stopped) return;
    stopped = true;
    try { unsubscribe(); } catch (err) { /* ignore */ }
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = 0; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = 0; }
    if (window.__dshBallApp && window.__dshBallApp.__dshFloatBall === true) {
      try { delete window.__dshBallApp; } catch (err) { window.__dshBallApp = undefined; }
    }
    setBallBridgeHidden(false);
    try { if (typeof app.bye === "function") app.bye(); } catch (err) { /* ignore */ }
  };
}
