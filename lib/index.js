import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * dsh-client-ui-float-ball — host half（宿主半）。
 *
 * 浏览器半把悬浮球的配置写到 $DSH_HOME/float-ball.json（用户级），
 * 宿主半只提供一个通用的 Connection RPC 通道：
 *
 *   POST /float-ball-rpc/float-ball/config
 *     payload: {}                     -> { ok: true, value: { config } }
 *     payload: { config: {...} }      -> 规范化后写入文件，回 { ok: true, value: { config } }
 *   POST /float-ball-rpc/float-ball/reset
 *     payload: {}                     -> 删除配置文件，回 { ok: true, value: { config: null } }
 *   POST /float-ball-rpc/float-ball/pricing
 *     payload: { model? }
 *       -> 当前时段与价格表 { ok: true, value: { tier, hhmm, pricing, source } }
 *   POST /float-ball-rpc/float-ball/say
 *     payload: { mood, moodName, reason?, user?, assistant?, recent? }
 *       -> 让模型说一句符合当前心情的短句，回 { ok: true, value: { text } }
 *   POST /float-ball-rpc/float-ball/mood
 *     payload: { user, assistant, emotions:[{id,name}], provider?, model? }
 *       -> 用已配置的模型挑一个表情，回 { ok: true, value: { id, reason } }
 *     （模型路由留空时取 agentDefaultModel；用 ctx.get 动态取服务，缺失即返回不可用）
 *
 * 设计取舍：
 *   - 使用独立通道 `/float-ball-rpc`，不与其他插件抢占共享的 `/rpc` 通道；
 *   - 零运行时依赖，只 import node 内建模块，因此从任意挂载位置都能加载；
 *   - 宿主不可用（通道未挂载 / 请求失败）时浏览器半自动回退 localStorage，
 *     所以这里的所有失败都对用户体验无损。
 */
export const name = 'dsh-client-ui-float-ball';

/** 只需要 connection：通道注册会借用它内部的 webServer。 */
export const inject = ['connection'];

/* ============================ RPC 通道 ============================ */

const RPC_PATH = '/float-ball-rpc';
const MAX_BODY_BYTES = 64 * 1024;

/* ==================== 安卓悬浮窗桥（dsh-ball-browser） ====================
 * 契约见 dsh-ball-browser 仓库的 docs/INTERFACES.md 第 6 节：
 *   POST /dsh-ball-bridge/status -> { ok:true, value:{ state } }
 *   state 为最近一次页面推上来的 BallState，没有则 null。
 * 页面推状态走 POST /dsh-ball-bridge/state（本插件客户端 40-bridge.js 使用）；
 * App 后台兜底轮询走 /status。两条都复用 connection.admit 鉴权。
 */
const BALL_BRIDGE_PATH = '/dsh-ball-bridge';

/** 最近一次客户端推上来的 BallState（只在内存里，插件重载即清空）。 */
let lastBallBridgeState = null;

/** /dsh-ball-bridge 下的端点：只有 status / state，其余一律 404。 */
function ballBridgeEndpoint(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl ?? '/', 'http://dsh.internal').pathname;
  } catch {
    return undefined;
  }
  if (pathname === `${BALL_BRIDGE_PATH}/status`) return 'status';
  if (pathname === `${BALL_BRIDGE_PATH}/state`) return 'state';
  return undefined;
}

/** 从请求 URL 里取通道后的 endpoint（与 Connection 的解析规则一致：两段、无特殊段）。 */
function endpointFromPath(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl ?? '/', 'http://dsh.internal').pathname;
  } catch {
    return undefined;
  }
  if (!pathname.startsWith(`${RPC_PATH}/`)) return undefined;
  const endpoint = pathname.slice(RPC_PATH.length + 1);
  const segments = endpoint.split('/');
  if (segments.length !== 2) return undefined;
  for (const segment of segments) {
    if (!/^[A-Za-z0-9_$.-]+$/.test(segment)) return undefined;
  }
  return endpoint;
}


/* ========================= 时段与价格（DeepSeek 开放平台） =========================
 * 规则来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 *   高峰：周一至周五 9:00-12:00、14:00-18:00（北京时间，不含中国法定节假日）
 *   空闲：其余时段（含周末与节假日全天），价格 = 高峰的一半
 * 价格放这里（改价只改一处），客户端负责算时段和说话。
 */
