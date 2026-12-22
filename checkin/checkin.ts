import { Plugin, type PanelSettingsAdapter, type PanelSettingField } from "@utils/pluginBase";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { htmlEscape as escape } from "@utils/htmlEscape";
import { Api } from "teleproto";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";

/** 同一进程内只允许存在一个调度定时器。
 *  插件被重复实例化（热重载、面板重建、模块被 import 两次）时，旧实例若没被
 *  cleanup 就会留下僵尸定时器；两个实例各持一份内存里的 lastRunDate，互相看不见，
 *  于是同一天会各跑一次 —— 表现为「签到成功后过十几分钟又提示已经签到过」。 */
let globalTicker: NodeJS.Timeout | null = null;

// 基于 TeleBox-Plugins 仓库版（723 行）修改，P1 + P2 + P3 全部落地：
// P1: 配置原子写 + 0600；面板 token 掩码；跨天窗口补跑；随机延迟不越界
// P2: load 校验 targets；targets 不共享引用；列表裁剪；汇总不静默丢弃；
//     三态结果（成功/失败/未知）；test 加锁；手动触发送达后才删消息；
//     add 命令行内输入（不再回复）；事件驱动等待（不再轮询）
// P3: 回调按钮类型鸭子判定；多前缀提示；description 动态；配置目录失败回退；
//     runTime/runTimeEnd 载入校验
// 另：内置 14 个签到目标作为首次运行默认值；reset targets 可恢复

interface SignTarget {
  id: string;
  name: string;
  target: string;
  command: string;
  callbackData?: string;
  buttonText?: string;
  enabled: boolean;
}

interface CheckInConfig {
  runTime: string;
  runTimeEnd?: string;
  randomDelay: number;
  logChat: string;
  botToken: string;
  pushChatId: string;
  /** Cloudflare Workers AI 凭据（可选，填了才启用 AI 判定；环境变量 CF_* 可兜底） */
  aiAccountId: string;
  aiToken: string;
  aiModel: string;
  /** 最近一次执行的窗口日期 YYYY-MM-DD（上海时间） */
  lastRunDate: string;
  /** 下一次计划执行的时间戳与其窗口日期 */
  nextRunAt?: number;
  nextRunDate?: string;
  targets: SignTarget[];
}

type SignStatus = "success" | "failure" | "unknown";
type SignResult = { status: SignStatus; message: string };
type Matcher = Pick<SignTarget, "callbackData" | "buttonText">;

interface MessageWaiter {
  peerKey?: string;
  minId: number;
  pick: (m: Api.Message) => boolean;
  resolve: (m: Api.Message | undefined) => void;
  timer: NodeJS.Timeout;
}

