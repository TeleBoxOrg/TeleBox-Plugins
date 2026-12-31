import { Plugin } from "@utils/pluginBase";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { htmlEscape as escape } from "@utils/htmlEscape";
import { Api } from "teleproto";
import * as fs from "fs";
import * as path from "path";

// 自动延长插件：盯着指定机器人的到期通知，在关机前自动点“延长使用”类按钮。
// 适用场景：实例/服务到期前机器人发一条带延长按钮的消息，点一次延长固定时长（如 72 小时），可反复延长。
// 按钮只在到期通知消息上出现、点完就消失，所以靠三条路找按钮：
// 1. 监听新消息（到期通知一来就记下）；2. 定期扫描机器人对话；3. 到点后每分钟扫到按钮出现为止。
// 点成功后按机器人回复的新关机时间排下一次，并发回执到收藏夹。

const PREFIX = getPrefixes()[0] || ".";
const TICK_MS = 30_000;
const SCAN_EVERY_MS = 30 * 60_000; // 到点前定期扫描间隔
const RETRY_MS = 60_000; // 到点后没找到按钮/失败时的重试间隔
const GIVE_UP_AFTER_MS = 3 * 24 * 3600_000; // 关机后 3 天还没点上就停重试（只发提醒）

// __PURE_START__
// 纯函数（无类型标注，方便本地抽取测试）
function parseShanghaiDateTime(text: string | undefined): number | null {
  const m = /(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text || "");
  if (!m) return null;
  const ts =
    Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - 8 * 3600_000;
  return Number.isFinite(ts) ? ts : null;
}

function parseShutdownDateTime(text: string | undefined): number | null {
  const t = text || "";
  const idx = t.lastIndexOf("已延长");
  // 已延长消息里同时有原到期时间和新关机时间，要取“已延长”后面的那个
  if (idx >= 0) return parseShanghaiDateTime(t.slice(idx));
  return parseShanghaiDateTime(t);
}

function decideClickAt(
  shutdownAt: number | null,
  now: number,
  leadMs: number,
): number {
  if (!shutdownAt) return now;
  const at = shutdownAt - leadMs;
  return at > now ? at : now;
}

function nextScheduleAfterSuccess(
  clickAt: number,
  replyText: string,
  extendMs: number,
  leadMs: number,
): { shutdownAt: number; nextClickAt: number } {
  const parsed = parseShutdownDateTime(replyText);
  const shutdownAt = parsed && parsed > clickAt ? parsed : clickAt + extendMs;
  return { shutdownAt, nextClickAt: shutdownAt - leadMs };
}

function formatShanghai(ts: number | null | undefined): string {
  if (!ts) return "未知";
  return new Date(ts).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
}
// __PURE_END__

interface ExtendTarget {
  id: string;
  /** 机器人 @用户名（不带 @）或显示名 */
  bot: string;
  /** 到期通知里必须包含的关键词，如实例名 */
  keyword: string;
  /** 按钮文字包含此词才点，默认“延长” */
  buttonText: string;
  /** 点一次延长多少小时（机器人回复没写新时间时用它推算） */
  extendHours: number;
  /** 关机前多少分钟点 */
  leadMinutes: number;
  enabled: boolean;
  peerId: string;
  username: string;
  shutdownAt: number;
  nextClickAt: number;
  pendingMsgId: number;
  pendingButtonText: string;
  lastScanAt: number;
  lastScanResult: string;
  lastAttemptAt: number;
  lastClickAt: number;
  lastClickedMsgKey: string;
  lastResult: string;
  lastFailureNoticeAt: number;
}

interface AutoExtendConfig {
  targets: ExtendTarget[];
}

