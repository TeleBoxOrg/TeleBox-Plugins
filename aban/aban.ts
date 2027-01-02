import { Plugin } from "@utils/pluginBase";
import { getCurrentGenerationContext } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { getGlobalClient } from "@utils/runtimeManager";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { Api, TelegramClient } from "teleproto";
import { openStore, type Store } from "@utils/lowdbStore";
import path from "path";
import bigInt from "big-integer";
import { safeGetReplyMessage } from "@utils/safeGetMessages";

import { safeGetMe } from "@utils/authGuards";
import { npm_install } from "@utils/npm_install";
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

// p-limit 是 ESM-only，必须动态加载
let pLimit: typeof import("p-limit").default;
let pLimitReady: Promise<void> | null = null;
async function ensurePLimit(): Promise<typeof pLimit> {
  if (pLimit) return pLimit;
  if (!pLimitReady) {
    pLimitReady = (async () => {
      try {
        npm_install("p-limit");
      } catch {}
      pLimit = (await import("p-limit")).default;
    })();
  }
  await pLimitReady;
  return pLimit;
}

// 解析 FLOOD_WAIT 错误中的等待秒数；非 flood 错返回 null
function getFloodWaitSeconds(error: unknown): number | null {
  const msg = error instanceof Error ? error.message : String(error || "");
  // teleproto 抛出的 RPCError 里通常带 "FLOOD_WAIT_X" 或 "wait of N seconds"
  let m = msg.match(/FLOOD_WAIT_(\d+)/);
  if (m) return parseInt(m[1], 10);
  m = msg.match(/wait of (\d+) seconds?/i);
  if (m) return parseInt(m[1], 10);
  // teleproto FloodWaitError 的 seconds 字段
  const seconds = (error as any)?.seconds;
  if (typeof seconds === "number" && Number.isFinite(seconds)) return seconds;
  return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ==================== 配置常量 ====================
const CONFIG = {
  BATCH_SIZE: 50, // 增加批次大小
  PARALLEL_LIMIT: 20, // 增加并发数
  DEFAULT_MUTE_DURATION: 0, // 0表示永久禁言
  MESSAGE_AUTO_DELETE: 10,
  PER_GROUP_SCAN_LIMIT: 2000,
  CACHE_DB_NAME: "aban_cache.json"
};

// ==================== 帮助文本 ====================
const HELP_TEXT = `<b>封禁管理</b>

<code>${mainPrefix}kick</code> 踢出
<code>${mainPrefix}ban</code> 封禁  
<code>${mainPrefix}unban</code> 解封
<code>${mainPrefix}mute [time]</code> 禁言 (如 60s/5m/1h/1d，不填则永久)
<code>${mainPrefix}unmute</code> 解禁言
<code>${mainPrefix}sb</code> 批量封禁（仅有管理权的群）
<code>${mainPrefix}unsb</code> 批量解封（仅有管理权的群）
<code>${mainPrefix}refresh</code> 刷新管理群缓存

目标：回复消息 / <code>@用户名</code> / <code>用户ID</code>
<code>用户ID</code> 不要求对方在当前群；会从会话缓存与管理群解析`;

// ==================== 工具函数 ====================
// 解析时间字符串
function parseTimeString(timeStr?: string): number {
  if (!timeStr) return 0; // 无参数返回0（永久）
  
  const time = timeStr.toLowerCase();
  const num = parseInt(time) || 0;
  
  if (time.includes('d')) return num * 86400;
  if (time.includes('h')) return num * 3600;
  if (time.includes('m')) return num * 60;
  if (time.includes('s')) return num;
  
  return 0; // 默认永久
}

// ==================== 缓存管理器 ====================
type CacheData = {
  cache: Record<string, any>;
};

class CacheManager {
  private db: Store<CacheData> | null = null;
  private static instance: CacheManager;
  private initPromise: Promise<void>;

  private constructor() {
    this.initPromise = this.initDb();
  }

  static getInstance(): CacheManager {
    if (!this.instance) {
      this.instance = new CacheManager();
    }
    return this.instance;
  }

  private async initDb(): Promise<void> {
    const dbPath = path.join(
      createDirectoryInAssets("aban"),
      CONFIG.CACHE_DB_NAME
    );
    this.db = await openStore<CacheData>(dbPath, { cache: {} });
    await this.db.read();
    if (!this.db.data) {
      this.db.data = { cache: {} };
      await this.db.write();
    }
  }

  async get(key: string): Promise<any> {
    await this.initPromise;
    if (!this.db) return null;
    return this.db.data.cache[key] || null;
  }

  async set(key: string, value: any): Promise<void> {
    await this.initPromise;
    if (!this.db) return;
    this.db.data.cache[key] = value;
    await this.db.write();
  }

  async clear(): Promise<void> {
    await this.initPromise;
    if (!this.db) return;
    this.db.data.cache = {};
    await this.db.write();
  }
}

// ==================== 按天预检缓存 ====================
type PrecheckEntry = {
  ok: boolean;
  reason?: string;
  date: string; // "YYYY-MM-DD"
};

type PrecheckData = {
  groups: Record<string, PrecheckEntry>;
};

const PRECHECK_DB_NAME = "aban_precheck_cache.json";

class PrecheckCache {
  private db: Store<PrecheckData> | null = null;
  private static instance: PrecheckCache;
  private initPromise: Promise<void>;

  private constructor() {
    this.initPromise = this.initDb();
  }

  static getInstance(): PrecheckCache {
    if (!this.instance) {
      this.instance = new PrecheckCache();
    }
    return this.instance;
  }

  private async initDb(): Promise<void> {
    const dbPath = path.join(
      createDirectoryInAssets("aban"),
      PRECHECK_DB_NAME
    );
    this.db = await openStore<PrecheckData>(dbPath, { groups: {} });
    await this.db.read();
    if (!this.db.data) {
      this.db.data = { groups: {} };
      await this.db.write();
    }
  }

  private today(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  async get(groupId: number): Promise<PrecheckEntry | null> {
    await this.initPromise;
    if (!this.db) return null;
    const entry = this.db.data.groups[String(groupId)];
    if (!entry) return null;
    // 跨天过期：日期不匹配则视为无记录，下次会重新预检
    if (entry.date !== this.today()) return null;
    return entry;
  }

  async set(groupId: number, entry: Omit<PrecheckEntry, 'date'>): Promise<void> {
    await this.initPromise;
    if (!this.db) return;
    this.db.data.groups[String(groupId)] = { ...entry, date: this.today() };
    await this.db.write();
  }
}

// ==================== 用户解析器 ====================
type ResolvedTarget = {
  user: any;
  uid: number | null;
  participant?: any;
  source: "reply" | "username" | "numeric" | "unknown";
  resolutionError?: string;
  chatType?: "channel" | "chat" | "unknown";
};

class UserResolver {
  private static isMetaFlag(arg: string): boolean {
    const a = arg.trim().toLowerCase();
    return a === "true" || a === "false" || a === "confirm";
  }

  static async resolveTarget(
    client: TelegramClient,
    message: Api.Message,
    args: string[]
  ): Promise<ResolvedTarget> {
    // true/false 是确认位，不是目标；`.sb true` 应回落到回复消息
    const targetArgs = args.filter((a) => !this.isMetaFlag(a));

    // 从参数解析
    if (targetArgs.length > 0) {
      return await this.resolveFromString(client, message, targetArgs[0]);
    }
    
    // 从回复消息解析
    const reply = await safeGetReplyMessage(message);
    if (reply?.senderId) {
      const uid = Number(reply.senderId);
      const sender = await this.getReplySender(reply);
      const participant = sender instanceof Api.User
        ? await this.safeGetInputEntity(client, sender)
        : await this.safeGetInputEntity(client, uid);
      const fallbackParticipant = participant || await this.resolveParticipantFromContext(client, message, uid, sender);

      return {
        user: sender || reply.sender,
        uid,
        participant: fallbackParticipant,
        source: "reply",
        resolutionError: fallbackParticipant ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
        chatType: this.getChatType(message),
      };
    }
    
    return { user: null, uid: null, source: "unknown", resolutionError: "NO_TARGET", chatType: this.getChatType(message) };
  }

  private static async resolveFromString(
    client: TelegramClient,
    message: Api.Message,
    target: string
  ): Promise<ResolvedTarget> {
    try {
      // @username 格式
      if (target.startsWith("@")) {
        const entity = await this.safeGetEntity(client, target);
        const participant = entity ? await this.safeGetInputEntity(client, entity) : undefined;
        const uid = entity?.id ? Number(entity.id) : null;
        const fallbackParticipant = uid
          ? participant || await this.resolveParticipantFromContext(client, message, uid, entity)
          : undefined;
        return {
          user: entity,
          uid,
          participant: fallbackParticipant,
          source: "username",
          resolutionError: fallbackParticipant || uid === null ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
          chatType: this.getChatType(message),
        };
      }
      
      // 纯数字 ID（不要求目标在当前聊天）
      if (/^-?\d+$/.test(target)) {
        const userId = parseInt(target, 10);
        const resolved = await this.resolveNumericUser(client, message, userId);
        return {
          user: resolved.user,
          uid: userId,
          participant: resolved.participant,
          source: "numeric",
          resolutionError: resolved.participant ? undefined : "TARGET_ENTITY_UNRESOLVABLE",
          chatType: this.getChatType(message),
        };
      }
    } catch (error) {
      console.error(`[UserResolver] 解析失败: ${error}`);
    }
    
    return { user: null, uid: null, source: "unknown", resolutionError: "INVALID_TARGET", chatType: this.getChatType(message) };
  }

  private static async getReplySender(reply: Api.Message): Promise<any> {
    try {
      return await (reply as any).getSender?.();
    } catch {
      return reply.sender;
    }
  }

  private static getChatType(message: Api.Message): "channel" | "chat" | "unknown" {
    if ((message as any).isChannel) return "channel";
    if ((message as any).isGroup) return "chat";
    return "unknown";
  }

  private static async safeGetEntity(
    client: TelegramClient,
    target: any
  ): Promise<any | null> {
    try {
      return await client.getEntity(target);
    } catch {
      return null;
    }
  }

  private static async safeGetInputEntity(
    client: TelegramClient,
    target: any
  ): Promise<any | undefined> {
    try {
      return await client.getInputEntity(target);
    } catch {
      return undefined;
    }
  }

  private static async resolveParticipantFromContext(
    client: TelegramClient,
    message: Api.Message,
    userId: number,
    knownEntity?: any
  ): Promise<any | undefined> {
    const chat = (message as any).peerId;
    if (!chat) {
      return undefined;
    }

    if ((message as any).isChannel) {
      try {
        // 优先 getParticipant(accessHash=0)：目标是成员/可解析时一次成功，且不要求“当前页”
        const viaPart = await this.resolveUserViaGetParticipant(client, chat, userId);
        if (viaPart) return viaPart;

        let offset = 0;
        const limit = 200;
        for (let i = 0; i < 5; i++) {
          const res: any = await client.invoke(
            new Api.channels.GetParticipants({
              channel: chat,
              filter: new Api.ChannelParticipantsRecent(),
              offset,
              limit,
              hash: 0 as any,
            })
          );

          const participants: any[] = res?.participants || [];
          const users: any[] = res?.users || [];
          const matchedUser = users.find((u) => Number(u?.id) === userId);
          if (matchedUser) {
            const input = await this.safeGetInputEntity(client, matchedUser);
            if (input) {
              return input;
            }
          }

          if (!participants.length) break;
          offset += participants.length;
        }
      } catch {
        return undefined;
      }
    }

    if ((message as any).isGroup) {
      try {
        const peer: any = knownEntity || await this.safeGetEntity(client, chat);
        const chatId = Number(peer?.chatId ?? peer?.id ?? (chat as any)?.chatId);
        if (!Number.isFinite(chatId)) {
          return undefined;
        }

        const full: any = await client.invoke(
          new Api.messages.GetFullChat({
            chatId: bigInt(chatId),
          })
        );

        const participants = full?.fullChat?.participants;
        if (!participants || participants instanceof Api.ChatParticipantsForbidden) {
          return undefined;
        }

        const users: any[] = full?.users || [];
        const matchedUser = users.find((u) => Number(u?.id) === userId);
        if (matchedUser) {
          return await this.safeGetInputEntity(client, matchedUser);
        }
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * 按用户数字 ID 解析 InputPeer。
   * 目标不必在当前聊天：本地缓存 → 当前群 → 跨管理群 getParticipant → 频道 accessHash=0 试探。
   */
  private static async resolveNumericUser(
    client: TelegramClient,
    message: Api.Message,
    userId: number,
  ): Promise<{ user: any; participant?: any }> {
    let entity = await this.safeGetEntity(client, userId);
    let participant = entity
      ? await this.safeGetInputEntity(client, entity)
      : await this.safeGetInputEntity(client, userId);

    if (!participant) {
      participant = await this.resolveParticipantFromContext(client, message, userId, entity);
    }

    // 当前频道/超群：getParticipant(accessHash=0) 可回填实体（即使目标已不在群，有时仍可）
    if (!participant && (message as any).isChannel) {
      participant = await this.resolveUserViaGetParticipant(client, (message as any).peerId, userId);
      if (!entity && participant) {
        entity = await this.safeGetEntity(client, userId);
      }
    }

    if (!participant) {
      const cross = await this.resolveUserAcrossManagedGroups(client, userId, (message as any).peerId);
      if (cross.participant) {
        participant = cross.participant;
        if (!entity && cross.entity) entity = cross.entity;
      }
    }

    // 频道/超群：仍无 hash 时用 accessHash=0 试探（预封禁场景）
    if (!participant && (message as any).isChannel) {
      try {
        participant = new Api.InputPeerUser({
          userId: bigInt(userId),
          accessHash: bigInt(0),
        });
      } catch {
        participant = undefined;
      }
    }

    return { user: entity, participant };
  }

  /** 频道内用裸 userId + accessHash 0 解析成员 */
  private static async resolveUserViaGetParticipant(
    client: TelegramClient,
    chat: any,
    userId: number,
  ): Promise<any | undefined> {
    if (!chat || !userId) return undefined;
    try {
      const res: any = await client.invoke(
        new Api.channels.GetParticipant({
          channel: chat,
          participant: new Api.InputPeerUser({
            userId: bigInt(userId),
            accessHash: bigInt(0),
          }),
        })
      );
      const matched = (res?.users || []).find((u: any) => Number(u?.id) === userId);
      if (matched) {
        return await this.safeGetInputEntity(client, matched);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * 在管理群中按 userId 解析实体；目标不必与命令同群。
   */
  private static async resolveUserAcrossManagedGroups(
    client: TelegramClient,
    userId: number,
    excludePeer?: any,
  ): Promise<{ participant?: any; entity?: any }> {
    if (!userId) return {};
    let groups: ManagedGroup[] = [];
    try {
      groups = await GroupManager.getManagedGroups(client);
    } catch {
      return {};
    }
    if (!groups.length) return {};

    const excludeId = excludePeer
      ? Number(
          excludePeer?.channelId ??
            excludePeer?.chatId ??
            excludePeer?.userId ??
            excludePeer?.id ??
            0,
        )
      : 0;

    const ordered = [
      ...groups.filter((g) => g.kind === "channel"),
      ...groups.filter((g) => g.kind === "chat"),
    ];

    const limit = (await ensurePLimit())(6);
    let found: { participant?: any; entity?: any } = {};

    await Promise.all(
      ordered.map((group) =>
        limit(async () => {
          if (found.participant) return;
          if (excludeId && Number(group.id) === excludeId) return;
          try {
            if (group.kind === "channel") {
              const channel = await resolveChannelInput(client, group);
              const res: any = await client.invoke(
                new Api.channels.GetParticipant({
                  channel: channel as any,
                  participant: new Api.InputPeerUser({
                    userId: bigInt(userId),
                    accessHash: bigInt(0),
                  }),
                })
              );
              const matched = (res?.users || []).find((u: any) => Number(u?.id) === userId);
              if (matched && !found.participant) {
                const input = await this.safeGetInputEntity(client, matched);
                if (input) found = { participant: input, entity: matched };
              }
              return;
            }

            const full: any = await client.invoke(
              new Api.messages.GetFullChat({
                chatId: bigInt(Math.abs(Number(group.id))),
              })
            );
            const matched = (full?.users || []).find((u: any) => Number(u?.id) === userId);
            if (matched && !found.participant) {
              const input = await this.safeGetInputEntity(client, matched);
              if (input) found = { participant: input, entity: matched };
            }
          } catch {
            // skip
          }
        }),
      ),
    );

    return found;
  }

  static formatUser(user: any, userId: number): string {
    if (user?.firstName || user?.first_name) {
      let name = user.firstName || user.first_name || String(userId);
      if (user.lastName || user.last_name) {
        name += ` ${user.lastName || user.last_name}`;
      }
      if (user.username) {
        name += ` (@${user.username})`;
      }
      return name;
    } else if (user?.title) {
      return `频道: ${user.title}${user.username ? ` (@${user.username})` : ''}`;
    }
    return String(userId);
  }
}

// ==================== 消息管理器 ====================
class MessageManager {
  static async smartEdit(
    message: Api.Message,
    text: string,
    deleteAfter: number = CONFIG.MESSAGE_AUTO_DELETE,
    parseMode: "html" | "md" = "html"
  ): Promise<Api.Message> {
    try {
      const client = await getGlobalClient();
      if (!client) return message;

      await client.editMessage(message.peerId, {
        message: message.id,
        text: text,
        parseMode: parseMode,
        linkPreview: false,
      });

      if (deleteAfter > 0) {
        const lifecycle = getCurrentGenerationContext();
        if (lifecycle) {
          lifecycle.setTimeout(async () => {
            try {
              await client.deleteMessages(message.peerId, [message.id], {
                revoke: true,
              });
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              if (!msg.includes('MESSAGE_ID_INVALID')) {
                console.error(`删除消息失败: ${e}`);
              }
            }
          }, deleteAfter * 1000, { label: 'aban:smartEdit-delayed-delete' });
        }
      }

      return message;
    } catch (error: any) {
      const errMsg = error.message || String(error);
      if (errMsg.includes('MESSAGE_ID_INVALID')) {
        // Expected when the target message was already deleted - not actionable
      } else {
        console.error(`编辑消息失败: ${errMsg}`);
      }
      return message;
    }
  }
}

// ==================== 权限管理器 ====================
type ManagedGroup = {
  id: number;
  title: string;
  kind: ChatKind;
  // bigint 序列化为字符串。channel 必填；basic group 不需要
  accessHash?: string;
};

/**
 * 把 ManagedGroup 转成可以直接喂给 Api.channels.* 的 channel 参数。
 * - channel 有 accessHash → 构造完整 InputChannel，直接走，不触发 GetChannels 兜底
 * - channel 无 accessHash（旧缓存或未填）→ 通过 getInputEntity 让 teleproto 自行解析
 * - basic group → 返回裸 id（调用方应通过 kind 分流到 messages.* 路径）
 */
async function resolveChannelInput(
  client: TelegramClient,
  group: ManagedGroup
): Promise<any> {
  if (group.kind !== 'channel') {
    return group.id;
  }
  if (group.accessHash) {
    return new Api.InputChannel({
      channelId: bigInt(group.id),
      accessHash: bigInt(group.accessHash),
    });
  }
  // 兜底：让 teleproto 走自己的 entity cache / dialogs 解析
  return await client.getInputEntity(group.id);
}

/**
 * 把 ManagedGroup 转成 PermissionManager 那一组方法能识别的 chatId。
 * - channel：返回 InputChannel（带 accessHash），走 Api.channels.GetParticipant
 * - basic group：返回 PeerChat-like 对象，让 getChatKind/getBasicGroupChatId 走 chat 路径
 */
async function resolvePermissionTarget(
  client: TelegramClient,
  group: ManagedGroup
): Promise<any> {
  if (group.kind === 'chat') {
    return { className: 'PeerChat', chatId: bigInt(group.id) };
  }
  return await resolveChannelInput(client, group);
}

class PermissionManager {
  private static getChatKind(chatId: any): ChatKind {
    const className = chatId?.className;
    if (className === 'PeerChat' || className === 'Chat') {
      return 'chat';
    }
    return 'channel';
  }

  private static getBasicGroupChatId(chatId: any): number {
    return Number(chatId?.chatId ?? chatId?.id ?? chatId);
  }

  private static async getBasicGroupParticipants(client: TelegramClient, chatId: any): Promise<any[] | null> {
    const full = await client.invoke(
      new Api.messages.GetFullChat({
        chatId: bigInt(this.getBasicGroupChatId(chatId)),
      })
    ) as any;

    const participants = full?.fullChat?.participants;
    if (!participants || participants instanceof Api.ChatParticipantsForbidden) {
      return null;
    }

    return participants.participants || null;
  }

  static async checkAdminPermission(
    client: TelegramClient,
    chatId: any
  ): Promise<boolean> {
    try {
      const me = await safeGetMe(client);
      if (!me) return false;
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) {
          return false;
        }

        const meParticipant = participants.find((p: any) => Number(p?.userId) === Number((me as any).id));
        return meParticipant instanceof Api.ChatParticipantCreator || meParticipant instanceof Api.ChatParticipantAdmin;
      }

      const participant = await client.invoke(
        new Api.channels.GetParticipant({
          channel: chatId,
          participant: me.id
        })
      );
      
      const p = participant.participant;
      if (p instanceof Api.ChannelParticipantCreator) return true;
      if (p instanceof Api.ChannelParticipantAdmin) {
        const rights = p.adminRights;
        return !!(rights?.banUsers || rights?.deleteMessages);
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  static async isTargetAdmin(
    client: TelegramClient,
    chatId: any,
    userId: number
  ): Promise<boolean> {
    try {
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) {
          return false;
        }

        const targetParticipant = participants.find((p: any) => Number(p?.userId) === userId);
        return targetParticipant instanceof Api.ChatParticipantCreator || targetParticipant instanceof Api.ChatParticipantAdmin;
      }

      const participant = await client.invoke(
        new Api.channels.GetParticipant({
          channel: chatId,
          participant: userId
        })
      );
      
      const p = participant.participant;
      return (
        p instanceof Api.ChannelParticipantCreator ||
        p instanceof Api.ChannelParticipantAdmin
      );
    } catch (error) {
      return false;
    }
  }

  static async canDeleteMessages(
    client: TelegramClient,
    chatId: any
  ): Promise<boolean> {
    try {
      const me = await safeGetMe(client);
      if (!me) return false;
      if (this.getChatKind(chatId) === 'chat') {
        const participants = await this.getBasicGroupParticipants(client, chatId);
        if (!participants) {
          return false;
        }

        const meParticipant = participants.find((p: any) => Number(p?.userId) === Number((me as any).id));
        return meParticipant instanceof Api.ChatParticipantCreator || meParticipant instanceof Api.ChatParticipantAdmin;
      }

      const participant = await client.invoke(
        new Api.channels.GetParticipant({
          channel: chatId,
          participant: me.id
        })
      );
      
      const p = participant.participant;
      if (p instanceof Api.ChannelParticipantCreator) return true;
      if (p instanceof Api.ChannelParticipantAdmin) {
        return !!p.adminRights?.deleteMessages;
      }
      return false;
    } catch {
      return false;
    }
  }
}

// ==================== 群组管理器 ====================
class GroupManager {
  private static cache = CacheManager.getInstance();

  private static async getAllManageableDialogs(client: TelegramClient): Promise<any[]> {
    const dialogMap = new Map<number, any>();

    const collectDialogs = async (params: Record<string, any>) => {
      const dialogs = await client.getDialogs(params);
      for (const dialog of dialogs || []) {
        if (dialog.isChannel || dialog.isGroup) {
          dialogMap.set(Number(dialog.id), dialog);
        }
      }
    };

    await collectDialogs({});
    await collectDialogs({ folderId: 1 });

    return Array.from(dialogMap.values());
  }

  /**
   * teleproto Dialog.entity（Channel/Chat）自带 creator/adminRights，
   * 比逐群 GetParticipant 更稳：无 RPC、无 accessHash 假阴性。
   */
  private static dialogHasManageRights(dialog: any): boolean {
    const entity = dialog?.entity;
    if (!entity) return false;
    if (entity.creator) return true;
    const rights = entity.adminRights;
    if (!rights) return false;
    return !!(rights.banUsers || rights.deleteMessages);
  }

  static async getManagedGroups(
    client: TelegramClient
  ): Promise<ManagedGroup[]> {
    // v5: 用 dialog.entity.creator/adminRights 本地过滤（零 RPC）。
    // v4 对每群 GetParticipant，易假阴性 → refresh 统计为 0；空数组也会被当成有效缓存。
    const cached = await this.cache.get("managed_groups_v5");
    if (cached && Array.isArray(cached) && cached.length > 0) return cached;

    const groups: ManagedGroup[] = [];
    
    try {
      const dialogs = await this.getAllManageableDialogs(client);

      let skippedNoRights = 0;
      for (const dialog of dialogs || []) {
        if (!(dialog.isChannel || dialog.isGroup)) continue;
        if (!this.dialogHasManageRights(dialog)) {
          skippedNoRights++;
          continue;
        }
        const isChannel = !(dialog.isGroup && !dialog.isChannel);
        const rawHash = isChannel ? dialog.entity?.accessHash : undefined;
        const accessHash = rawHash != null ? String(rawHash) : undefined;
        // ⚠️ dialog.id 是 marked id；API 需要 entity 上的 raw 正数 id
        const rawId = Number(dialog.entity?.id ?? dialog.id);
        if (!Number.isFinite(rawId) || rawId === 0) continue;
        groups.push({
          id: rawId,
          title: dialog.title || "Unknown",
          kind: isChannel ? 'channel' as const : 'chat' as const,
          accessHash,
        });
      }
      console.log(
        `[GroupManager] 有管理权群组 ${groups.length}/${(dialogs || []).length}（本地 adminRights 过滤，跳过无权限 ${skippedNoRights}）`
      );
      
      try {
        await this.cache.set("managed_groups_v5", groups);
        // 作废可能被假阴性写空的 v4
        try {
          await this.cache.set("managed_groups_v4", []);
        } catch {}
        try {
          await this.cache.set("managed_groups_v3", []);
        } catch {}
      } catch (cacheError) {
        console.error(`[GroupManager] 缓存群组失败: ${cacheError}`);
      }
    } catch (error) {
      console.error(`[GroupManager] 获取群组失败: ${error}`);
    }
    
    return groups;
  }

  static async clearCache(): Promise<void> {
    await this.cache.clear();
  }
}

// ==================== 封禁操作管理器 ====================
type BatchGroupFailure = {
  group: ManagedGroup;
  reason: string;
};

type ChatKind = "channel" | "chat";

type BatchBanResult = {
  success: number;
  failed: number;
  failedGroups: string[];
  failureDetails: BatchGroupFailure[];
  unresolved: boolean;
  unresolvedReason?: string;
};

class BanManager {
  static async resolveParticipant(
    client: TelegramClient,
    userId: number,
    participant?: any
  ): Promise<any> {
    if (participant) {
      return participant;
    }
    return client.getInputEntity(userId);
  }

  private static getErrorReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error || "UNKNOWN_ERROR");
    // 优先取 Telegram RPC 错误码；勿用 /[A-Z_]{3,}/ 以免命中 "Telegram API error" 里的 API
    const rpcCodes = message.match(/\b[A-Z][A-Z0-9_]{4,}\b/g) || [];
    const skip = new Set(["TELEGRAM", "ERROR", "UNKNOWN", "UNKNOWN_ERROR"]);
    for (const code of rpcCodes) {
      if (skip.has(code)) continue;
      if (code === "API") continue;
      return code;
    }
    const textField = (error as any)?.text;
    if (typeof textField === "string" && /^[A-Z][A-Z0-9_]{3,}$/.test(textField)) {
      return textField;
    }
    return message.slice(0, 80) || "UNKNOWN_ERROR";
  }

  private static getChatKind(chatId: any): ChatKind {
    if (chatId?.kind === 'chat' || chatId?.kind === 'channel') {
      return chatId.kind;
    }

    const className = chatId?.className;
    if (className === 'PeerChat' || className === 'Chat') {
      return 'chat';
    }
    return 'channel';
  }

  private static getBasicGroupChatId(chatId: any): number {
    const id = Number(chatId?.chatId ?? chatId?.id ?? chatId);
    return id;
  }

  private static async applyBanLikeAction(
    client: TelegramClient,
    chatId: any,
    resolvedParticipant: any,
    bannedRights: Api.ChatBannedRights,
    action: 'ban' | 'unban' | 'mute'
  ): Promise<void> {
    const chatKind = this.getChatKind(chatId);
    if (chatKind === 'chat') {
      if (action === 'unban' || action === 'mute') {
        throw new Error('BASIC_GROUP_ACTION_UNSUPPORTED');
      }

      await client.invoke(
        new Api.messages.DeleteChatUser({
          chatId: bigInt(this.getBasicGroupChatId(chatId)),
          userId: resolvedParticipant,
        })
      );
      return;
    }

    await client.invoke(
      new Api.channels.EditBanned({
        channel: chatId,
        participant: resolvedParticipant,
        bannedRights,
      })
    );
  }

  static async banUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    until: number = 0,
    participant?: any
  ): Promise<boolean> {
    try {
      const resolvedParticipant = await this.resolveParticipant(client, userId, participant);
      const rights = new Api.ChatBannedRights({
        untilDate: until,
        viewMessages: true,
        sendMessages: true,
        sendMedia: true,
        sendStickers: true,
        sendGifs: true,
        sendGames: true,
        sendInline: true,
        embedLinks: true,
      });

      await this.applyBanLikeAction(client, chatId, resolvedParticipant, rights, 'ban');
      return true;
    } catch (error) {
      console.error(`[BanManager] 封禁失败: ${error}`);
      return false;
    }
  }

  static async unbanUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<boolean> {
    try {
      const resolvedParticipant = await this.resolveParticipant(client, userId, participant);
      const rights = new Api.ChatBannedRights({
        untilDate: 0,
      });

      await this.applyBanLikeAction(client, chatId, resolvedParticipant, rights, 'unban');
      return true;
    } catch (error) {
      console.error(`[BanManager] 解封失败: ${error}`);
      return false;
    }
  }

  static async muteUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    duration: number,
    participant?: any
  ): Promise<boolean> {
    try {
      const resolvedParticipant = await this.resolveParticipant(client, userId, participant);
      const until = duration === 0 ? 0 : Math.floor(Date.now() / 1000) + duration;
      const rights = new Api.ChatBannedRights({
        untilDate: until,
        sendMessages: true,
        sendMedia: true,
        sendStickers: true,
        sendGifs: true,
        sendGames: true,
        sendInline: true,
        embedLinks: true,
      });

      await this.applyBanLikeAction(client, chatId, resolvedParticipant, rights, 'mute');
      return true;
    } catch (error) {
      console.error(`[BanManager] 禁言失败: ${error}`);
      return false;
    }
  }

  static async kickUser(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<boolean> {
    try {
      if (this.getChatKind(chatId) === 'chat') {
        return await this.banUser(client, chatId, userId, 0, participant);
      }

      const banned = await this.banUser(client, chatId, userId, 0, participant);
      if (!banned) {
        return false;
      }

      return await this.unbanUser(client, chatId, userId, participant);
    } catch (error) {
      console.error(`[BanManager] 踢出失败: ${error}`);
      return false;
    }
  }

  // 删除用户在当前会话的消息（sb命令优化）
  static async deleteHistoryInCurrentChat(
    client: TelegramClient,
    chatId: any,
    userId: number,
    participant?: any
  ): Promise<boolean> {
    try {
      const canDelete = await PermissionManager.canDeleteMessages(client, chatId);
      if (!canDelete) {
        console.log(`[BanManager] 无删除消息权限`);
        return false;
      }

      const resolvedParticipant = participant || await client.getEntity(userId);
      
      await client.invoke(
        new Api.channels.DeleteParticipantHistory({
          channel: chatId,
          participant: resolvedParticipant,
        })
      );
      
      console.log(`[BanManager] 成功删除用户 ${userId} 在当前会话的所有消息`);
      return true;
    } catch (error: any) {
      // 静默处理常见错误
      if (!/CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|USER_NOT_PARTICIPANT/.test(error?.message || "")) {
        console.error(`[BanManager] 删除消息失败: ${error?.message}`);
      }
      return false;
    }
  }

  /**
   * 执行封禁/解封前的 bot 端权限预检。
   * 频道/超群：channels.getParticipant(me)；基础群：messages.getFullChat 参与者表。
   * bot 不在群 / 无封禁权 / 无法解析 chat id -> { ok: false, reason }
   */
  static async botCanBan(
    client: TelegramClient,
    me: Api.User,
    group: ManagedGroup
  ): Promise<{ ok: boolean; reason?: string }> {
    const meId = Number(me.id);
    if (!Number.isFinite(meId)) {
      return { ok: false, reason: 'BOT_ME_UNKNOWN' };
    }

    if (group.kind === 'chat') {
      try {
        const full = await client.invoke(
          new Api.messages.GetFullChat({ chatId: bigInt(group.id) }),
        ) as any;
        const participants = full?.fullChat?.participants;
        if (!participants || participants instanceof Api.ChatParticipantsForbidden) {
          return { ok: false, reason: 'CHAT_ADMIN_REQUIRED' };
        }
        const meParticipant = (participants.participants || []).find(
          (p: any) => Number(p?.userId) === meId,
        );
        if (!meParticipant) {
          return { ok: false, reason: 'USER_NOT_PARTICIPANT' };
        }
        if (
          meParticipant instanceof Api.ChatParticipantCreator ||
          meParticipant instanceof Api.ChatParticipantAdmin
        ) {
          return { ok: true };
        }
        return { ok: false, reason: 'CHAT_ADMIN_REQUIRED' };
      } catch (error) {
        return { ok: false, reason: this.getErrorReason(error) };
      }
    }

    // channel / supergroup
    let channel: any;
    try {
      channel = await resolveChannelInput(client, group);
    } catch (error) {
      return { ok: false, reason: this.getErrorReason(error) };
    }
    try {
      const res = await client.invoke(
        new Api.channels.GetParticipant({ channel, participant: me.id }),
      ) as any;
      const p = res.participant;
      if (p instanceof Api.ChannelParticipantCreator) {
        return { ok: true };
      }
      if (p instanceof Api.ChannelParticipantAdmin) {
        return !!(p.adminRights?.banUsers || p.adminRights?.deleteMessages)
          ? { ok: true }
          : { ok: false, reason: 'CHAT_ADMIN_REQUIRED' };
      }
      return { ok: false, reason: 'USER_NOT_PARTICIPANT' };
    } catch (error) {
      return { ok: false, reason: this.getErrorReason(error) };
    }
  }

  static async batchBanUser(
    client: TelegramClient,
    groups: ManagedGroup[],
    userId: number,
    participant?: any,
    reason: string = "跨群违规"
  ): Promise<BatchBanResult> {
    let resolvedParticipant: any;
    try {
      resolvedParticipant = await this.resolveParticipant(client, userId, participant);
    } catch (error) {
      return {
        success: 0,
        failed: groups.length,
        failedGroups: groups.map((group) => group.title),
        failureDetails: [],
        unresolved: true,
        unresolvedReason: this.getErrorReason(error),
      };
    }

    const rights = new Api.ChatBannedRights({
      untilDate: 0,
      viewMessages: true,
      sendMessages: true,
      sendMedia: true,
      sendStickers: true,
      sendGifs: true,
      sendGames: true,
      sendInline: true,
      embedLinks: true,
    });
    
    const limit = (await ensurePLimit())(4);

    const runOne = async (
      group: ManagedGroup
    ): Promise<
      | { status: 'ok'; group: ManagedGroup }
      | { status: 'fail'; group: ManagedGroup; reason: string }
    > => {
      const buildRequest = async (): Promise<any> => {
        if (group.kind === 'chat') {
          return client.invoke(
            new Api.messages.DeleteChatUser({
              chatId: bigInt(this.getBasicGroupChatId(group.id)),
              userId: resolvedParticipant,
            })
          );
        }
        const channelInput = await resolveChannelInput(client, group);
        return client.invoke(
          new Api.channels.EditBanned({
            channel: channelInput,
            participant: resolvedParticipant,
            bannedRights: rights,
          })
        );
      };

      // 单组重试：FLOOD_WAIT 等待 ≤ 8s 时重试一次，其余错误直接返回
      const attempt = async (retriesLeft: number): Promise<
        | { status: 'ok'; group: ManagedGroup }
        | { status: 'fail'; group: ManagedGroup; reason: string }
      > => {
        try {
          await buildRequest();
          return { status: 'ok' as const, group };
        } catch (error) {
          const floodSecs = getFloodWaitSeconds(error);
          if (floodSecs !== null && floodSecs <= 8 && retriesLeft > 0) {
            await sleep((floodSecs + 1) * 1000);
            return attempt(retriesLeft - 1);
          }
          return {
            status: 'fail' as const,
            group,
            reason: this.getErrorReason(error),
          };
        }
      };

      return attempt(1);
    };

    const settled = await Promise.allSettled(
      groups.map((group) => limit(() => runOne(group)))
    );

    const results: Array<
      | { status: 'ok'; group: ManagedGroup }
      | { status: 'fail'; group: ManagedGroup; reason: string }
    > = settled.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      }
      return {
        status: 'fail' as const,
        group: groups[index],
        reason: this.getErrorReason(result.reason),
      };
    });
    
    let success = 0;
    let failed = 0;
    const failedGroups: string[] = [];
    const failureDetails: BatchGroupFailure[] = [];
    
    results.forEach((result) => {
      if (result.status === 'ok') {
        success++;
      } else {
        failed++;
        failedGroups.push(result.group.title);
        failureDetails.push({
          group: result.group,
          reason: result.reason,
        });
      }
    });

    void reason;
    return {
      success,
      failed,
      failedGroups,
      failureDetails,
      unresolved: false,
    };
  }

  // 批量解封操作（全并发版本）
  static async batchUnbanUser(
    client: TelegramClient,
    groups: ManagedGroup[],
    userId: number,
    participant?: any
  ): Promise<{ success: number; failed: number; failedGroups: string[]; unresolved: boolean; unresolvedReason?: string }> {
    let resolvedParticipant: any;
    try {
      resolvedParticipant = await this.resolveParticipant(client, userId, participant);
    } catch (error) {
      return {
        success: 0,
        failed: groups.length,
        failedGroups: groups.map((group) => group.title),
        unresolved: true,
        unresolvedReason: this.getErrorReason(error),
      };
    }

    const rights = new Api.ChatBannedRights({
      untilDate: 0,
    });

    const limit = (await ensurePLimit())(4);

    const runOne = async (
      group: ManagedGroup
    ): Promise<
      | { status: 'ok'; group: ManagedGroup }
      | { status: 'fail'; group: ManagedGroup; reason: string }
    > => {
      const buildRequest = async (): Promise<any> => {
        const channelInput = await resolveChannelInput(client, group);
        return client.invoke(
          new Api.channels.EditBanned({
            channel: channelInput,
            participant: resolvedParticipant,
            bannedRights: rights,
          })
        );
      };

      const attempt = async (
        retriesLeft: number
      ): Promise<{ status: 'ok'; group: ManagedGroup } | { status: 'fail'; group: ManagedGroup; reason: string }> => {
        try {
          await buildRequest();
          return { status: 'ok', group };
        } catch (error) {
          const floodSecs = getFloodWaitSeconds(error);
          if (floodSecs !== null && floodSecs <= 8 && retriesLeft > 0) {
            await sleep((floodSecs + 1) * 1000);
            return attempt(retriesLeft - 1);
          }
          return {
            status: 'fail',
            group,
            reason: this.getErrorReason(error),
          };
        }
      };

      return attempt(1);
    };

    const settled = await Promise.allSettled(
      groups.map((group) => limit(() => runOne(group)))
    );

    const results: Array<
      | { status: 'ok'; group: ManagedGroup }
      | { status: 'fail'; group: ManagedGroup; reason: string }
    > = settled.map(
      (result, index) => {
        if (result.status === 'fulfilled') {
          return result.value;
        }
        return {
          status: 'fail',
          group: groups[index],
          reason: this.getErrorReason(result.reason),
        };
      }
    );
    
    let success = 0;
    let failed = 0;
    const failedGroups: string[] = [];
    
    results.forEach((result) => {
      if (result.status === 'ok') {
        success++;
      } else {
        failed++;
        failedGroups.push(result.group.title);
      }
    });

    return { success, failed, failedGroups, unresolved: false };
  }
}

/**
 * 按天粒度的 bot 封禁能力预检。
 * 今日有缓存则直接返回，不发 RPC；否则调用 botCanBan 并将结果写入缓存。
 */
async function getExecutablePrecheck(
  client: TelegramClient,
  me: Api.User,
  group: ManagedGroup
): Promise<{ ok: boolean; reason?: string }> {
  const cache = PrecheckCache.getInstance();
  const cached = await cache.get(group.id);
  if (cached) return cached;

  const result = await BanManager.botCanBan(client, me, group);
  await cache.set(group.id, result);
  return result;
}

// ==================== 命令处理器 ====================
class CommandHandlers {
  // 单群基础命令处理
  static async handleBasicCommand(
    client: TelegramClient,
    message: Api.Message,
    action: 'kick' | 'ban' | 'unban' | 'mute' | 'unmute'
  ): Promise<void> {
    try {
      // 解析参数
      const args = message.message?.split(" ").slice(1) || [];
      const { user, uid, participant, resolutionError, chatType } = await UserResolver.resolveTarget(client, message, args);

      if (!uid) {
        await MessageManager.smartEdit(message, "❌ 获取用户失败");
        return;
      }

      const basicGroupActionAllowedWithoutParticipant = chatType === 'chat' && ['ban', 'kick'].includes(action);
      if (!participant && ['ban', 'unban', 'mute', 'unmute', 'kick'].includes(action) && !basicGroupActionAllowedWithoutParticipant) {
        const errorText = resolutionError === 'TARGET_ENTITY_UNRESOLVABLE'
          ? '❌ 无法解析该用户ID（会话未见过且不在管理群中）。可先回复其一则消息，或确认 ID 正确'
          : '❌ 获取用户失败';
        await MessageManager.smartEdit(message, errorText);
        return;
      }

      // 检查目标是否为管理员
      const isAdmin = await PermissionManager.isTargetAdmin(client, message.peerId, uid);
      if (isAdmin) {
        const hasConfirm = args.includes('true');
        if (!hasConfirm) {
          await MessageManager.smartEdit(message, "⚠️ 目标是管理员，请在命令后加上 <code>true</code> 确认执行");
          return;
        }
      }

      const display = UserResolver.formatUser(user, uid);
      const status = await MessageManager.smartEdit(
        message,
        `⏳ ${this.getActionName(action)}${htmlEscape(display)}...`,
        0
      );

      let success = false;
      let resultText = "";

      switch (action) {
        case 'kick':
          success = await BanManager.kickUser(client, message.peerId, uid, participant);
          resultText = `✅ 已踢出 ${htmlEscape(display)}`;
          break;
        case 'ban':
          // 先删除消息，再封禁
          const deleteSuccess = await BanManager.deleteHistoryInCurrentChat(client, message.peerId, uid, participant);
          success = await BanManager.banUser(client, message.peerId, uid, 0, participant);
          const deleteText = deleteSuccess ? '(已清理消息)' : '';
          resultText = chatType === 'chat'
            ? `✅ 已移出 ${htmlEscape(display)} ${deleteText}`
            : `✅ 已封禁 ${htmlEscape(display)} ${deleteText}`;
          break;
        case 'unban':
          success = await BanManager.unbanUser(client, message.peerId, uid, participant);
          resultText = chatType === 'chat'
            ? `✅ 已处理 ${htmlEscape(display)}`
            : `✅ 已解封 ${htmlEscape(display)}`;
          break;
        case 'mute':
          const duration = parseTimeString(args[1]);
          success = await BanManager.muteUser(client, message.peerId, uid, duration, participant);
          const durationText = duration === 0 ? '永久' : this.formatDuration(duration);
          resultText = chatType === 'chat'
            ? `✅ 已处理 ${htmlEscape(display)} ${durationText}`
            : `✅ 已禁言 ${htmlEscape(display)} ${durationText}`;
          break;
        case 'unmute':
          success = await BanManager.unbanUser(client, message.peerId, uid, participant);
          resultText = chatType === 'chat'
            ? `✅ 已处理 ${htmlEscape(display)}`
            : `✅ 已解禁言 ${htmlEscape(display)}`;
          break;
      }

      if (success) {
        await MessageManager.smartEdit(status, resultText);
      } else {
        await MessageManager.smartEdit(status, `❌ ${this.getActionName(action)}失败`);
      }
    } catch (error: any) {
      await MessageManager.smartEdit(message, `❌ 操作失败：${htmlEscape(error.message)}`);
    }
  }

  private static getActionName(action: string): string {
    const names: Record<string, string> = {
      kick: '踢出', ban: '封禁', unban: '解封',
      mute: '禁言', unmute: '解除禁言'
    };
    return names[action] || action;
  }

  private static formatDuration(seconds: number): string {
    if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
    return `${seconds}s`;
  }

  // sb命令：即时返回+后台处理
  static async handleSuperBan(
    client: TelegramClient,
    message: Api.Message
  ): Promise<void> {
    try {
      const args = message.message?.split(" ").slice(1) || [];
      const { user, uid, participant, resolutionError } = await UserResolver.resolveTarget(client, message, args);

      if (!uid) {
        await MessageManager.smartEdit(message, "❌ 获取用户失败");
        return;
      }

      if (!participant) {
        const errorText = resolutionError === 'TARGET_ENTITY_UNRESOLVABLE'
          ? '❌ 无法解析该用户ID（会话未见过且不在任一管理群中）。可先 `.refresh` 后重试，或回复其一则消息'
          : '❌ 获取用户失败';
        await MessageManager.smartEdit(message, errorText);
        return;
      }

      const groups = await GroupManager.getManagedGroups(client);
      
      if (groups.length === 0) {
        await MessageManager.smartEdit(message, "❌ 无管理群组");
        return;
      }

      // 前置预检：过滤掉 bot 无法执行封禁的群组（未入群 / 无权限 / 无效 chat id）
      const me = await safeGetMe(client);
      const executableGroups: ManagedGroup[] = [];
      for (const group of groups) {
        const permit = me ? await getExecutablePrecheck(client, me, group) : { ok: false, reason: 'BOT_ME_UNKNOWN' };
        if (!permit.ok) {
          console.log(`[sb] 跳过群组 ${group.title}(${group.id}): bot 无法操作 (${permit.reason ?? 'UNKNOWN'})`);
          continue;
        }
        executableGroups.push(group);
      }

      // 权限检查：并发检查目标是否为管理员（使用 p-limit 控制并发避免 flood）
      const checkLimit = (await ensurePLimit())(4);
      const adminResults = await Promise.allSettled(
        executableGroups.map((group) =>
          checkLimit(async () => {
            try {
              const target = await resolvePermissionTarget(client, group);
              return await PermissionManager.isTargetAdmin(client, target, uid);
            } catch {
              return false;
            }
          })
        )
      );
      const adminGroups = adminResults.filter(
        (r) => r.status === 'fulfilled' && r.value
      ).length;

      if (adminGroups > 0) {
        const hasConfirm = args.includes('true');
        if (!hasConfirm) {
          await MessageManager.smartEdit(message, `⚠️ 目标在 ${adminGroups} 个管理群中具有管理员身份，请在命令后加上 <code>true</code> 确认执行`);
          return;
        }
      }

      const display = UserResolver.formatUser(user, uid);

      // 立即返回处理中状态
      const statusActionText = (message as any).isGroup && !(message as any).isChannel ? '移出' : '封禁';
      const status = await MessageManager.smartEdit(
        message,
        `⚡ 在${executableGroups.length}个频道/群组中${statusActionText}该用户...`,
        0
      );

      // 后台处理：不等待结果，立即启动
      const backgroundProcess = async () => {
        const startTime = Date.now();
        
        // 并发执行删除和封禁
        const [deletedInCurrent, banResult] = await Promise.allSettled([
          BanManager.deleteHistoryInCurrentChat(client, message.peerId, uid, participant),
          BanManager.batchBanUser(client, executableGroups, uid, participant, args.slice(1).join(" ") || "违规")
        ]);

        const elapsed = (Date.now() - startTime) / 1000;
        
        // 处理结果
        const deleteSuccess = deletedInCurrent.status === 'fulfilled' && deletedInCurrent.value;
        const {
          success = 0,
          failed = groups.length,
          failureDetails = [],
          unresolved = false,
          unresolvedReason,
        } = banResult.status === 'fulfilled'
          ? banResult.value
          : { failureDetails: [], unresolved: true, unresolvedReason: 'UNKNOWN_ERROR' };

        // 内部日志辅助：不含 HTML 转义的纯文本原因汇总
        const summarizeReasonsPlain = (details: BatchGroupFailure[]): string => {
          const counts = new Map<string, number>();
          for (const item of details) {
            counts.set(item.reason, (counts.get(item.reason) || 0) + 1);
          }
          return Array.from(counts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([reason, count]) => `${reason}×${count}`)
            .join(', ');
        };

        if (failureDetails.length > 0) {
          console.warn(`[sb] 封禁失败汇总: failed=${failureDetails.length}, unresolved=${unresolved ? 'yes' : 'no'}, reasons=[${summarizeReasonsPlain(failureDetails)}]`);
        }

        const summarizeReasons = (details: BatchGroupFailure[]): string => {
          const counts = new Map<string, number>();
          for (const item of details) {
            counts.set(item.reason, (counts.get(item.reason) || 0) + 1);
          }
          return Array.from(counts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([reason, count]) => `${htmlEscape(reason)}×${count}`)
            .join('、');
        };

        const failureSummary = unresolved
          ? `\n⚠️ 目标实体无法解析：${htmlEscape(unresolvedReason || 'UNKNOWN_ERROR')}`
          : failed > 0
            ? `\n⚠️ 失败 ${failed} 个频道/群组（${summarizeReasons(failureDetails)}）`
            : '';

        // 更新最终结果
        const finalActionText = (message as any).isGroup && !(message as any).isChannel ? '移出' : '封禁';
        const result = `✅ 在${success}个频道/群组中${finalActionText}该用户 ${htmlEscape(display)}${failureSummary}\n🗑️当前群组消息: ${deleteSuccess ? '✓已清理' : '✗'} | ⏱️${elapsed.toFixed(1)}s`;
        
        // 更新为最终结果
        const lc1 = getCurrentGenerationContext();
        if (lc1) {
          lc1.setTimeout(() => {
            MessageManager.smartEdit(status, result, 30).catch(() => {});
          }, 100, { label: 'aban:sb-result-update' });
        }
      };

      // 后台执行，不等待
      backgroundProcess().catch(() => {});

    } catch (error: any) {
      await MessageManager.smartEdit(message, `❌ ${error.message}`);
    }
  }

  // unsb命令：即时返回+后台处理
  static async handleSuperUnban(
    client: TelegramClient,
    message: Api.Message
  ): Promise<void> {
    try {
      const args = message.message?.split(" ").slice(1) || [];
      const { user, uid, participant, resolutionError } = await UserResolver.resolveTarget(client, message, args);

      if (!uid) {
        await MessageManager.smartEdit(message, "❌ 获取用户失败");
        return;
      }

      if (!participant) {
        const errorText = resolutionError === 'TARGET_ENTITY_UNRESOLVABLE'
          ? '❌ 无法解析该用户ID（会话未见过且不在任一管理群中）。可先 `.refresh` 后重试，或回复其一则消息'
          : '❌ 获取用户失败';
        await MessageManager.smartEdit(message, errorText);
        return;
      }

      const groups = await GroupManager.getManagedGroups(client);
      
      if (groups.length === 0) {
        await MessageManager.smartEdit(message, "❌ 无管理群组");
        return;
      }

      // 前置预检：过滤掉 bot 无法执行解封的群组（未入群 / 无权限 / 无效 chat id）
      const me = await safeGetMe(client);
      const executableGroups: ManagedGroup[] = [];
      for (const group of groups) {
        const permit = me ? await getExecutablePrecheck(client, me, group) : { ok: false, reason: 'BOT_ME_UNKNOWN' };
        if (!permit.ok) {
          console.log(`[unsb] 跳过群组 ${group.title}(${group.id}): bot 无法操作 (${permit.reason ?? 'UNKNOWN'})`);
          continue;
        }
        executableGroups.push(group);
      }

      // 权限检查：并发检查目标是否为管理员（使用 p-limit 控制并发避免 flood）
      const checkLimitUnban = (await ensurePLimit())(4);
      const adminResultsUnban = await Promise.allSettled(
        executableGroups.map((group) =>
          checkLimitUnban(async () => {
            try {
              const target = await resolvePermissionTarget(client, group);
              return await PermissionManager.isTargetAdmin(client, target, uid);
            } catch {
              return false;
            }
          })
        )
      );
      const adminGroups = adminResultsUnban.filter(
        (r) => r.status === 'fulfilled' && r.value
      ).length;

      if (adminGroups > 0) {
        const hasConfirm = args.includes('true');
        if (!hasConfirm) {
          await MessageManager.smartEdit(message, `⚠️ 目标在 ${adminGroups} 个管理群中具有管理员身份，请在命令后加上 <code>true</code> 确认执行`);
          return;
        }
      }

      const display = UserResolver.formatUser(user, uid);
      
      // 立即返回处理中状态
      const status = await MessageManager.smartEdit(
        message,
        `🔓 在${executableGroups.length}个频道/群组中解封该用户...`,
        0
      );

      // 后台处理
      const backgroundProcess = async () => {
        const startTime = Date.now();
        const {
          success = 0,
          failed = groups.length,
          unresolved = false,
          unresolvedReason,
        } = await BanManager.batchUnbanUser(client, executableGroups, uid, participant).catch(() => ({
          success: 0,
          failed: executableGroups.length,
          unresolved: true,
          unresolvedReason: 'UNKNOWN_ERROR',
        }));
        
        const elapsed = (Date.now() - startTime) / 1000;

        // 内部日志：记录失败原因
        if (!unresolved && failed > 0) {
          console.warn(`[unsb] 解封失败: failed=${failed}/${groups.length}`);
        }

        const failureSummary = unresolved
          ? ` | ⚠️ 目标实体无法解析：${htmlEscape(unresolvedReason || 'UNKNOWN_ERROR')}`
          : failed > 0
            ? ` | ⚠️ ${failed} 个频道/群组解封失败`
            : '';
        const result = `✅ 在${success}个频道/群组中解封该用户 ${htmlEscape(display)}${failureSummary} | ⏱️${elapsed.toFixed(1)}s`;
        
        const lc2 = getCurrentGenerationContext();
        if (lc2) {
          lc2.setTimeout(() => {
            MessageManager.smartEdit(status, result, 30).catch(() => {});
          }, 100, { label: 'aban:unsb-result-update' });
        }
      };

      backgroundProcess().catch(() => {});
    } catch (error: any) {
      await MessageManager.smartEdit(message, `❌ ${error.message}`);
    }
  }
}

// ==================== 插件主类 ====================
class AbanPlugin extends Plugin {
  description: string = HELP_TEXT;

  cleanup(): void {
    // Lifecycle-aware timers are now managed by GenerationContext
    // and cleaned up automatically on reload. No manual cleanup needed.
  }

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    // 帮助命令
    aban: async (msg) => {
      await MessageManager.smartEdit(msg, HELP_TEXT);
    },

    // 基础管理命令
    kick: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleBasicCommand(client, msg, 'kick');
    },

    ban: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleBasicCommand(client, msg, 'ban');
    },

    unban: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleBasicCommand(client, msg, 'unban');
    },

    mute: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleBasicCommand(client, msg, 'mute');
    },

    unmute: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleBasicCommand(client, msg, 'unmute');
    },

    // 批量管理命令
    sb: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleSuperBan(client, msg);
    },

    unsb: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }
      await CommandHandlers.handleSuperUnban(client, msg);
    },

    // 系统命令
    refresh: async (msg) => {
      const client = await getGlobalClient();
      if (!client) {
        await MessageManager.smartEdit(msg, "❌ 客户端未初始化");
        return;
      }

      const status = await MessageManager.smartEdit(msg, "🔄 刷新中...", 0);
      
      try {
        await GroupManager.clearCache();
        const groups = await GroupManager.getManagedGroups(client);
        await MessageManager.smartEdit(status, `✅ 已刷新 ${groups.length} 个有管理权的群组`);
      } catch (error: any) {
        await MessageManager.smartEdit(status, `❌ 刷新失败`);
      }
    }
  };
}

// 导出插件实例
export default new AbanPlugin();