/** 内置签到目标：首次运行（无配置文件）时作为默认值 */
const BUILTIN_TARGETS: SignTarget[] = [
  { id: "8104413787", name: "Youno", target: "@YounoEmbyAgain_bot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "8374792704", name: "Emos", target: "@emospg_bot", command: "/sign", enabled: true },
  { id: "-1002988478882", name: "我身无拘", target: "@fromtheashe1307", command: "签到", enabled: true },
  { id: "8321810754", name: "OkEmby", target: "@okemby_bot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "8515235215", name: "佬友记", target: "@laoyou_bot", command: "/start", callbackData: "ub_menu_checkin", enabled: true },
  { id: "8690848356", name: "风月阁", target: "@fengyuegeBOt", command: "/start", callbackData: "checkin", enabled: false },
  { id: "8101335296", name: "FWorks", target: "@fworksembybot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "8468306814", name: "NOXemby", target: "@lilisiebot", command: "/start", callbackData: "start_action:checkin", enabled: true },
  { id: "8776625424", name: "帝服", target: "@diacg_emby_bot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "8759543249", name: "随时跑路", target: "@Es0000_bot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "8608311997", name: "ChaPanda", target: "@ChaPanda3_bot", command: "/start", callbackData: "checkin", enabled: true },
  { id: "7482537609", name: "非越", target: "@GeeTV_Bot", command: "/checkin", enabled: true },
  { id: "8715964365", name: "乐蛙", target: "@lewa_user_bot", command: "/start", buttonText: "每日签到", enabled: true },
  { id: "8868821406", name: "纳泰云", target: "@vpsnatcloud_bot", command: "/checkin", enabled: true },
];

function cloneTargets(list: SignTarget[]): SignTarget[] {
  return list.map((t) => ({ ...t }));
}

const DEFAULT_CONFIG: CheckInConfig = {
  runTime: "10:00",
  runTimeEnd: "11:30",
  randomDelay: 0,
  logChat: "",
  botToken: "",
  pushChatId: "",
  aiAccountId: "",
  aiToken: "",
  aiModel: "",
  lastRunDate: "",
  targets: cloneTargets(BUILTIN_TARGETS),
};

const PREFIX = getPrefixes()[0] || ".";
const SH_TZ = "Asia/Shanghai";
const MAX_DELAY = 60;
const REPLY_TIMEOUT = 10_000;
const MAX_TEXT = 3800;

// ── AI 判定（可选增强）────────────────────────────
// 凭据来源优先级：面板配置 > 环境变量(CF_*) > 无（纯关键词兜底，安装即用）。
// 插件源码不含任何 token；用户在面板填一次即可，不填也能正常用。
const AI_ENV_ACCOUNT = String(process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const AI_ENV_TOKEN = String(process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "").trim();
const AI_ENV_MODEL = String(process.env.CF_AI_MODEL || "").trim();
const AI_DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const AI_TIMEOUT = 12_000;
const AI_MAX_RETRIES = 3;
const AI_RETRY_DELAY = 1500;

/** 运行时解析 AI 配置：面板填的值优先，环境变量兜底 */
function getAiConfig(cfg: CheckInConfig): { account: string; token: string; model: string; endpoint: string; enabled: boolean } {
  const account = (cfg.aiAccountId || AI_ENV_ACCOUNT).trim();
  const token = (cfg.aiToken || AI_ENV_TOKEN).trim();
  const model = (cfg.aiModel || AI_ENV_MODEL || AI_DEFAULT_MODEL).trim();
  return {
    account,
    token,
    model,
    endpoint: `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`,
    enabled: !!(account && token),
  };
}
const AI_SYSTEM_PROMPT =
  "你是签到结果判定器。判断机器人回复表示签到「成功」还是「失败」。" +
  "「今天已经签过了/签到过/明天再来/请勿重复/已领取」= 成功；" +
  "即使文案写「签到未成功，但您今天已经签到过了」也算成功（bot 固定文案自相矛盾）；" +
  "「✔️ Done!/✅」= 成功；真正没签成功才算失败（如「签到失败，积分不足」「请先关注」「未登录」）。" +
  "只回答 success 或 failure 一个词，不要解释。";

// 先判失败再判成功：「未成功」不能被「成功」抢走
const FAIL_RE =
  /(失败|错误|出错|异常|未成功|请先|未登录|未绑定|不满足|已过期|已结束|error|failed|denied|invalid)/i;
const SUCCESS_RE =
  /(成功|已完成|已签到|签到完成|已领取|已获得|签到过|签过了|今日已签|今天已签|重复签到|请勿重复|已参与|明日再来|明天再来|请明天|下次再来|success|already|done|✔️|✅)/i;
const INTERIM_RE = /(处理中|请稍候|排队|正在处理|正在签到|loading|processing|please wait)/i;

// #region schedule（纯函数）
const TZ_OFFSET = 8 * 3600_000; // Asia/Shanghai 无夏令时
const DAY = 86400_000;
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function parseTime(v: unknown): number | null {
  const m = TIME_RE.exec(String(v ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function formatTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function shDate(ts: number): string {
  return new Date(ts + TZ_OFFSET).toISOString().slice(0, 10);
}

function shMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) - TZ_OFFSET;
}

/** 某日的执行窗口 [start, end]，结束早于开始表示跨天 */
function windowOf(date: string, runTime: string, runTimeEnd?: string): [number, number] {
  const base = shMidnight(date);
  const start = parseTime(runTime) ?? 600;
  let end = parseTime(runTimeEnd) ?? start;
  if (end < start) end += 24 * 60;
  return [base + start * 60_000, base + end * 60_000];
}

/** 在 now 之后、尚未执行过的最近窗口里随机取一个整分钟，再叠加随机延迟 */
function planNextRun(
  now: number,
  conf: Pick<CheckInConfig, "runTime" | "runTimeEnd" | "randomDelay" | "lastRunDate">,
  rand: () => number = Math.random,
): { at: number; date: string } {
  const today = shMidnight(shDate(now));
  for (let offset = -1; offset <= 2; offset++) {
    const date = shDate(today + offset * DAY);
    if (conf.lastRunDate && date <= conf.lastRunDate) continue;
    const [start, end] = windowOf(date, conf.runTime, conf.runTimeEnd);
    const lower = Math.max(start, Math.ceil((now + 1) / 60_000) * 60_000);
    if (lower > end) continue;
    const slot = lower + Math.floor(rand() * ((end - lower) / 60_000 + 1)) * 60_000;
    const delay = Math.floor(rand() * Math.max(0, conf.randomDelay) * 60_000);
    // 延迟不得越过窗口（有 runTimeEnd）或当日 23:59（无 runTimeEnd），
    // 否则 at 跨天会和 dueState 的窗口判断打架，导致当天直接不跑。
    const cap = conf.runTimeEnd
      ? end
      : Math.min(shMidnight(date) + DAY - 60_000, slot + delay);
    const at = Math.max(slot, Math.min(slot + delay, cap));
    return { at, date };
  }
  throw new Error("无法计算下一次执行时间");
}

/** 已到点：窗口内补跑，窗口结束则跳过 */
function dueState(now: number, at: number, end: number): "wait" | "run" | "missed" {
  if (now < at) return "wait";
  return now <= end ? "run" : "missed";
}
// #endregion

/** 兼容旧版写入的 2026/10/1 */
function normalizeDate(v: unknown): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(String(v || ""));
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}

function validateTargets(raw: unknown): SignTarget[] {
  if (!Array.isArray(raw)) throw new Error("签到目标必须是 JSON 数组");
  const ids = new Set<string>();
  return raw.map((item: Record<string, unknown> | null, i) => {
    const s = (k: string) => (typeof item?.[k] === "string" ? (item[k] as string).trim() : "");
    const t: SignTarget = { id: s("id"), name: s("name"), target: s("target"), command: s("command"), enabled: item?.enabled !== false };
    if (!t.id || !t.name || !t.target || !t.command) throw new Error(`第 ${i + 1} 项缺少 id/name/target/command`);
    if (ids.has(t.id)) throw new Error(`重复的 ID: ${t.id}`);
    ids.add(t.id);
    if (s("callbackData")) t.callbackData = s("callbackData");
    else if (s("buttonText")) t.buttonText = s("buttonText");
    return t;
  });
}

/** 支持引号的参数切分：'/start sign'、text:"签到 按钮" 都能当一个参数 */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /((?:data|text):"[^"]*"|(?:data|text):'[^']*'|"[^"]*"|'[^']*'|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseMatcher(args: string[]): Matcher {
  const raw = args.join(" ").trim();
  if (!raw) return {};
  if (raw.startsWith("text:")) return { buttonText: unquote(raw.slice(5)) };
  return { callbackData: unquote(raw.replace(/^data:/, "")) };
}

/** add 参数：add ID 名称 目标 命令... [data:...|text:...] */
function parseAddArgs(
  args: string[],
): { id: string; name: string; target: string; command: string; matcher: Matcher } | null {
  const rest = args.slice(1);
  if (rest.length < 4) return null;
  const [id, name, target] = rest;
  let cmdParts = rest.slice(3);
  let matcher: Matcher = {};
  const last = cmdParts[cmdParts.length - 1] || "";
  if (last.startsWith("data:") || last.startsWith("text:")) {
    matcher = parseMatcher([last]);
    cmdParts = cmdParts.slice(0, -1);
  }
  const command = cmdParts.join(" ").trim();
  if (!id || !name || !target || !command) return null;
  return { id, name, target, command, matcher };
}

function hasMatcher(t: SignTarget): boolean {
  return !!(t.callbackData || t.buttonText);
}

/** 去掉 emoji、变体选择符、零宽字符、多余空格，便于按钮文字匹配 */
function normalizeButtonText(s: string): string {
  return s
    .replace(/[\u200B-\u200D\u2060\uFE0E\uFE0F\u20E3]/g, "")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "")
    .replace(/[\u{E0020}-\u{E007F}]/gu, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** 按钮文字匹配：精确 -> 忽略 emoji/空格/大小写 -> 少量前后缀；支持 /正则/ */
function matchButtonText(actual: string, wanted: string): boolean {
  const w = (wanted || "").trim();
  if (!w) return false;
  if (w.length >= 2 && w.startsWith("/") && w.lastIndexOf("/") > 0) {
    const end = w.lastIndexOf("/");
    const body = w.slice(1, end);
    const flags = w.slice(end + 1).replace(/[^gimsuy]/g, "");
    try {
      return new RegExp(body, flags).test(actual);
    } catch {
      /* 非法正则按普通文本处理 */
    }
  }
  if (actual === w) return true;
  const a = normalizeButtonText(actual);
  const b = normalizeButtonText(w);
  if (!a || !b) return false;
  if (a === b) return true;
  // 允许少量前后缀差异（「每日签到」vs「签到」），但别放太宽
  return b.length >= 2 && Math.abs(a.length - b.length) <= 6 && (a.includes(b) || b.includes(a));
}

/**
 * 取回调按钮的 data。
 * 不硬编码 InlineButtonTypeCallback：任何带二进制 data 的按钮类型
 * （Callback / CallbackWithPassword 等）都接受，URL 按钮没有 data 会跳过。
 */
function findCallbackData(msg: Api.Message, target: SignTarget): Buffer | undefined {
  const markup = msg.replyMarkup;
  if (!(markup instanceof Api.ReplyInlineMarkup)) return undefined;
  for (const row of markup.rows) {
    for (const b of row.buttons) {
      const raw = (b.type as { data?: unknown } | undefined)?.data;
      if (!raw) continue;
      const data = Buffer.isBuffer(raw)
        ? raw
        : typeof raw === "string"
          ? Buffer.from(raw, "utf-8")
          : Buffer.from(raw as Uint8Array);
      const hit = target.callbackData
        ? data.toString("utf-8") === target.callbackData
        : matchButtonText(b.text, target.buttonText || "");
      if (hit) return data;
    }
  }
  return undefined;
}

/** 关键词兜底判定（同步） */
function classifyByKeyword(text: string): SignStatus {
  const t = (text || "").trim();
  if (!t) return "unknown";
  // 「已签到过 / 明天再来」是成功语义，即使同一条里带「未成功」（bot 固定文案「签到未成功，您今天已经签到过了」）
  if (/签到过|签过了|明天再来|明日再来|请勿重复|重复签到/.test(t)) return "success";
  if (FAIL_RE.test(t)) return "failure";
  if (SUCCESS_RE.test(t)) return "success";
  return "unknown";
}

/** 单次 AI 请求：返回响应文本，非 200 或 Cloudflare success:false 都抛错（带 status 供重试判断） */
function aiRequestOnce(cfg: { endpoint: string; token: string }, body: string): Promise<{ text: string; status: number }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      cfg.endpoint,
      {
        method: "POST",
        timeout: AI_TIMEOUT,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => {
          const status = res.statusCode || 0;
          // Cloudflare 业务错误（含限流）在 200 响应体里以 success:false 返回
          try {
            const d = JSON.parse(out);
            if (d && d.success === false) {
              const code = d.errors?.[0]?.code;
              const msg = String(d.errors?.[0]?.message || "AI error");
              const err = new Error(`AI business error ${code ?? ""}: ${msg}`) as Error & { status: number };
              err.status = status;
              return reject(err);
            }
          } catch {
            /* 非 JSON，交给调用方解析 */
          }
          status === 200 ? resolve({ text: out, status }) : reject(Object.assign(new Error(`AI HTTP ${status}`), { status }));
        });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("AI timeout"), { status: 0 })));
    req.on("error", reject);
    req.end(body);
  });
}