function newTarget(partial: Partial<ExtendTarget>): ExtendTarget {
  return {
    id: "",
    bot: "",
    keyword: "",
    buttonText: "延长",
    extendHours: 72,
    leadMinutes: 45,
    enabled: true,
    peerId: "",
    username: "",
    shutdownAt: 0,
    nextClickAt: 0,
    pendingMsgId: 0,
    pendingButtonText: "",
    lastScanAt: 0,
    lastScanResult: "尚未扫描",
    lastAttemptAt: 0,
    lastClickAt: 0,
    lastClickedMsgKey: "",
    lastResult: "",
    lastFailureNoticeAt: 0,
    ...partial,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function errorText(e: unknown): string {
  if (e instanceof Error)
    return (e as Error & { errorMessage?: string }).errorMessage || e.message;
  return String(e);
}

function findButton(
  msg: Api.Message,
  buttonText: string,
): { text: string; data: Buffer } | undefined {
  const markup = msg.replyMarkup;
  if (!(markup instanceof Api.ReplyInlineMarkup)) return undefined;
  for (const row of markup.rows) {
    for (const b of row.buttons) {
      if (!(b.type instanceof Api.InlineButtonTypeCallback)) continue;
      if (b.text.includes(buttonText)) return { text: b.text, data: b.type.data };
    }
  }
  return undefined;
}

class ConfigManager {
  private readonly file = path.join(
    createDirectoryInAssets("autoextend"),
    "autoextend_config.json",
  );
  private data: AutoExtendConfig = this.load();

  private load(): AutoExtendConfig {
    try {
      if (!fs.existsSync(this.file)) return { targets: [] };
      const raw = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      if (Array.isArray(raw.targets)) {
        return { targets: raw.targets.map((t: any) => newTarget(t)) };
      }
      return { targets: [] };
    } catch (e) {
      console.error("[autoextend] 配置读取失败:", e);
      return { targets: [] };
    }
  }

  get(): AutoExtendConfig {
    return this.data;
  }

  save(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), "utf-8");
    } catch (e) {
      console.error("[autoextend] 配置保存失败:", e);
    }
  }
}

function helpText(): string {
  return [
    `<b>⏰ 自动延长 autoextend</b>`,
    `盯着机器人到期通知，关机前自动点“延长”按钮，点完排下一轮并回执到收藏夹。`,
    ``,
    `<code>${PREFIX}autoextend</code> 查看全部目标状态`,
    `<code>${PREFIX}autoextend add [ID] [机器人@用户名] [关键词] [按钮词] [延长小时]</code>`,
    `例: <code>${PREFIX}autoextend add ct083 @AliShuShuBot ct083 延长 72</code>`,
    `<code>${PREFIX}autoextend del [ID]</code> 删除目标`,
    `<code>${PREFIX}autoextend toggle [ID]</code> 启用/停用`,
    `<code>${PREFIX}autoextend scan [ID]</code> 立即扫描（只读，不点击）`,
    `<code>${PREFIX}autoextend clicknow [ID]</code> 立即点一次（从现在起延长）`,
    `<code>${PREFIX}autoextend set [ID] lead [分钟]</code> 关机前多少分钟点（默认 45）`,
    `<code>${PREFIX}autoextend set [ID] hours [小时]</code> 点一次延长多少小时（默认 72）`,
  ].join("\n");
}

class AutoExtendPlugin extends Plugin {
  description = helpText();
  private readonly cfg = new ConfigManager();
  private running = false;
  private timer: NodeJS.Timeout | null = setInterval(
    () => void this.tick(),
    TICK_MS,
  );
  private bootTimer: NodeJS.Timeout | null = setTimeout(
    () => void this.scanAll("启动扫描"),
    20_000,
  );

  cleanup(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    autoextend: async (msg) => {
      const args = (msg.message || "").trim().split(/\s+/).slice(1);
      const action = (args[0] || "status").toLowerCase();
      try {
        await this.dispatch(msg, action, args);
      } catch (e) {
        console.error("[autoextend] 命令执行失败:", e);
        await this.edit(msg, `❌ 执行失败: ${escape(errorText(e))}`).catch(() => {});
      }
    },
  };