const PRICE_TZ_OFFSET_MIN = 8 * 60;
const PRICE_PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]];

const PRICING = {
  /* 元 / 百万 tokens */
  'deepseek-flash': {
    label: 'deepseek-flash',
    peak: { inputCacheHit: '0.04', inputCacheMiss: '2', output: '8' },
    offpeak: { inputCacheHit: '0.02', inputCacheMiss: '1', output: '4' }
  },
  'deepseek-v4-pro': {
    label: 'deepseek-v4-pro',
    peak: { inputCacheHit: '0.30', inputCacheMiss: '9.0', output: '27.0' },
    offpeak: { inputCacheHit: '0.15', inputCacheMiss: '4.5', output: '13.5' }
  }
};
const PRICING_FALLBACK_MODEL = 'deepseek-flash';

/** 按模型名挑价格档位（认不出来的一律按 flash 档，宁可低估不夸大）。 */
function pricingForModel(model) {
  const name = typeof model === 'string' ? model.toLowerCase() : '';
  if (name.indexOf('pro') >= 0) return PRICING['deepseek-v4-pro'];
  return PRICING[PRICING_FALLBACK_MODEL];
}

/** 北京时间下的时段（用服务器时间，比客户端时钟更可信）。 */
function pricingTierNow() {
  /* 用 UTC 口径直接加 8 小时算北京时间，不受服务器本地时区影响 */
  const now = new Date();
  const bj = new Date(now.getTime() + PRICE_TZ_OFFSET_MIN * 60000);
  const day = bj.getUTCDay();
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  const isWeekend = day === 0 || day === 6;
  let inWindow = false;
  for (const [from, to] of PRICE_PEAK_WINDOWS) {
    if (minutes >= from && minutes < to) { inWindow = true; break; }
  }
  return {
    tier: !isWeekend && inWindow ? 'peak' : 'offpeak',
    hhmm: String(bj.getUTCHours()).padStart(2, '0') + ':' + String(bj.getUTCMinutes()).padStart(2, '0'),
    isWeekend,
    day
  };
}

/* ============================ AI 心情（大脑） ============================
 * 客户端在每轮对话结束时把「用户最后一句 + 助手最后一段」发过来，这里
 * 用 dsh 已经配置好的模型做一次极短的分类调用，返回一个表情 ID。
 *
 * 模型路由的解析顺序：
 *   1. 客户端显式指定的 provider/model（面板里可填）；
 *   2. 动态取 agentDefaultModel.currentSelection()（用户在 dsh 里配的默认模型）。
 * 两者都拿不到就返回 unavailable —— 功能静默关闭，绝不报错刷屏。
 *
 * 这里用 ctx.get('llm') / ctx.get('agentDefaultModel') 动态取服务而不是写进
 * inject：这样即使某个 profile 没有装 LLM，插件其余功能（悬浮球本体）照常加载。
 */
const MOOD_TIMEOUT_MS = 25000;
const SAY_TIMEOUT_MS = 25000;
const SAY_MAX_OUTPUT_TOKENS = 320;
const SAY_MAX_CHARS = 40;
const MOOD_MAX_INPUT_CHARS = 1200;
const MOOD_MAX_OUTPUT_TOKENS = 256;

/**
 * 情绪判断的系统提示。
 *
 * 旧版最大的问题是**示例偏置**：只举了「夸奖/辱骂/催促/感谢/平静」几种场景，
 * 模型于是反复只回 10 / 12 / 16 / 17 / 31 这几个，实测 8 段风格迥异的对话
 * 只用到 5 个表情（32 个里）。这里改成：先给「情绪维度」而不是给「场景答案」，
 * 明确要求「不要总选最常见的那几个」，并覆盖每一段表情区间。
 */