/** AI 判定（每条都判，可选增强）。429/限流重试，最终失败退回关键词保证不崩。 */
async function classifyAsync(text: string, cfg: CheckInConfig): Promise<SignStatus> {
  const fallback = classifyByKeyword(text);
  const ai = getAiConfig(cfg);
  if (!ai.enabled) return fallback;

  const body = JSON.stringify({
    model: ai.model,
    messages: [
      { role: "system", content: AI_SYSTEM_PROMPT },
      { role: "user", content: (text || "").slice(0, 2000) },
    ],
    max_tokens: 8,
    temperature: 0,
  });

  for (let attempt = 0; attempt < AI_MAX_RETRIES; attempt++) {
    try {
      const { text: answer } = await aiRequestOnce(ai, body);
      const d = JSON.parse(answer);
      const content = String(d?.choices?.[0]?.message?.content ?? "").toLowerCase();
      if (content.includes("failure") || content.includes("失败")) return "failure";
      if (content.includes("success") || content.includes("成功")) return "success";
      // 200 但模型没给可识别的词：不重试，直接兜底
      return fallback;
    } catch (e: unknown) {
      const err = e as Error & { status?: number };
      const status = err.status ?? 0;
      const retryable = status === 429 || status >= 500 || /429|rate.?limit|overload|timeout|AI HTTP 5\d\d/i.test(err.message || "");
      const last = attempt === AI_MAX_RETRIES - 1;
      console.warn(`[CheckIn] AI 判定第 ${attempt + 1}/${AI_MAX_RETRIES} 次失败: ${err.message}`);
      if (!retryable || last) break;
      await sleep(AI_RETRY_DELAY * (attempt + 1));
    }
  }
  console.error("[CheckIn] AI 判定最终失败，使用关键词兜底");
  return fallback;
}

/** 用 peerId 做会话键：bot 私聊的 chatId 是 undefined，只有 peerId 可用 */
function peerKeyOf(m: Api.Message): string | undefined {
  const peer = (m as unknown as { peerId?: { userId?: unknown; chatId?: unknown; channelId?: unknown } }).peerId;
  if (peer?.userId != null) return `u:${peer.userId}`;
  if (peer?.chatId != null) return `c:${peer.chatId}`;
  if (peer?.channelId != null) return `ch:${peer.channelId}`;
  const chatId = (m as unknown as { chatId?: unknown }).chatId;
  return chatId != null ? `c:${chatId}` : undefined;
}

function errorText(e: unknown): string {
  if (e instanceof Error) return (e as Error & { errorMessage?: string }).errorMessage || e.message;
  return String(e);
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function formatTs(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", { timeZone: SH_TZ });
}

function sendViaBot(token: string, chatId: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true });
    const req = https.request(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { method: "POST", timeout: 15_000, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
      (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`Bot API ${res.statusCode}: ${clip(out, 200)}`))));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Bot API 请求超时")));
    req.on("error", reject);
    req.end(body);
  });
}

/** 配置目录不可用时回退到工作目录，避免插件直接加载失败 */
function resolveConfigFile(): string {
  try {
    return path.join(createDirectoryInAssets("checkin"), "checkin_config.json");
  } catch (e) {
    console.error("[CheckIn] 资源目录不可用，回退到工作目录:", e);
    const dir = path.join(process.cwd(), "data", "checkin");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "checkin_config.json");
  }
}

function prefixHint(): string {
  const all = getPrefixes();
  if (all.length <= 1) return "";
  return `\n\n<b>可用前缀</b>: ${all.map((p) => `<code>${escape(p)}</code>`).join(" ")}`;
}

/** 插件版本号：更新后发 help 即可确认是否生效 */
const PLUGIN_VERSION = "2.1.2";

function helpText(): string {
  const c = `${PREFIX}checkin`;
  return `<b>✅ CheckIn 自动签到</b>  <code>v${PLUGIN_VERSION}</code>

<b>▎开始使用</b>
<code>${c}</code> 立即签到全部
<code>${c} list</code> 目标列表（<b>编号</b>=序号）
<code>${c} test 编号</code> 测一个
<code>${c} settings</code> 配置与下次执行

<b>▎加目标</b>
<code>${c} add ID 名称 @bot 命令 [data:xxx|text:xxx]</code>
· 命令写行内，含空格用引号：'<code>/a b</code>'
· 先 /start 再签到：<code>/start &amp;&amp; /checkin</code>
· <code>data:</code>=按钮回调；<code>text:</code>=按钮文字（忽略 emoji）
· 回调不确定 → 先 <code>${c} debug 编号</code> 看真实按钮

<b>▎管目标</b>
<code>${c} del 编号</code> 删 · <code>toggle 编号</code> 启停
<code>${c} debug 编号</code> 查按钮（只观察不点击）
删除后编号重排，操作前先看 list

<b>▎改设置</b>
<code>${c} set time 10:00</code> 开始时间（上海）
<code>${c} set range 11:30</code> 结束时间，区间内随机；<code>off</code> 取消
<code>${c} set delay 5</code> 额外随机延迟 0~5 分
<code>${c} set bot Token ChatID</code> / <code>off</code> 汇总推送
<code>${c} set log ChatID</code> / <code>off</code> 账号推送
<code>${c} set ai AccountID Token</code> / <code>off</code> AI 判定
<code>${c} set ai model 模型ID</code> 换模型

<b>▎其他</b>
<code>${c} reset</code> 重置今日
<code>${c} reset targets</code> 恢复内置目标
<code>${c} help</code> 本帮助

<b>▎结果怎么看</b>
✅ 成功 · ❌ 失败 · ⚠️ 未知（看汇总原文）
已签过/明天再来/请勿重复 = 成功

<b>▎AI 判定</b>
默认关键词，不花钱。设了 CF AI 凭据后每条过 AI，更准；限流重试 3 次，仍失败自动退回关键词。凭据可用命令 <code>set ai</code> 或面板填。

<b>▎排查</b>
· 没反应：确认 @用户名正确、没被拉黑
· 找不到按钮：先 debug 看 data/text
· 定时没跑：settings 看下次执行时间
· WebApp/Cloudflare 验证型 bot 无法自动签到${prefixHint()}

<b>▎版本</b>
<code>v${PLUGIN_VERSION}</code> · 更新后核对此处，确认是否生效`;
}

class ConfigManager {
  private readonly file = resolveConfigFile();
  private data: CheckInConfig = this.load();

  constructor() {
    this.pruneRunClaims();
  }