  // 到期通知一来就记下按钮消息；已延长的编辑消息用来校准关机时间
  listenMessageHandler = async (msg: Api.Message) => {
    try {
      const text = msg.message || "";
      if (msg.out || !text) return;
      const chatId = String(msg.chatId ?? "");
      for (const t of this.cfg.get().targets) {
        if (!t.enabled || !text.includes(t.keyword)) continue;
        if (t.peerId && chatId && chatId !== t.peerId) continue;
        if (findButton(msg, t.buttonText) || text.includes("已延长")) {
          setTimeout(() => void this.scanTarget(t, "新消息触发"), 2_000);
        }
      }
    } catch (e) {
      console.error("[autoextend] 监听消息处理失败:", e);
    }
  };

  private async edit(msg: Api.Message, text: string): Promise<void> {
    await msg.edit({ text, parseMode: "html", linkPreview: false });
  }

  private targetText(t: ExtendTarget): string {
    return [
      `${t.enabled ? "🟢" : "🔴"} <b>${escape(t.id)}</b> 机器人 ${escape(t.username ? `@${t.username}` : t.bot)} 关键词 ${escape(t.keyword)} 按钮「${escape(t.buttonText)}」延长 ${t.extendHours} 小时`,
      `关机: ${formatShanghai(t.shutdownAt)}；下次点击: ${formatShanghai(t.nextClickAt)}`,
      `待点按钮: ${t.pendingMsgId ? `#${t.pendingMsgId}「${escape(t.pendingButtonText)}」` : "暂无（到期通知来了才有）"}`,
      `最近扫描: ${formatShanghai(t.lastScanAt)} ${escape(t.lastScanResult)}`,
      t.lastResult ? `最近结果: ${escape(t.lastResult)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private statusText(): string {
    const targets = this.cfg.get().targets;
    if (!targets.length)
      return `📝 还没有自动延长目标\n\n${helpText()}`;
    return `<b>⏰ 自动延长目标</b>\n\n${targets.map((t) => this.targetText(t)).join("\n\n")}`;
  }

  private findTarget(id?: string): ExtendTarget | undefined {
    const targets = this.cfg.get().targets;
    if (!id) return targets.length === 1 ? targets[0] : undefined;
    return targets.find((t) => t.id === id);
  }

  private async dispatch(msg: Api.Message, action: string, args: string[]): Promise<void> {
    switch (action) {
      case "status":
      case "list":
        return this.edit(msg, this.statusText());
      case "help":
        return this.edit(msg, helpText());
      case "add": {
        const [, id, bot, keyword, buttonText, hours] = args;
        if (!id || !bot || !keyword)
          return this.edit(
            msg,
            `❌ 格式: <code>${PREFIX}autoextend add [ID] [机器人@用户名] [关键词] [按钮词] [延长小时]</code>`,
          );
        const targets = this.cfg.get().targets;
        const existing = targets.find((t) => t.id === id);
        const t = existing || newTarget({ id });
        t.bot = bot.replace(/^@/, "");
        t.keyword = keyword;
        if (buttonText) t.buttonText = buttonText;
        const h = Number(hours);
        if (hours && Number.isFinite(h) && h > 0) t.extendHours = h;
        t.enabled = true;
        if (!existing) targets.push(t);
        this.cfg.save();
        await this.scanTarget(t, "添加后扫描");
        return this.edit(msg, `✅ 已${existing ? "更新" : "添加"}目标\n\n${this.targetText(t)}`);
      }
      case "del": {
        const conf = this.cfg.get();
        const before = conf.targets.length;
        conf.targets = conf.targets.filter((t) => t.id !== args[1]);
        if (conf.targets.length === before)
          return this.edit(msg, `❌ 未找到目标: ${escape(args[1] || "")}`);
        this.cfg.save();
        return this.edit(msg, `✅ 已删除目标: ${escape(args[1])}`);
      }
      case "toggle": {
        const t = this.findTarget(args[1]);
        if (!t) return this.edit(msg, `❌ 未找到目标: ${escape(args[1] || "")}`);
        t.enabled = !t.enabled;
        this.cfg.save();
        return this.edit(msg, this.targetText(t));
      }
      case "scan": {
        if (args[1]) {
          const t = this.findTarget(args[1]);
          if (!t) return this.edit(msg, `❌ 未找到目标: ${escape(args[1])}`);
          await this.scanTarget(t, "手动扫描");
        } else {
          await this.scanAll("手动扫描");
        }
        return this.edit(msg, this.statusText());
      }
      case "clicknow": {
        const t = this.findTarget(args[1]);
        if (!t)
          return this.edit(msg, `❌ 未找到目标（多个目标时要写 ID）: ${escape(args[1] || "")}`);
        await this.edit(msg, `🚀 正在找 ${escape(t.id)} 的延长按钮并点击…`);
        const r = await this.attemptClick(t, "手动 clicknow", true);
        return this.edit(
          msg,
          `${r.ok ? "✅" : "❌"} ${escape(r.message)}\n\n${this.targetText(t)}`,
        );
      }
      case "set": {
        const t = this.findTarget(args[1]);
        const value = Number(args[3]);
        if (!t || !Number.isFinite(value) || value <= 0)
          return this.edit(
            msg,
            `❌ 格式: <code>${PREFIX}autoextend set [ID] lead|hours [数字]</code>`,
          );
        if (args[2] === "lead") t.leadMinutes = value;
        else if (args[2] === "hours") t.extendHours = value;
        else return this.edit(msg, "❌ 只支持 lead（提前分钟）或 hours（延长小时）");
        if (t.shutdownAt)
          t.nextClickAt = decideClickAt(t.shutdownAt, Date.now(), t.leadMinutes * 60_000);
        this.cfg.save();
        return this.edit(msg, this.targetText(t));
      }
      default:
        return this.edit(msg, `❌ 未知命令\n\n${helpText()}`);
    }
  }

  private async findBotPeer(client: any, t: ExtendTarget): Promise<any | null> {
    if (t.peerId) {
      try {
        return await client.getEntity(t.peerId);
      } catch {
        // 落到按用户名/对话列表重新找
      }
    }
    if (t.bot) {
      try {
        const entity = await client.getEntity(t.bot);
        if (entity) {
          t.peerId = String(entity.id ?? "");
          t.username = entity.username || t.username;
          this.cfg.save();
          return entity;
        }
      } catch {
        // 落到对话列表按显示名找
      }
    }
    const dialogs = await client.getDialogs({ limit: 200 });
    for (const d of dialogs || []) {
      const entity: any = d.entity;
      if (!entity?.bot) continue;
      const name = [entity.firstName, entity.lastName].filter(Boolean).join(" ");
      if (
        d.title === t.bot ||
        name === t.bot ||
        entity.username?.toLowerCase() === t.bot.toLowerCase()
      ) {
        t.peerId = String(d.id);
        t.username = entity.username || "";
        this.cfg.save();
        return entity;
      }
    }
    return null;
  }

  private async scanAll(source: string): Promise<void> {
    for (const t of this.cfg.get().targets) {
      if (t.enabled) await this.scanTarget(t, source);
    }
  }

  /** 只读扫描：找机器人、找带延长按钮的关键词消息、校准关机时间。绝不点击。 */
  private async scanTarget(t: ExtendTarget, source: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const client = await getGlobalClient();
      if (!client) return;
      const peer = await this.findBotPeer(client, t);
      if (!peer) {
        t.lastScanAt = Date.now();
        t.lastScanResult = `${source}: 没找到机器人 ${t.bot}`;
        this.cfg.save();
        console.log(`[autoextend] ${t.id} ${t.lastScanResult}`);
        return;
      }
      const msgs: Api.Message[] = (await client.getMessages(peer, { limit: 30 })).filter(
        (m: any) => m instanceof Api.Message && !m.out,
      );
      const target = msgs.filter((m) => (m.message || "").includes(t.keyword));
      const withButton = target.find((m) => findButton(m, t.buttonText));
      const extended = target.find((m) => (m.message || "").includes("已延长"));

      t.lastScanAt = Date.now();
      t.peerId = t.peerId || String((peer as any).id ?? "");
      t.username = (peer as any).username || t.username;
      t.pendingMsgId = withButton ? withButton.id : 0;
      t.pendingButtonText = withButton ? findButton(withButton, t.buttonText)!.text : "";

      // 用机器人最新说法校准关机时间：已延长消息优先，其次到期通知
      const timeMsg = extended || target.find((m) => /到期|关机/.test(m.message || ""));
      const parsed = timeMsg ? parseShutdownDateTime(timeMsg.message || "") : null;
      if (parsed && parsed > Date.now() - t.extendHours * 3600_000) {
        const oldShutdown = t.shutdownAt;
        t.shutdownAt = parsed;
        if (!t.nextClickAt || Date.now() < t.nextClickAt || parsed > oldShutdown) {
          t.nextClickAt = decideClickAt(parsed, Date.now(), t.leadMinutes * 60_000);
        }
      } else if (!t.nextClickAt && withButton) {
        // 没解析到关机时间但按钮已经在了：尽快点
        t.nextClickAt = Date.now();
      }

      t.lastScanResult =
        `${source}: 找到机器人${t.username ? ` @${t.username}` : ""}，` +
        `关键词消息 ${target.length} 条，` +
        (withButton
          ? `待点按钮在消息 #${withButton.id}「${t.pendingButtonText}」`
          : "暂无延长按钮（到期通知来了才有）");
      this.cfg.save();
      console.log(
        `[autoextend] ${t.id} ${t.lastScanResult}；关机 ${formatShanghai(t.shutdownAt)}，下次点击 ${formatShanghai(t.nextClickAt)}`,
      );
    } catch (e) {
      console.error(`[autoextend] ${t.id} 扫描失败:`, e);
      t.lastScanAt = Date.now();
      t.lastScanResult = `${source}失败: ${errorText(e)}`;
      this.cfg.save();
    } finally {
      this.running = false;
    }
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    const now = Date.now();
    for (const t of this.cfg.get().targets) {
      if (!t.enabled) continue;
      if (t.nextClickAt && now >= t.nextClickAt) {
        if (now - t.lastAttemptAt < RETRY_MS) continue;
        if (t.shutdownAt && now > t.shutdownAt + GIVE_UP_AFTER_MS) {
          if (now - t.lastFailureNoticeAt > 24 * 3600_000) {
            t.lastFailureNoticeAt = now;
            this.cfg.save();
            await this.receipt(
              `❌ 自动延长 ${t.id} 已放弃重试：关机后 3 天还没点上按钮，请尽快手动处理。`,
            );
          }
          continue;
        }
        await this.attemptClick(t, "自动定时", false);
      } else if (now - t.lastScanAt >= SCAN_EVERY_MS) {
        await this.scanTarget(t, "定期扫描");
      }
    }
  }

  private async receipt(text: string): Promise<void> {
    try {
      const client = await getGlobalClient();
      await client?.sendMessage("me", { message: text, linkPreview: false });
    } catch (e) {
      console.error("[autoextend] 回执发送失败:", e);
    }
  }

  private async attemptClick(
    t: ExtendTarget,
    source: string,
    force: boolean,
  ): Promise<{ ok: boolean; message: string }> {
    if (this.running) return { ok: false, message: "正在执行中" };
    this.running = true;
    const clickAt = Date.now();
    t.lastAttemptAt = clickAt;
    this.cfg.save();
    try {
      const client = await getGlobalClient();
      if (!client) throw new Error("客户端未初始化");
      const peer = await this.findBotPeer(client, t);
      if (!peer) throw new Error(`没找到机器人 ${t.bot}`);

      const msgs: Api.Message[] = (await client.getMessages(peer, { limit: 30 })).filter(
        (m: any) => m instanceof Api.Message && !m.out,
      );
      const target = msgs.filter((m) => (m.message || "").includes(t.keyword));
      const withButton = target.find((m) => findButton(m, t.buttonText));
      if (!withButton) {
        const msg = "还没找到延长按钮（到期通知可能还没发），继续等下一轮扫描";
        t.lastResult = `${formatShanghai(clickAt)} ${source}: ${msg}`;
        this.cfg.save();
        console.log(`[autoextend] ${t.id} ${source}: ${msg}`);
        return { ok: false, message: msg };
      }

      const btn = findButton(withButton, t.buttonText)!;
      const msgKey = `${withButton.id}:${withButton.editDate || 0}`;
      if (!force && msgKey === t.lastClickedMsgKey) {
        const msg = `消息 #${withButton.id} 的按钮已经点过了，不重复点`;
        console.log(`[autoextend] ${t.id} ${source}: ${msg}`);
        return { ok: false, message: msg };
      }

      console.log(`[autoextend] ${t.id} ${source}: 点击消息 #${withButton.id} 的「${btn.text}」按钮`);
      let answer = "";
      try {
        const res = await client.invoke(
          new Api.messages.GetBotCallbackAnswer({
            peer,
            msgId: withButton.id,
            data: btn.data,
          }),
        );
        answer = res.message || "";
      } catch (e) {
        // 机器人不应答回调时 Telegram 报超时，按钮其实可能已生效，靠下面的回复确认
        if (!/BOT_RESPONSE_TIMEOUT/.test(errorText(e))) throw e;
      }
      t.lastClickedMsgKey = msgKey;
      t.lastClickAt = clickAt;
      this.cfg.save();

      // 等机器人回复/编辑出“已延长”
      let replyText = answer;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !replyText.includes("已延长")) {
        await sleep(2_000);
        const fresh: Api.Message[] = (await client.getMessages(peer, { limit: 10 })).filter(
          (m: any) => m instanceof Api.Message && !m.out,
        );
        const hit = fresh.find(
          (m) =>
            (m.message || "").includes(t.keyword) &&
            (m.message || "").includes("已延长"),
        );
        if (hit) replyText = hit.message || "";
      }

      if (replyText.includes("已延长") || /成功|已延长/.test(answer)) {
        const sched = nextScheduleAfterSuccess(
          clickAt,
          replyText,
          t.extendHours * 3600_000,
          t.leadMinutes * 60_000,
        );
        const msg =
          `已点击延长，关机时间延至 ${formatShanghai(sched.shutdownAt)}，` +
          `下次自动点击 ${formatShanghai(sched.nextClickAt)}`;
        t.shutdownAt = sched.shutdownAt;
        t.nextClickAt = sched.nextClickAt;
        t.pendingMsgId = 0;
        t.pendingButtonText = "";
        t.lastResult = `${formatShanghai(clickAt)} ${source}: ${msg}`;
        t.lastFailureNoticeAt = 0;
        this.cfg.save();
        console.log(`[autoextend] ${t.id} ${msg}`);
        await this.receipt(`✅ 自动延长 ${t.id} 成功\n${msg}`);
        return { ok: true, message: msg };
      }

      const msg = `按钮已点但没等到机器人“已延长”确认（应答: ${answer || "无"}），下一轮扫描核对`;
      t.lastResult = `${formatShanghai(clickAt)} ${source}: ${msg}`;
      this.cfg.save();
      console.log(`[autoextend] ${t.id} ${msg}`);
      return { ok: false, message: msg };
    } catch (e) {
      const msg = `点击失败: ${errorText(e)}`;
      console.error(`[autoextend] ${t.id}`, msg);
      t.lastResult = `${formatShanghai(clickAt)} ${source}: ${msg}`;
      this.cfg.save();
      if (t.shutdownAt && clickAt > t.shutdownAt && clickAt - t.lastFailureNoticeAt > 6 * 3600_000) {
        t.lastFailureNoticeAt = clickAt;
        this.cfg.save();
        await this.receipt(
          `❌ 自动延长 ${t.id} 失败（已过关机时间 ${formatShanghai(t.shutdownAt)}）\n${msg}\n插件还在重试，你看到的话也手动点一下延长按钮。`,
        );
      }
      return { ok: false, message: msg };
    } finally {
      this.running = false;
    }
  }
}

export default new AutoExtendPlugin();