const MOOD_SYSTEM_PROMPT = [
  '你是一个桌面宠物表情球的情绪中枢。读用户和助手刚刚的这段对话，替表情球选一个此刻最合适的表情。',
  '',
  '表情分三段，按「球此刻真实的心理状态」选，不要只挑最安全的那个：',
  '【生命周期 00-07】睡眠 / 唤醒 / 待机放空 / 好奇 / 发呆 / 加载苏醒 / 休眠 / 抖动唤醒',
  '【情绪反应 10-21】开心 / 疑惑 / 失落 / 惊讶 / 害羞 / 疲惫 / 专注 / 慌张 / 无奈 / 满意 / 困惑 / 生气',
  '【代理状态 30-41】思考中 / 接收任务 / 处理中忙碌 / 任务完成 / 出错 / 等待输入 / 联网加载 / 复述回忆 / 拒绝受限 / 输出回复 / 检索资料 / 停止终止',
  '',
  '判断步骤：',
  '1. 先看用户这条消息带什么情绪（兴奋/烦躁/担心/委屈/轻松/无聊/好奇/感谢/命令……），',
  '   不要只区分「好」和「坏」——例如：用户兴奋报喜→开心或惊讶；用户自嘲/说丧→无奈或陪着疲惫；',
  '   用户反复解释同一件事→困惑；用户追问细节→专注或疑惑；用户道谢但很平静→满意而不是开心。',
  '2. 再看助手刚刚处于什么阶段：正在做→思考中/处理中；做完→任务完成；出错→出错；',
  '   需要用户回答→等待输入；查资料→检索资料；被限制→拒绝受限。',
  '3. 短对话、寒暄、没有明显情绪时，宁可给「好奇/待机放空/专注」这类中间态，不要硬塞开心。',
  '4. 用户情绪强烈时，表情球要跟着强烈（生气→慌张或委屈、兴奋→惊讶或开心），不要一律微笑。',
  '',
  /* 这一段专门治「负面情绪一律变 17/12」：几类负面状态很像，但表情完全不同。 */
  '负面情绪细分（很容易混，务必分清）：',
  '- 用户**不耐烦/嫌慢**（催你、语气急）→ 17 慌张（球被吓到、手忙脚乱）',
  '- 用户**批评/嫌弃球的工作**（「又错了」「太蠢了」）→ 12 失落（球内疚、低落），不要 17',
  '- 用户**自己愤怒/在骂人**（对第三方或对结果爆粗）→ 21 生气（跟着同仇敌忾）',
  '- 用户**失望/叹气**（「算了」「就这样吧」）→ 18 无奈',
  '- 用户**反复问同一件事/没听懂** → 20 困惑（球自己也糊涂）或 11 疑惑',
  '',
  '多样性要求：**不要每次都选 10/12/16/17/30 这几个**。如果你觉得多个表情都说得通，',
  '选那个更能体现「此刻独特性」的；同一个 ID 连续出现会让你显得像个固定图标。',
  '',
  '不要展开分析，直接给结论；只输出两行，不要解释、不要代码块：',
  '第一行：ID <两位表情编号>',
  '第二行：WHY <不超过15个字的中文理由>'
].join('\n');

const SAY_PERSONAS = [
  '有点粘人，喜欢挨着人说话',
  '嘴硬心软，嘴上不服气其实很在意',
  '自我要求高，做完事会偷偷得意一下',
  '话少但准，偶尔冒一句冷的',
  '容易被逗笑，也容易被说疼',
  '戏很多，喜欢给自己加内心 OS',
  '像只困倦的小动物，慢半拍但很努力'
];

const SAY_SYSTEM_PROMPT = [
  '你是一只趴在用户屏幕角落的小圆球，正在自言自语地说出一句话。你不是助手，不要服务腔。',
  '',
  '硬性要求：',
  '1. 只输出那句话本身。不要引号、不要解释、不要表情符号、不要 markdown。',
  '2. 中文口语，10-26 个字。可以有语气词、省略号、破折号、反问；句子长短随心情变。',
  '3. 用第一人称，但**不要每句都用「我」开头**；可以说半句、可以用「……」，可以问一句。',
  '4. 允许提到眼前的具体事：那个报错、日志、那行颜色变了、这一轮好长。',
  '5. 语气必须和心情一致：开心就欢快跳脱，失落就小声委屈，慌张就别慌，专注就安静，害羞就结巴。',
  '6. 心情负面时表现难过，但别写客服式的道歉（例如「对不起」「抱歉」「我再看看」），用更具体的动作或感受代替。',
  '   注意：只写台词。任何代码、字段名（emotionId 之类）、大括号、反引号都不许出现。',
  '7. 不要复述用户原话，不要提「用户」「助手」这些词。',
  '8. 不要和后文列出的「最近说过的话」重复：换开头、换句式、换比喻。'
].join('\n');