  private load(): CheckInConfig {
    // 每次给一个全新的 targets 数组，避免和 DEFAULT_CONFIG 共享引用
    const base: CheckInConfig = { ...DEFAULT_CONFIG, targets: cloneTargets(DEFAULT_CONFIG.targets) };
    if (!fs.existsSync(this.file)) return base;

    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, "utf-8"));
    } catch (e) {
      console.error("[CheckIn] 配置读取失败，已隔离原文件:", e);
      this.quarantine();
      return base;
    }

    delete raw.currentRunTime;

    const conf: CheckInConfig = {
      ...base,
      ...(raw as Partial<CheckInConfig>),
      lastRunDate: normalizeDate(raw.lastRunDate),
      targets: [],
    };

    // 文件路径也要校验 targets（面板路径本来就有 validateTargets）
    if (raw.targets === undefined) {
      // 老配置没有 targets 字段：补内置列表；显式空数组则尊重用户清空
      conf.targets = cloneTargets(BUILTIN_TARGETS);
    } else {
      try {
        conf.targets = validateTargets(raw.targets);
      } catch (e) {
        console.error("[CheckIn] targets 非法，已隔离原文件:", e);
        this.quarantine();
      }
    }

    // 时间字段载入校验：非法值不再静默按 10:00 跑
    if (typeof conf.runTime !== "string") conf.runTime = DEFAULT_CONFIG.runTime;
    if (conf.runTimeEnd != null && typeof conf.runTimeEnd !== "string") conf.runTimeEnd = "";
    const delay = Number(conf.randomDelay);
    conf.randomDelay = Number.isFinite(delay) && delay >= 0 && delay <= MAX_DELAY ? Math.floor(delay) : 0;
    for (const k of ["logChat", "botToken", "pushChatId", "aiAccountId", "aiToken", "aiModel"] as const) {
      if (typeof conf[k] !== "string") conf[k] = "";
    }
    conf.nextRunAt =
      typeof conf.nextRunAt === "number" && Number.isFinite(conf.nextRunAt) ? conf.nextRunAt : undefined;
    conf.nextRunDate =
      typeof conf.nextRunDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(conf.nextRunDate)
        ? conf.nextRunDate
        : undefined;

    if (parseTime(conf.runTime) === null) {
      console.warn(`[CheckIn] runTime 非法(${conf.runTime})，回退默认 ${DEFAULT_CONFIG.runTime}`);
      conf.runTime = DEFAULT_CONFIG.runTime;
    }
    if (conf.runTimeEnd && parseTime(conf.runTimeEnd) === null) {
      console.warn(`[CheckIn] runTimeEnd 非法(${conf.runTimeEnd})，已清空`);
      conf.runTimeEnd = "";
    }
    if (conf.runTimeEnd && parseTime(conf.runTimeEnd) === parseTime(conf.runTime)) {
      console.warn("[CheckIn] runTimeEnd 与 runTime 相同，已清空");
      conf.runTimeEnd = "";
    }
    return conf;
  }

  /** 坏配置不直接覆盖，先留一份 .corrupt.<ts> 方便手工恢复 */
  private quarantine(): void {
    try {
      const bak = `${this.file}.corrupt.${Date.now()}`;
      fs.copyFileSync(this.file, bak);
      console.error(`[CheckIn] 原配置已备份到 ${bak}`);
    } catch (e) {
      console.error("[CheckIn] 隔离原配置失败:", e);
    }
  }

  get(): CheckInConfig {
    return this.data;
  }

  get filePath(): string {
    return this.file;
  }

  /** 从磁盘重读。多实例/多进程场景下内存状态会过期，每次 tick 前都重读一次 */
  reload(): void {
    this.data = this.load();
  }

  /**
   * 跨进程认领「某个窗口日只真正执行一次」。
   * 用 wx 原子创建锁文件，创建成功才算抢到；同一天第二次会拿到 EEXIST。
   * 锁按日期分文件，旧的定期清理，不会越积越多。
   */
  claimDaily(date: string): boolean {
    const lock = `${this.file}.run-${date}.lock`;
    try {
      fs.writeFileSync(lock, String(Date.now()), { encoding: "utf-8", mode: 0o600, flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      // 磁盘异常不该让签到彻底不跑，退回内存判断
      console.error("[CheckIn] 运行锁写入失败，按内存状态继续:", e);
      return true;
    }
  }

  /** 清掉 7 天前的认领锁 */
  private pruneRunClaims(): void {
    try {
      const dir = path.dirname(this.file);
      const base = path.basename(this.file) + ".run-";
      const cutoff = shDate(Date.now() - 7 * DAY);
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(base)) continue;
        const m = /\.run-(\d{4}-\d{2}-\d{2})\.lock$/.exec(name);
        if (m && m[1] < cutoff) fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch {
      /* 目录不存在或权限异常时忽略 */
    }
  }

  save(partial: Partial<CheckInConfig>): void {
    this.data = { ...this.data, ...partial };
    try {
      // tmp + rename 原子落盘；0600 防止同机读取 bot token
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: "utf-8", mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        /* 文件系统不支持时忽略 */
      }
    } catch (e) {
      console.error("[CheckIn] 配置保存失败:", e);
    }
  }
}

class CheckInPlugin extends Plugin {
  description = () => helpText();
  private readonly cfg = new ConfigManager();
  private timer: NodeJS.Timeout | null = this.startTicker();
  private running = false;
  /** 事件驱动的消息等待者，替代 getMessages 轮询 */
  private readonly waiters = new Set<MessageWaiter>();
  /** 每个会话最近的消息，防止 bot 回得比 waitForMessage 注册还快 */
  private readonly recent = new Map<string, Api.Message[]>();

  // 需要接收编辑事件：很多签到 bot 是编辑原消息出结果
  listenMessageHandlerIgnoreEdited = false;

  cleanup(): void {
    if (this.timer) clearInterval(this.timer);
    if (globalTicker === this.timer) globalTicker = null;
    this.timer = null;
    for (const w of this.waiters) clearTimeout(w.timer);
    this.waiters.clear();
    this.recent.clear();
  }

  /** 新实例接管全局定时器：同进程内永远只有一个 tick 在跑 */
  private startTicker(): NodeJS.Timeout {
    if (globalTicker) clearInterval(globalTicker);
    globalTicker = setInterval(() => void this.tick(), 30_000);
    return globalTicker;
  }

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    checkin: async (msg) => {
      const args = splitArgs(msg.message || "").slice(1);
      try {
        await this.dispatch(msg, (args[0] || "").toLowerCase(), args);
      } catch (e) {
        console.error("[CheckIn] 命令执行失败:", e);
        await this.edit(msg, `❌ 命令执行失败: ${escape(errorText(e))}`).catch(() => {});
      }
    },
  };

  /** 所有新消息/编辑都喂给等待者（事件驱动，不再轮询） */
  listenMessageHandler = async (msg: Api.Message) => {
    this.notifyMessage(msg);
  };

  private notifyMessage(msg: Api.Message): void {
    const key = peerKeyOf(msg);
    if (key) {
      const arr = this.recent.get(key) || [];
      arr.push(msg);
      if (arr.length > 30) arr.splice(0, arr.length - 30);
      this.recent.set(key, arr);
    }
    if (!this.waiters.size) return;
    for (const w of [...this.waiters]) {
      if (w.peerKey && key && w.peerKey !== key) continue;
      if (msg.id < w.minId) continue;
      if (!w.pick(msg)) continue;
      clearTimeout(w.timer);
      this.waiters.delete(w);
      w.resolve(msg);
    }
  }

  private waitForMessage(
    peerKey: string | undefined,
    minId: number,
    pick: (m: Api.Message) => boolean,
    timeout: number,
  ): Promise<Api.Message | undefined> {
    return new Promise((resolve) => {
      // 先看缓冲：bot 可能在 sendMessage 返回前就已经回了。
      // 从后往前找，消息被编辑时会存多个版本，优先取最新的编辑态。
      if (peerKey) {
        const arr = this.recent.get(peerKey) || [];
        for (let i = arr.length - 1; i >= 0; i--) {
          const m = arr[i];
          if (m.id >= minId && pick(m)) return resolve(m);
        }
      }
      const waiter = {} as MessageWaiter;
      waiter.peerKey = peerKey;
      waiter.minId = minId;
      waiter.pick = pick;
      waiter.resolve = resolve;
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(undefined);
      }, timeout);
      this.waiters.add(waiter);
    });
  }

  private async dispatch(msg: Api.Message, action: string, args: string[]): Promise<void> {
    switch (action) {
      case "":
        return this.runManual(msg);
      case "help":
        return this.edit(msg, helpText());
      case "add":
        return this.startAdd(msg, args);
      case "del":
        return this.deleteTarget(msg, args[1]);
      case "list":
        return this.edit(msg, this.listText());
      case "toggle":
        return this.toggleTarget(msg, args[1]);
      case "test":
        return this.testTarget(msg, args[1]);
      case "debug":
        return this.debugTarget(msg, args[1]);
      case "set":
        return this.edit(msg, this.applySetting((args[1] || "").toLowerCase(), args[2], args[3]));
      case "settings":
        return this.edit(msg, this.settingsText());
      case "reset": {
        if ((args[1] || "").toLowerCase() === "targets") {
          this.cfg.save({ targets: cloneTargets(BUILTIN_TARGETS) });
          return this.edit(msg, `✅ 已恢复内置 ${BUILTIN_TARGETS.length} 个签到目标`);
        }
        this.cfg.save({ lastRunDate: "" });
        this.reschedule();
        return this.edit(msg, `✅ 已重置今日状态\n下次执行: ${this.nextRunText()}`);
      }
      default:
        return this.edit(msg, `❌ 未知命令，使用 <code>${PREFIX}checkin help</code> 查看帮助`);
    }
  }

  // ── 命令 ──

  private async runManual(msg: Api.Message): Promise<void> {
    if (!this.cfg.get().targets.some((t) => t.enabled)) {
      return this.edit(msg, `❌ 没有启用的签到目标，先用 <code>${PREFIX}checkin add</code> 添加`);
    }
    if (this.running) return this.edit(msg, "⏳ 签到任务正在执行");
    // 先占锁再 await edit，避免这期间定时任务抢跑
    this.running = true;
    void (async () => {
      try {
        await this.edit(msg, "🚀 开始执行所有签到任务...");
        const sent = await this.runAllSigns("手动触发", msg.chatId?.toString(), true);
        if (sent) await msg.delete({ revoke: true });
      } catch (e) {
        console.error("[CheckIn] 手动签到失败:", e);
      } finally {
        this.running = false;
      }
    })();
  }

  private async startAdd(msg: Api.Message, args: string[]): Promise<void> {
    const parsed = parseAddArgs(args);
    if (!parsed) {
      return this.edit(
        msg,
        `❌ 格式: <code>${PREFIX}checkin add [ID] [名称] [@目标] [命令] [data:回调|text:按钮]</code>\n命令含空格请用引号包住`,
      );
    }
    const { id, name, target, command, matcher } = parsed;
    const targets = [...this.cfg.get().targets];
    const next: SignTarget = { id, name, target, command, ...matcher, enabled: true };
    const i = targets.findIndex((t) => t.id === id);
    if (i >= 0) targets[i] = next;
    else targets.push(next);
    this.cfg.save({ targets });

    const extra = matcher.callbackData
      ? `\n回调: ${escape(matcher.callbackData)}`
      : matcher.buttonText
        ? `\n按钮: ${escape(matcher.buttonText)}`
        : "";
    await this.edit(
      msg,
      `✅ 已${i >= 0 ? "更新" : "添加"}签到目标 <b>${escape(name)}</b> (${escape(id)})\n目标: ${escape(target)}\n命令: <code>${escape(command)}</code>${extra}`,
    );
  }

  /** 按 list 里的序号（1 开始）或 ID 找目标；纯数字 1~N 优先当编号 */
  private resolveTarget(arg?: string): { target: SignTarget; index: number } | null {
    if (!arg) return null;
    const targets = this.cfg.get().targets;
    const n = Number(arg);
    if (Number.isInteger(n) && n >= 1 && n <= targets.length) {
      return { target: targets[n - 1], index: n - 1 };
    }
    const i = targets.findIndex((t) => t.id === arg);
    return i >= 0 ? { target: targets[i], index: i } : null;
  }

  private async deleteTarget(msg: Api.Message, arg?: string): Promise<void> {
    if (!arg) return this.edit(msg, `❌ 格式: <code>${PREFIX}checkin del [编号]</code>`);
    const hit = this.resolveTarget(arg);
    if (!hit) return this.edit(msg, `❌ 未找到编号/ID: ${escape(arg)}`);
    const targets = this.cfg.get().targets.filter((_, i) => i !== hit.index);
    this.cfg.save({ targets });
    await this.edit(
      msg,
      `✅ 已删除 #${hit.index + 1} <b>${escape(hit.target.name)}</b> (${escape(hit.target.id)})`,
    );
  }

  private async toggleTarget(msg: Api.Message, arg?: string): Promise<void> {
    if (!arg) return this.edit(msg, `❌ 格式: <code>${PREFIX}checkin toggle [编号]</code>`);
    const hit = this.resolveTarget(arg);
    if (!hit) return this.edit(msg, `❌ 未找到编号/ID: ${escape(arg)}`);
    const targets = this.cfg.get().targets.map((t, i) => (i === hit.index ? { ...t, enabled: !t.enabled } : t));
    const t = targets[hit.index];
    this.cfg.save({ targets });
    await this.edit(
      msg,
      `✅ #${hit.index + 1} 已${t.enabled ? "启用" : "禁用"}: ${escape(t.name)} (${escape(t.id)})`,
    );
  }

  private async testTarget(msg: Api.Message, arg?: string): Promise<void> {
    if (!arg) return this.edit(msg, `❌ 格式: <code>${PREFIX}checkin test [编号]</code>`);
    const hit = this.resolveTarget(arg);
    if (!hit) return this.edit(msg, `❌ 未找到编号/ID: ${escape(arg)}`);
    const t = hit.target;
    if (this.running) return this.edit(msg, "⏳ 签到任务正在执行，稍后再试");
    this.running = true;
    try {
      await this.edit(msg, `🚀 正在测试 #${hit.index + 1} ${escape(t.name)}...`);
      const r = await this.runSingleSign(t);
      const icon = r.status === "success" ? "✅" : r.status === "failure" ? "❌" : "⚠️";
      const label = r.status === "success" ? "成功" : r.status === "failure" ? "失败" : "结果未知";
      await this.edit(
        msg,
        `${icon} <b>#${hit.index + 1} ${escape(t.name)}</b> 测试${label}\n\n${escape(clip(r.message, MAX_TEXT))}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** 调试：发一次命令，列出 bot 回复里所有按钮的文字与 data（只观察，不点击） */
  private async debugTarget(msg: Api.Message, arg?: string): Promise<void> {
    if (!arg) return this.edit(msg, `❌ 格式: <code>${PREFIX}checkin debug [编号]</code>`);
    const hit = this.resolveTarget(arg);
    if (!hit) return this.edit(msg, `❌ 未找到编号/ID: ${escape(arg)}`);
    const t = hit.target;
    if (this.running) return this.edit(msg, "⏳ 签到任务正在执行，稍后再试");
    this.running = true;
    try {
      const client = await getGlobalClient();
      if (!client) return this.edit(msg, "❌ 客户端未初始化");
      const steps = t.command.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
      await this.edit(msg, `🔍 #${hit.index + 1} ${escape(t.name)}：发送「${escape(t.command)}」，观察 10 秒...`);
      let sent: Api.Message | undefined;
      for (let i = 0; i < steps.length; i++) {
        if (i) await sleep(800);
        sent = await client.sendMessage(t.target, { message: steps[i] });
      }
      const peerKey = sent ? peerKeyOf(sent) : undefined;
      // 等第一条回复（按钮通常在第一条或第二条），再等 3 秒收集更多
      await this.waitForMessage(peerKey, sent?.id ?? 0, (m) => !m.out, REPLY_TIMEOUT);
      await sleep(3000);

      const lines: Array<{ text: string; data: string | null }> = [];
      const seen = new Set<string>();
      if (peerKey) {
        for (const m of this.recent.get(peerKey) || []) {
          if (m.out || (sent && m.id < sent.id)) continue;
          const rows = (m.replyMarkup as { rows?: Array<{ buttons: Array<{ text: string; type?: { data?: unknown } }> }> } | undefined)?.rows || [];
          for (const row of rows) {
            for (const b of row.buttons) {
              const key = `${b.text}\u0000${b.type?.data ? Buffer.from(b.type.data as Uint8Array).toString("utf-8") : ""}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const raw = b.type?.data;
              const data = raw
                ? Buffer.isBuffer(raw)
                  ? raw.toString("utf-8")
                  : typeof raw === "string"
                    ? raw
                    : Buffer.from(raw as Uint8Array).toString("utf-8")
                : null;
              lines.push({ text: b.text || "(无文字)", data: data });
            }
          }
        }
      }
      if (!lines.length) {
        return this.edit(
          msg,
          `🔍 #${hit.index + 1} ${escape(t.name)}：10 秒内未收到带按钮的回复（或该 bot 不用按钮）`,
        );
      }
      const out =
        `🔍 <b>#${hit.index + 1} ${escape(t.name)} 按钮</b>\n` +
        lines.map((b) =>
          `· <b>${escape(b.text || "(无文字)")}</b>\n` +
          `   data: <code>${escape(b.data ?? "(无)")}</code>\n` +
          `   text 匹配值: <code>${escape(normalizeButtonText(b.text || ""))}</code>`,
        ).join("\n");
      await this.edit(msg, clip(out, MAX_TEXT));
    } finally {
      this.running = false;
    }
  }

  /** 应用设置并返回结果文本 */
  private applySetting(key: string, value?: string, extra?: string): string {
    const conf = this.cfg.get();
    const off = !value || value.toLowerCase() === "off";
    switch (key) {
      case "time": {
        const start = parseTime(value);
        if (start === null) return "❌ 格式错误，请使用 HH:MM（例如 10:30）";
        if (conf.runTimeEnd && parseTime(conf.runTimeEnd) === start) return "❌ 开始时间不能与结束时间相同";
        this.cfg.save({ runTime: formatTime(start) });
        break;
      }
      case "range": {
        if (off) {
          this.cfg.save({ runTimeEnd: "" });
          break;
        }
        const end = parseTime(value);
        if (end === null) return "❌ 格式错误，请使用 HH:MM（例如 11:30），或 off 清除";
        if (end === parseTime(conf.runTime)) return "❌ 结束时间不能与开始时间相同";
        this.cfg.save({ runTimeEnd: formatTime(end) });
        break;
      }
      case "delay": {
        const n = Number(value);
        if (!value || !Number.isInteger(n) || n < 0 || n > MAX_DELAY) return `❌ 请输入 0-${MAX_DELAY} 之间的分钟数`;
        this.cfg.save({ randomDelay: n });
        break;
      }
      case "bot": {
        if (off) {
          this.cfg.save({ botToken: "", pushChatId: "" });
          return "✅ 已关闭 Bot 推送";
        }
        if (!extra) return `❌ 格式: <code>${PREFIX}checkin set bot [Token] [ChatID]</code>，或 off 关闭`;
        this.cfg.save({ botToken: value, pushChatId: extra });
        return `✅ Bot 推送已设置 → ${escape(extra)}`;
      }
      case "ai": {
        // set ai [AccountID] [Token]  一键设置（两个参数）
        // set ai account [id] / set ai token [token] / set ai model [id] 单项设置
        const sub = (value || "").toLowerCase();
        if (sub === "off") {
          this.cfg.save({ aiAccountId: "", aiToken: "", aiModel: "" });
          return "✅ 已关闭 AI 判定（回到关键词）";
        }
        if (sub === "account" || sub === "token" || sub === "model") {
          const val = (extra || "").trim();
          if (!val) return `❌ 格式: <code>${PREFIX}checkin set ai ${sub} [值]</code>`;
          const key = sub === "account" ? "aiAccountId" : sub === "token" ? "aiToken" : "aiModel";
          this.cfg.save({ [key]: val });
          return `✅ AI ${sub} 已设置${sub === "token" ? "（掩码显示）" : `: ${escape(val)}`}`;
        }
        // 两参数：account + token
        if (!value || !extra) {
          return `❌ 格式: <code>${PREFIX}checkin set ai [AccountID] [Token]</code>\n或 <code>set ai account|token|model [值]</code>，off 关闭`;
        }
        this.cfg.save({ aiAccountId: value, aiToken: extra });
        return `✅ AI 已设置：Account ${escape(value)} + Token（掩码显示）。<code>${PREFIX}checkin settings</code> 查看状态`;
      }
      case "log":
        this.cfg.save({ logChat: off ? "" : value });
        return off ? "✅ 已清除日志聊天" : `✅ 日志聊天已设置为: ${escape(value)}`;
      default:
        return "❌ 未知设置项，支持 time, range, delay, bot, log, ai";
    }
    this.reschedule();
    return `✅ 执行时间: ${escape(this.windowText())}\n下次执行: ${this.nextRunText()}`;
  }

  // ── 调度 ──

  private reschedule(): void {
    const plan = planNextRun(Date.now(), this.cfg.get());
    this.cfg.save({ nextRunAt: plan.at, nextRunDate: plan.date });
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    try {
      // 决策前重读磁盘：别的实例或进程可能已经跑过今天
      this.cfg.reload();
      const conf = this.cfg.get();
      if (!conf.nextRunAt || !conf.nextRunDate || conf.nextRunDate <= conf.lastRunDate) return this.reschedule();
      // 用窗口结束时间判断补跑，跨天窗口在午夜后仍能补
      const end = windowOf(conf.nextRunDate, conf.runTime, conf.runTimeEnd)[1];
      const state = dueState(Date.now(), conf.nextRunAt, end);
      if (state === "wait") return;
      // 跨进程认领：同一个窗口日只允许真正执行一次
      const claimed = state === "run" && this.cfg.claimDaily(conf.nextRunDate);
      if (state === "run" && !claimed) {
        console.warn(`[CheckIn] ${conf.nextRunDate} 已被其他实例/进程认领，本次跳过`);
      }
      // 先落盘再执行，执行中重启也不会重复签到
      this.cfg.save({ lastRunDate: conf.nextRunDate });
      this.reschedule();
      if (claimed && conf.targets.some((t) => t.enabled)) await this.runAllSigns("自动定时任务");
    } catch (e) {
      console.error("[CheckIn] 定时任务出错:", e);
    }
  }

  // ── 签到 ──

  private async runAllSigns(source: string, fallbackPeer?: string, alreadyLocked = false): Promise<boolean> {
    if (this.running && !alreadyLocked) return false;
    this.running = true;
    try {
      const results: Array<{ target: SignTarget; result: SignResult }> = [];
      for (const t of this.cfg.get().targets.filter((x) => x.enabled)) {
        if (results.length) await sleep(2000);
        results.push({ target: t, result: await this.runSingleSign(t) });
      }
      return await this.report(source, results, fallbackPeer);
    } finally {
      this.running = false;
    }
  }

  private async report(
    source: string,
    results: Array<{ target: SignTarget; result: SignResult }>,
    fallbackPeer?: string,
  ): Promise<boolean> {
    const ok = results.filter((x) => x.result.status === "success").length;
    const fail = results.filter((x) => x.result.status === "failure").length;
    const unknown = results.length - ok - fail;
    let summary =
      `🤖 <b>CheckIn 签到汇总</b>\n` +
      `时间: ${formatTs(Date.now())}\n` +
      `来源: ${escape(source)}\n` +
      `结果: ${ok} 成功 / ${fail} 失败${unknown ? ` / ${unknown} 未知` : ""}\n\n`;
    for (const [i, x] of results.entries()) {
      const icon = x.result.status === "success" ? "✅" : x.result.status === "failure" ? "❌" : "⚠️";
      const line = `${icon} <b>${i + 1}. ${escape(x.target.name)}</b>\n   ${escape(clip(x.result.message, 200))}\n`;
      if (summary.length + line.length > MAX_TEXT) {
        summary += "…";
        break;
      }
      summary += line;
    }

    const conf = this.cfg.get();
    if (conf.botToken && conf.pushChatId) {
      try {
        await sendViaBot(conf.botToken, conf.pushChatId, summary);
        return true;
      } catch (e) {
        console.error("[CheckIn] Bot 推送失败，改用账号推送:", e);
      }
    }
    const peer = conf.logChat || fallbackPeer;
    if (!peer) {
      console.warn("[CheckIn] 未配置 Bot 推送或日志聊天，签到汇总未发送");
      return false;
    }
    try {
      const client = await getGlobalClient();
      await client.sendMessage(peer, { message: summary, parseMode: "html", linkPreview: false });
      return true;
    } catch (e) {
      console.error("[CheckIn] 账号推送失败:", e);
      return false;
    }
  }

  private async runSingleSign(target: SignTarget): Promise<SignResult> {
    try {
      const client = await getGlobalClient();
      if (!client) return { status: "failure", message: "客户端未初始化" };
      // 支持 "/start && /checkin" 两步命令：依次发送，以最后一条为基准等结果
      const steps = target.command
        .split(/\s*&&\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      let sent: Api.Message | undefined;
      for (let i = 0; i < steps.length; i++) {
        if (i) await sleep(800);
        sent = await client.sendMessage(target.target, { message: steps[i] });
      }
      if (!sent) return { status: "failure", message: "签到命令为空" };
      const peerKey = peerKeyOf(sent);
      const needButton = hasMatcher(target);

      // 事件驱动等待；无按钮目标跳过中间态，按钮目标不套 INTERIM 过滤
      const first = await this.waitForMessage(
        peerKey,
        sent.id,
        (m) => {
          if (m.out) return false;
          if (!needButton) return !INTERIM_RE.test(m.message || "");
          return !!findCallbackData(m, target);
        },
        REPLY_TIMEOUT,
      );
      if (!first) {
        return { status: "failure", message: needButton ? "未收到带签到按钮的回复" : "未收到签到回复" };
      }
      if (!needButton) {
        const text = first.message || "已收到回复";
        return { status: await classifyAsync(text, this.cfg.get()), message: text };
      }

      // ── 菜单式 bot 的关键修复 ──
      // 乐蛙这类 bot 的 /start 会分多次发消息/编辑消息，才把完整菜单准备好。
      // 「先 debug 再 test 能成功」正是因为 debug 多等了 3 秒并重新扫了缓冲。
      // 这里复刻那条已验证成功的路径：短暂等待后从缓冲取最新的带按钮版本再点。
      await sleep(2500);
      let clickMsg = first;
      let clickData = findCallbackData(first, target);
      if (peerKey) {
        const arr = this.recent.get(peerKey) || [];
        for (let i = arr.length - 1; i >= 0; i--) {
          const m = arr[i];
          if (m.out || m.id < sent.id) continue;
          const d = findCallbackData(m, target);
          if (d) { clickMsg = m; clickData = d; break; }
        }
      }
      if (!clickData) {
        return { status: "failure", message: "#诊断 等待后缓冲里已无匹配按钮（first.id=" + first.id + "）" };
      }

      let answer = "";
      let clickErr = "";
      try {
        const res = await client.invoke(
          new Api.messages.GetBotCallbackAnswer({ peer: target.target, msgId: clickMsg.id, data: clickData }),
        );
        answer = res.message || "";
      } catch (e) {
        clickErr = errorText(e) || String(e);
        // 机器人不应答回调时 Telegram 报超时，按钮其实已生效
        if (!/BOT_RESPONSE_TIMEOUT/.test(clickErr)) throw e;
      }

      // 点击后再等几秒，优先用 bot 的详细回复（如「🎉 签到成功 | 5 k币」）
      // 覆盖 callback 弹窗那句没信息量的「✔️ Done!」
      // 注意：很多菜单式 bot（如乐蛙）是「编辑同一条消息」出结果，
      // 而不是发新消息。旧条件 m.id > first.id 会漏掉这种编辑态回复，
      // 所以放宽为「本次命令之后的任何非 out、非中间态消息」。
      // 发新消息回复的 bot 本来就满足 id > first.id，行为不变。
      // 排除 first 的「原始菜单文本」本身（缓冲里会命中它），
      // 但接受它的编辑态——菜单式 bot 点击后是编辑原消息出结果。
      const firstText = first.message || "";
      const firstEdit = (first as { editDate?: number }).editDate;
      const reply = await this.waitForMessage(
        peerKey,
        sent.id,
        (m) => {
          if (m.out || INTERIM_RE.test(m.message || "")) return false;
          // 新消息（id 更大）直接算；同 id 要看是不是编辑后的新版本
          if (m.id > first.id) return true;
          if (m.id === first.id) {
            const txt = m.message || "";
            const ed = (m as { editDate?: number }).editDate;
            return txt !== firstText || (!!ed && ed !== firstEdit);
          }
          return false;
        },
        answer ? 3000 : REPLY_TIMEOUT,
      );
      if (reply?.message) return { status: await classifyAsync(reply.message, this.cfg.get()), message: reply.message };
      if (answer) return { status: await classifyAsync(answer, this.cfg.get()), message: answer };
      return {
        status: "unknown",
        message: `已点击签到按钮${clickErr ? `，回调异常: ${escape(clip(clickErr, 80))}` : "，未收到结果回复"}（点击 msgId=${clickMsg.id}）`,
      };
    } catch (e) {
      return { status: "failure", message: errorText(e) || "执行失败" };
    }
  }

  // ── 展示 ──

  private async edit(msg: Api.Message, text: string): Promise<void> {
    await msg.edit({ text, parseMode: "html", linkPreview: false });
  }

  private windowText(): string {
    const { runTime, runTimeEnd } = this.cfg.get();
    if (!runTimeEnd) return `每天 ${runTime}`;
    const cross = (parseTime(runTimeEnd) ?? 0) < (parseTime(runTime) ?? 0);
    return `每天 ${runTime} ~ ${cross ? "次日 " : ""}${runTimeEnd} 随机`;
  }

  private nextRunText(): string {
    const at = this.cfg.get().nextRunAt;
    return at ? formatTs(at) : "未计划";
  }

  private listText(): string {
    const targets = this.cfg.get().targets;
    if (!targets.length) return "📝 当前没有签到目标";
    const enabled = targets.filter((t) => t.enabled).length;
    let out = `📝 <b>签到目标</b> (${enabled}/${targets.length} 启用)\n用编号操作：del / toggle / test [编号]\n\n`;
    for (const [i, t] of targets.entries()) {
      const m = t.callbackData ? `\n   回调: ${escape(t.callbackData)}` : t.buttonText ? `\n   按钮: ${escape(t.buttonText)}` : "";
      const block = `${t.enabled ? "🟢" : "🔴"} <b>${i + 1}. ${escape(t.name)}</b>\n   ID: ${escape(t.id)}\n   目标: ${escape(t.target)}\n   命令: <code>${escape(t.command)}</code>${m}\n\n`;
      // 目标多时裁剪，避免超过 Telegram 4096 被拒
      if (out.length + block.length > MAX_TEXT) {
        out += "…（列表过长，已截断）";
        break;
      }
      out += block;
    }
    return out.trimEnd();
  }

  private settingsText(): string {
    const c = this.cfg.get();
    return (
      `⚙️ <b>CheckIn 配置</b>\n\n` +
      `⏰ 执行时间: ${escape(this.windowText())}\n` +
      `🎲 额外随机延迟: ${c.randomDelay} 分钟\n` +
      `📅 下次执行: ${this.nextRunText()}\n` +
      `🗓 上次执行: ${escape(c.lastRunDate || "无")}\n` +
      `🤖 Bot 推送: ${c.botToken ? `已配置 → ${escape(c.pushChatId)}` : "未配置"}\n` +
      `🧠 AI 判定: ${getAiConfig(c).enabled ? `已启用 (${getAiConfig(c).model}${c.aiToken ? "，面板配置" : "，环境变量"})` : "未启用（面板填 CF Account ID + CF API Token，或设环境变量）"}\n` +
      `📝 日志聊天: ${escape(c.logChat || "未设置")}\n` +
      `🎯 启用目标: ${c.targets.filter((t) => t.enabled).length}/${c.targets.length}\n` +
      `🏷 版本: <code>v${PLUGIN_VERSION}</code>`
      );
  }

  // ── 面板 ──

  panelAdapter: PanelSettingsAdapter = {
    id: "checkin",
    title: "checkin",
    description: "定时自动签到：时间窗口、推送、AI 判定、签到目标。详细命令用法发 help 查看。",
    category: "插件配置",
    icon: "✅",
    getSchema: (): PanelSettingField[] => [
      { key: "runTime", label: "开始时间", type: "string", placeholder: "10:00", default: "10:00", description: "每日执行时间 HH:MM（上海时间）" },
      { key: "runTimeEnd", label: "结束时间", type: "string", placeholder: "11:30", description: "填写后在开始和结束之间随机执行，早于开始时间表示跨天；留空为固定时间" },
      { key: "randomDelay", label: "额外随机延迟（分钟）", type: "number", min: 0, max: MAX_DELAY, default: 0, description: "在计划时刻后再随机等待 0~N 分钟（不会超出执行窗口）" },
      { key: "logChat", label: "日志聊天", type: "string", placeholder: "@channel 或 -100xxxxxx", description: "未配置 Bot 推送时，汇总由账号发到这里" },
      { key: "botToken", label: "Bot Token", type: "password", secret: true, description: "可选；留空或保持 *** 表示不修改，填 off 清除" },
      { key: "pushChatId", label: "Bot 推送 Chat ID", type: "string", placeholder: "-100xxxxxx", description: "配合 Bot Token 使用" },
      { key: "aiAccountId", label: "CF Account ID", type: "string", placeholder: "留空则用环境变量", description: "可选：Cloudflare Account ID。填了才启用 AI 判定，不填自动用环境变量 CF_ACCOUNT_ID" },
      { key: "aiToken", label: "CF API Token", type: "password", secret: true, description: "可选：Cloudflare API Token（需 Workers AI 权限）。留空或 *** 表示不修改，off 清除；不填则用环境变量 CF_API_TOKEN" },
      { key: "aiModel", label: "AI 模型", type: "string", placeholder: AI_DEFAULT_MODEL, description: "可选：Workers AI 模型 ID，留空用默认 " + AI_DEFAULT_MODEL },
      {
        key: "targets",
        label: "签到目标",
        type: "textarea",
        description: "JSON 数组，每项包含 id、name、target、command，可选 callbackData 或 buttonText，以及 enabled",
      },
    ],
    getValues: (): Record<string, unknown> => {
      const c = this.cfg.get();
      return {
        runTime: c.runTime,
        runTimeEnd: c.runTimeEnd || "",
        randomDelay: c.randomDelay,
        logChat: c.logChat,
        // 不再把 token 明文交给面板客户端
        botToken: c.botToken ? `***${c.botToken.slice(-4)}` : "",
        pushChatId: c.pushChatId,
        aiAccountId: c.aiAccountId,
        // aiToken 也掩码；面板里显示 *** 表示已有值
        aiToken: c.aiToken ? `***${c.aiToken.slice(-4)}` : "",
        aiModel: c.aiModel,
        targets: JSON.stringify(c.targets, null, 2),
      };
    },
    setValues: (patch: Record<string, unknown>): void => {
      const clean: Record<string, unknown> = { ...patch };
      // 掩码/空值不覆盖真实 token；off 表示清除
      if (typeof clean.botToken === "string") {
        const t = clean.botToken.trim();
        if (t === "off") clean.botToken = "";
        else if (t === "" || t.startsWith("***")) delete clean.botToken;
      }
      // aiToken 同样：掩码/空值不覆盖，off 清除
      if (typeof clean.aiToken === "string") {
        const t = clean.aiToken.trim();
        if (t === "off") clean.aiToken = "";
        else if (t === "" || t.startsWith("***")) delete clean.aiToken;
      }
      const updates = this.parsePanelPatch(clean);
      this.cfg.save(updates);
      if (updates.runTime !== undefined || updates.runTimeEnd !== undefined || updates.randomDelay !== undefined) this.reschedule();
    },
  };

  private parsePanelPatch(patch: Record<string, unknown>): Partial<CheckInConfig> {
    const updates: Partial<CheckInConfig> = {};
    const str = (k: string) => (typeof patch[k] === "string" ? (patch[k] as string).trim() : undefined);

    const runTime = str("runTime");
    if (runTime !== undefined) {
      const v = parseTime(runTime);
      if (v === null) throw new Error("开始时间格式应为 HH:MM");
      updates.runTime = formatTime(v);
    }
    const runTimeEnd = str("runTimeEnd");
    if (runTimeEnd !== undefined) {
      const v = parseTime(runTimeEnd);
      if (runTimeEnd && v === null) throw new Error("结束时间格式应为 HH:MM");
      updates.runTimeEnd = v === null ? "" : formatTime(v);
    }
    const start = updates.runTime ?? this.cfg.get().runTime;
    const end = updates.runTimeEnd ?? this.cfg.get().runTimeEnd;
    if (end && parseTime(end) === parseTime(start)) throw new Error("结束时间不能与开始时间相同");

    if (patch.randomDelay !== undefined) {
      const n = Number(patch.randomDelay);
      if (!Number.isInteger(n) || n < 0 || n > MAX_DELAY) throw new Error(`随机延迟应为 0-${MAX_DELAY} 的整数`);
      updates.randomDelay = n;
    }
    for (const k of ["logChat", "botToken", "pushChatId", "aiAccountId", "aiToken", "aiModel"] as const) {
      const v = str(k);
      if (v !== undefined) updates[k] = v;
    }
    const targets = str("targets");
    if (targets !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(targets || "[]");
      } catch {
        throw new Error("签到目标不是合法 JSON");
      }
      updates.targets = validateTargets(parsed);
    }
    return updates;
  }
}

export default new CheckInPlugin();