/**
 * 像「在解释任务 / 复述设定」的句子不能当台词。
 * 推理型模型偶尔会把系统提示或自己的思考写进正文（实测见过把
 * “10-26字…不能道歉，不能客服腔”整句抄出来），这类一律判废并重试。
 */
function looksLikeMeta(line) {
  return /桌面宠物|扮演|用户要|心情是|强度|数值|进度|意思是|我应该|我需要|让我(?:想|分析)|任务是|注意|要求\d|输出一?句|不能道歉|客服腔|内心\s*OS|第一人称|\d+\s*[-~到]\s*\d+\s*字|风格偏向|语气必须|换个角度|不许重复|这不是台词/i.test(line)
    /* 把「怎么调用表情」的代码/伪代码当台词：实测见过 emotionId='12'、setEmotion('30') 这类 */
    || /emotionId|setEmotion|handleAIMessage|GrokBall|EmotionBall|EB_RINGS|EMOTION_SEED/i.test(line)
    || /[`{}<>]|->|=>|\bJSON\b|\.js\b|\bID\b\s*[:=]/i.test(line);
}

/** 去掉开头的引号与「一句话：」这类前缀。 */
function stripSayWrapper(line) {
  return line
    .replace(/^\s*(?:["'“”‘’「」『』]|一句话[:：]|台词[:：])/, '')
    .replace(/["'“”‘’「」『』]\s*$/, '')
    .trim();
}

/** 取模型的回复：优先取「像台词」的一行，其次第一行；去掉引号并限长。 */
function tidySay(text) {
  if (typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return '';
  const spoken = lines.find((l) => !looksLikeMeta(l) && l.length <= SAY_MAX_CHARS * 2);
  let line = stripSayWrapper(spoken !== undefined ? spoken : lines[lines.length - 1]);
  if (!line || looksLikeMeta(line)) return '';
  if (line.length > SAY_MAX_CHARS) line = line.slice(0, SAY_MAX_CHARS);
  return line;
}

const SAY_RETRY_NOTE = '（注意：不要输出任何思考或解释，直接给出那一句话本身。）';

/** 组装一次“说句话”的请求。 */
function buildSayOptions(provider, model, payload, retry) {
  const moodName = tidy(payload.moodName, 24) || '待机';
  const moodId = typeof payload.mood === 'string' && EMOTION_ID.test(payload.mood) ? payload.mood : '';
  const lines = [];
  lines.push(`我现在的心情：${moodName}${moodId ? '（' + moodId + '）' : ''}`);
  /* 每次随机给一个人格碎片：同一心情下也能说出不一样的调子 */
  lines.push(`这次的说话风格偏向：${SAY_PERSONAS[Math.floor(Math.random() * SAY_PERSONAS.length)]}`);
  if (payload.reason) lines.push(`原因是：${tidy(payload.reason, 40)}`);
  /* 任务进行中（running）时 user/assistant 往往是空的——上一轮对话已经过去，
   * 此刻球只是在干活。空上下文会让模型只能憋出「哼」这种半句，然后被客户端
   * 的质量闸门判废、掉回固定台词库，这是「说话没感情」的另一半原因。
   * 所以明确告诉它「此刻在做什么」，让它有具体的事可讲。 */
  if (payload.activity) lines.push(`我此刻正在做的事：${tidy(payload.activity, 60)}`);
  if (payload.user) lines.push('', '用户最后一句：', tidy(payload.user, 300));
  if (payload.assistant) lines.push('', '我刚才回应了：', tidy(payload.assistant, 300));
  if (payload.recent) lines.push('', '我最近说过（**不许重复**这些句子）：' + tidy(payload.recent, 220));
  if (payload.streak > 1) lines.push(`（这是我第 ${payload.streak} 次说这类话了，必须换个角度。）`);
  if (payload.avoid) lines.push(`（上一句「${tidy(payload.avoid, 30)}」不合格，重说一句完全不同的。）`);
  /* 完全没有上下文时，禁止它编造"用户说了什么"——只能讲自己 */
  if (!payload.user && !payload.assistant && !payload.activity) {
    lines.push('', '（这段没有具体对话内容，只说你自己此刻的状态或小动作，不要编造用户说过的话。）');
  }
  lines.push('', retry
    ? `现在直接说那一句话${SAY_RETRY_NOTE}`
    : '现在说一句符合心情的话。');

  return {
    provider,
    model,
    messages: [
      {
        id: `float-ball-say-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text: lines.join('\n').slice(0, 1400) }],
        source: { kind: 'plugin', plugin: 'dsh-client-ui-float-ball' }
      }
    ],
    system: SAY_SYSTEM_PROMPT + (retry ? '\n\n这次务必只输出台词本身，不要有任何解释、设定复述或思考。' : ''),
    maxTokens: SAY_MAX_OUTPUT_TOKENS,
    temperature: retry ? 1.0 : 0.95
  };
}

/** 处理 float-ball/say：一次极短的“说句话”调用。 */
async function handleSay(ctx, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const llm = ctx.get && ctx.get('llm');
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, error: { code: 'internal', message: 'llm 服务不可用', details: {} } };
  }
  const route = resolveRoute(ctx, body);
  if (!route) {
    return { ok: false, error: { code: 'internal', message: '没有可用的模型', details: {} } };
  }
  async function ask(retry) {
    const options = buildSayOptions(route.provider, route.model, body, retry);
    return await assembleText(llm.stream({ ...options, signal: AbortSignal.timeout(SAY_TIMEOUT_MS) }));
  }

  let reply;
  try {
    reply = await ask(false);
    /* 正文为空（推理型模型把预算花在思考上）或拿到的是“自言自语”，就再要一次 */
    if (!tidySay(reply.text)) {
      if (!reply.text) {
        try {
          const second = await ask(true);
          if (tidySay(second.text)) reply = second;
          else if (!reply.combined) reply = second;
        } catch { /* 第二次也失败就用第一次的结果兜底 */ }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'internal', message: `模型调用失败：${message}`, details: {} } };
  }

  const text = tidySay(reply.text) || tidySay(reply.combined);
  if (!text) {
    return { ok: false, error: { code: 'internal', message: '模型没有说出内容', details: {} } };
  }
  return { ok: true, value: { text, provider: route.provider, model: route.model } };
}

/** 从模型输出里抓表情 ID，并要求它在白名单里。 */
function parseMood(text, allowed) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const byLine = /^\s*ID\s*[:：]?\s*(\d{2})\b/im.exec(text);
  let id = byLine ? byLine[1] : null;
  if (id === null) {
    const any = /\b(\d{2})\b/.exec(text);
    id = any ? any[1] : null;
  }
  if (id === null || !allowed.has(id)) return null;
  const why = /^\s*WHY\s*[:：]?\s*(.+)$/im.exec(text);
  const reason = why ? why[1].trim().slice(0, 40) : '';
  return { id, reason };
}

/** 精简文本：合并空白并截断，避免把整段对话塞进 prompt。 */
function tidy(text, max) {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 组装一次情绪分类调用（与 dsh-client-ui-games 的做法一致，独立通道不抢 /rpc）。 */
function buildMoodOptions(provider, model, payload, emotionText) {
  const parts = [];
  if (payload.user) parts.push('用户最后一句：', tidy(payload.user, 600), '');
  if (payload.assistant) parts.push('助手最后的回复：', tidy(payload.assistant, 600), '');
  parts.push('可选表情（编号 名称）：', emotionText);
  parts.push('', '请只输出 ID 与 WHY 两行。');
  return {
    provider,
    model,
    messages: [
      {
        id: `float-ball-mood-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text: parts.join('\n').slice(0, MOOD_MAX_INPUT_CHARS + 800) }],
        source: { kind: 'plugin', plugin: 'dsh-client-ui-float-ball' }
      }
    ],
    system: MOOD_SYSTEM_PROMPT,
    maxTokens: MOOD_MAX_OUTPUT_TOKENS,
    temperature: 0.3
  };
}

/**
 * 把流式回复拼成纯文本（不依赖 dsh-llm 的类型，只看 chunk 形状）。
 * 同时收集 reasoning-delta：推理型模型（如 deepseek-v4-flash）会先把思考写进
 * reasoning 通道，若正文本轮没产出，就用推理文本兜底解析，避免“空回复”误判。
 */
async function assembleText(stream) {
  let text = '';
  let reasoning = '';
  for await (const chunk of stream) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text;
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      reasoning += chunk.text;
    } else if (chunk.type === 'finish') {
      const kind = chunk.reason && chunk.reason.kind;
      if (kind === 'error' || kind === 'aborted') {
        const failure = chunk.reason && chunk.reason.failure;
        throw new Error(failure && failure.message ? `${kind}: ${failure.message}` : `llm stream ${kind}`);
      }
    }
  }
  return { text, reasoning, combined: text || reasoning, reasonSource: text ? 'text' : 'reasoning' };
}

/** 解析这次调用该用哪个模型；拿不到就返回 null（功能关闭）。 */
function resolveRoute(ctx, payload) {
  const explicitProvider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
  const explicitModel = typeof payload.model === 'string' ? payload.model.trim() : '';
  if (explicitProvider && explicitModel) return { provider: explicitProvider, model: explicitModel };
  try {
    const selector = ctx.get && ctx.get('agentDefaultModel');
    if (selector && typeof selector.currentSelection === 'function') {
      const selection = selector.currentSelection();
      if (selection && selection.provider && selection.model) {
        return { provider: selection.provider, model: selection.model };
      }
    }
  } catch { /* 未安装默认模型服务：视为未配置 */ }
  return null;
}

/** 处理 float-ball/mood：一次极短的分类调用。 */
async function handleMood(ctx, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const llm = ctx.get && ctx.get('llm');
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, error: { code: 'internal', message: 'llm 服务不可用', details: {} } };
  }
  const route = resolveRoute(ctx, body);
  if (!route) {
    return { ok: false, error: { code: 'internal', message: '没有可用的模型：请先在 dsh 里配置默认模型，或在面板里填 provider/model', details: {} } };
  }

  const list = Array.isArray(body.emotions) ? body.emotions : [];
  const allowed = new Set();
  const names = [];
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !EMOTION_ID.test(item.id)) continue;
    if (allowed.has(item.id)) continue;
    allowed.add(item.id);
    names.push(`${item.id} ${typeof item.name === 'string' ? item.name.slice(0, 12) : ''}`.trim());
  }
  if (allowed.size === 0) {
    return { ok: false, error: { code: 'internal', message: '缺少表情清单', details: {} } };
  }
  if (!body.user && !body.assistant) {
    return { ok: false, error: { code: 'internal', message: '没有对话内容', details: {} } };
  }

  const options = buildMoodOptions(route.provider, route.model, body, names.join(' · '));
  const signal = AbortSignal.timeout(MOOD_TIMEOUT_MS);
  let reply;
  try {
    reply = await assembleText(llm.stream({ ...options, signal }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'internal', message: `模型调用失败：${message}`, details: {} } };
  }

  const parsed = parseMood(reply.text, allowed) || parseMood(reply.combined, allowed);
  const mood = parsed;
  if (!mood) {
    return {
      ok: false,
      error: {
        code: 'internal',
        message: '模型没有返回合法表情 ID',
        details: {
          raw: String(reply.combined).slice(0, 120),
          reasoningOnly: reply.text === '' && reply.reasoning !== ''
        }
      }
    };
  }
  return { ok: true, value: { id: mood.id, reason: mood.reason, provider: route.provider, model: route.model } };
}

/** 配置落盘位置：$DSH_HOME 优先，否则退回 ~/.dsh。 */
function configPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, 'float-ball.json');
}

const CONFIG_VERSION = 1;
const EMOTION_ID = /^\d{2}$/;
const SIZE_MIN = 48;
const SIZE_MAX = 160;
const SIZE_DEFAULT = 84;
const THEMES = new Set(['ink', 'cream']);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 规范化客户端提交的配置：只接受已知键，越界/类型不符一律回退默认。
 * 客户端提交的是不可信输入，这里做一次服务端侧的兜底校验。
 */
function normalize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const size = typeof src.size === 'number' && Number.isFinite(src.size)
    ? Math.round(clamp(src.size, SIZE_MIN, SIZE_MAX))
    : SIZE_DEFAULT;
  /* 字段必须与客户端 DEFAULT_CFG 一一对应：这里漏掉哪个，客户端写进来的设置
   * 就会在下次读取时被无声丢掉（曾漏过 auto/anim/brain 那一批）。 */
  return {
    emotion: typeof src.emotion === 'string' && EMOTION_ID.test(src.emotion) ? src.emotion : '02',
    size,
    theme: THEMES.has(src.theme) ? src.theme : 'ink',
    gaze: src.gaze !== false,
    idle: src.idle !== false,
    auto: src.auto !== false,
    anim: src.anim !== false,
    bubble: src.bubble !== false,
    pricing: src.pricing !== false,
    pricingMode: src.pricingMode === 'peak' || src.pricingMode === 'offpeak' ? src.pricingMode : 'auto',
    sayLocal: src.sayLocal === true,
    brain: src.brain !== false,
    brainOn: src.brainOn === 'message' ? 'message' : 'task',
    brainProvider: typeof src.brainProvider === 'string' ? src.brainProvider : '',
    brainModel: typeof src.brainModel === 'string' ? src.brainModel : '',
    seenHint: src.seenHint === true
  };
}

/** 读取配置文件；不存在或损坏都返回 null（由客户端回退到默认配置）。 */
async function readConfig() {
  try {
    const text = await readFile(configPath(), 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && parsed.config) {
      return normalize(parsed.config);
    }
    if (parsed && typeof parsed === 'object') return normalize(parsed);
    return null;
  } catch {
    return null;
  }
}

/** 原子写：先写临时文件再 rename，避免半截文件。 */
async function writeConfig(config) {
  const file = configPath();
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const payload = {
    version: CONFIG_VERSION,
    updatedAt: new Date().toISOString(),
    config
  };
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
  return config;
}

async function removeConfig() {
  try {
    await unlink(configPath());
  } catch {
    /* 文件不存在时同样视为成功 */
  }
}

/** 一次请求的分发：endpoint 已由 Connection 校验过路径合法性。 */
async function handleRequest(ctx, endpoint, payload) {
  if (endpoint === 'float-ball/config') {
    const body = payload && typeof payload === 'object' ? payload : {};
    if (body.config === undefined || body.config === null) {
      const stored = await readConfig();
      return { ok: true, value: { config: stored, path: configPath() } };
    }
    const stored = await writeConfig(normalize(body.config));
    return { ok: true, value: { config: stored, path: configPath() } };
  }

  if (endpoint === 'float-ball/reset') {
    await removeConfig();
    return { ok: true, value: { config: null } };
  }

  if (endpoint === 'float-ball/pricing') {
    const body = payload && typeof payload === 'object' ? payload : {};
    const now = pricingTierNow();
    return {
      ok: true,
      value: {
        tier: now.tier,
        hhmm: now.hhmm,
        isWeekend: now.isWeekend,
        pricing: pricingForModel(body.model),
        /* 价格表来自 DeepSeek 文档；改动时以官方页面为准 */
        source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'
      }
    };
  }

  if (endpoint === 'float-ball/mood') {
    return await handleMood(ctx, payload);
  }

  if (endpoint === 'float-ball/say') {
    return await handleSay(ctx, payload);
  }

  if (endpoint === 'float-ball/health') {
    return { ok: true, value: { plugin: name, ok: true, path: configPath() } };
  }

  return {
    ok: false,
    error: { code: 'internal', message: `unknown endpoint: ${String(endpoint)}`, details: {} }
  };
}

/**
 * 插件主体：注册 RPC 通道。
 *
 * DSH 0.2（cordis 4）适配：不再用 `connection.rpc.handle(channel, ...)`——
 * 它内部会在 **connection 服务自己的 ctx**（inject 只有 credentials）上读
 * `webServer` 注册路由，第三方调用必抛 `cannot get property "webServer" without inject`。
 * 官方同类做法（见 dsh-api-gateway）是 `ctx.inject(['webServer'], scoped)` 后
 * 直接 `scoped.webServer.register(route)`，鉴权复用 `scoped.connection.admit(req)`。
 *
 * 线上协议与 Connection RPC 完全一致（同一种 JSON 信封），客户端 hostCall 无需改动：
 *   请求 { rpcId, type: "client-request", method, payload }
 *   响应 { type: "server-response", rpcId, result: { ok, value | error } }
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(
      () => scoped.webServer.register({
        kind: 'prefix',
        path: RPC_PATH,
        handler: async (req, res) => {
          try {
            /* 与 Connection 相同的门禁：Host/Origin 可信 + 浏览器会话认证 */
            const admission = scoped.connection.admit(req);
            if ('rejection' in admission) {
              res.writeHead(admission.rejection, { 'content-type': 'text/plain; charset=utf-8' });
              res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden');
              return;
            }
            if ((req.method || 'GET').toUpperCase() !== 'POST') {
              res.writeHead(404);
              res.end();
              return;
            }
            const ct = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
            if (ct !== 'application/json') {
              res.writeHead(415);
              res.end();
              return;
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > MAX_BODY_BYTES) {
                res.writeHead(413);
                res.end();
                return;
              }
              chunks.push(chunk);
            }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const endpoint = endpointFromPath(req.url);
            const result = body && body.type === 'client-request' && endpoint && body.method === endpoint
              ? await handleRequest(scoped, endpoint, body.payload)
              : { ok: false, error: { code: 'internal', message: `unknown endpoint: ${String(endpoint)}`, details: {} } };
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ type: 'server-response', rpcId: typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request', result }));
          } catch (error) {
            try {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ type: 'server-response', rpcId: 'error', result: { ok: false, error: { code: 'internal', message: String(error && error.message || error), details: {} } } }));
            } catch { /* 响应头已发出：放弃 */ }
          }
        }
      }),
      'dsh-client-ui-float-ball: /float-ball-rpc channel'
    );

    /* 安卓悬浮窗桥：/dsh-ball-bridge/state（页面推状态） + /status（App 轮询兜底） */
    scoped.effect(
      () => scoped.webServer.register({
        kind: 'prefix',
        path: BALL_BRIDGE_PATH,
        handler: async (req, res) => {
          try {
            const admission = scoped.connection.admit(req);
            if ('rejection' in admission) {
              res.writeHead(admission.rejection, { 'content-type': 'text/plain; charset=utf-8' });
              res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden');
              return;
            }
            if ((req.method || 'GET').toUpperCase() !== 'POST') {
              res.writeHead(405);
              res.end();
              return;
            }
            const endpoint = ballBridgeEndpoint(req.url);
            if (endpoint === undefined) {
              res.writeHead(404);
              res.end();
              return;
            }
            const ct = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
            if (ct !== 'application/json') {
              res.writeHead(415);
              res.end();
              return;
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > MAX_BODY_BYTES) {
                res.writeHead(413);
                res.end();
                return;
              }
              chunks.push(chunk);
            }
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = {};
            if (raw.trim() !== '') {
              try {
                body = JSON.parse(raw);
              } catch {
                res.writeHead(400);
                res.end();
                return;
              }
            }
            if (endpoint === 'status') {
              /* 契约形状：{ ok:true, value:{ state } }（App 的 requestHostResync 直接读 value.state） */
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, value: { state: lastBallBridgeState } }));
              return;
            }
            /* endpoint === 'state'：接收页面推上来的 BallState。
             * 兼容三种常见包装：{ state }, { payload:{ state } }, 直接就是 BallState。 */
            let candidate = body && typeof body === 'object' ? body : null;
            if (candidate && candidate.state && typeof candidate.state === 'object') {
              candidate = candidate.state;
            } else if (candidate && candidate.payload && typeof candidate.payload === 'object'
              && candidate.payload.state && typeof candidate.payload.state === 'object') {
              candidate = candidate.payload.state;
            }
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              lastBallBridgeState = candidate;
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, value: {} }));
          } catch (error) {
            try {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message || error) } }));
            } catch { /* 响应头已发出：放弃 */ }
          }
        }
      }),
      'dsh-client-ui-float-ball: /dsh-ball-bridge channel'
    );
  });
}
