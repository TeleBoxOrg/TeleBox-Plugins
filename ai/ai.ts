import { Plugin, type PanelSettingsAdapter, type PanelSettingField } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getPrefixes } from "@utils/pluginManager";
import { openStore, type Store } from "@utils/lowdbStore";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { TelegramFormatter } from "@utils/telegramFormatter";
import { TelegraphFormatter } from "@utils/telegraphFormatter";
import { execFile } from "child_process";
import fs from "fs";
import * as path from "path";
import axios, {
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
} from "axios";
let _sharp: any;
const sharp = (...args: any[]) => {
  if (!_sharp) _sharp = require("sharp");
  return _sharp(...args);
};
import http from "http";
import https from "https";
import { promisify } from "util";
import { safeGetReplyMessage } from "@utils/safeGetMessages";

import { htmlEscape } from "@utils/htmlEscape";

interface ProviderConfig {
  tag: string;
  url: string;
  key: string;
  type?: ProviderType;
  stream: boolean;
  responses: boolean;
}

interface TelegraphItem {
  url: string;
  title: string;
  createdAt: string;
}

interface McpServerConfig {
  tag: string;
  url: string;
  key: string;
}

interface McpConfig {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
}

interface DB {
  version?: number;
  configs: Record<string, ProviderConfig>;
  currentChatTag: string;
  currentChatModel: string;
  currentSearchTag: string;
  currentSearchModel: string;
  currentImageTag: string;
  currentImageModel: string;
  currentVideoTag: string;
  currentVideoModel: string;
  imagePreview: boolean;
  videoPreview: boolean;
  videoAudio: boolean;
  videoDuration: number;
  prompt: string;
  collapse: boolean;
  timeout: number;
  telegraphToken: string;
  telegraph: {
    enabled: boolean;
    limit: number;
    list: TelegraphItem[];
  };
  mcp: McpConfig;
}

/** 单台 MCP 服务器的工具索引: 生图/生视频工具 + 异步结果轮询工具 */
interface McpServerTools {
  server: McpServerConfig;
  imageTools: McpToolDef[];
  videoTools: McpToolDef[];
  resultTool: McpToolDef | null;
}

type AIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface AIImage {
  data?: Buffer;
  url?: string;
  mimeType: string;
}

interface AIVideo {
  data?: Buffer;
  url?: string;
  mimeType: string;
}

type ResolvedImageData = {
  data: Buffer;
  mimeType: string;
};

interface AbortToken {
  readonly aborted: boolean;
  readonly reason?: string;
  readonly signal: AbortSignal;
  abort(reason?: string): void;
  throwIfAborted(): void;
}

interface FeatureHandler {
  readonly name: string;
  readonly command: string;
  readonly description: string;
  execute(msg: Api.Message, args: string[], prefixes: string[]): Promise<void>;
}

interface Middleware {
  process<T>(
    input: T,
    next: (input: T, token?: AbortToken) => Promise<any>,
    token?: AbortToken,
  ): Promise<any>;
}

const execFileAsync = promisify(execFile);

// 生图/生视频长任务的请求级超时覆盖(毫秒),不受全局 timeout 配置限制
const MEDIA_SYNC_TIMEOUT_MS = 300_000; // 同步生图请求

type AuthMode = "bearer" | "query-key";

type ProviderMode = "chat" | "search" | "image" | "video";

const PROVIDER_TYPES = [
  "openai-compatible",
  "openai",
  "gemini",
  "doubao",
  "moonshot",
  "local-cliproxy",
  "muse",
  "fal",
  "zhipu",
  "replicate",
  "kling",
] as const;

type ProviderType = (typeof PROVIDER_TYPES)[number];
const PROVIDER_TYPE_OPTIONS = PROVIDER_TYPES.join("/");

type ProviderStrategy =
  | "openai-rest"
  | "gemini-rest"
  | "doubao-rest"
  | "gemini-image-rest"
  | "gemini-video-rest"
  | "muse-rest"
  | "muse-video-rest"
  | "fal-rest"
  | "zhipu-image-rest"
  | "zhipu-video-rest"
  | "replicate-rest"
  | "kling-rest";

type ModelMatchRule = {
  type: "prefix" | "exact" | "includes" | "regex";
  value: string;
};

type ImageDefaults = {
  size?: string;
  quality?: string;
  responseFormat?: "b64_json" | "url";
  extraParams?: Record<string, any>;
};

type VideoDefaults = {
  responseFormat?: "b64_json" | "url";
  extraParams?: Record<string, any>;
};

type ProviderModelRule = {
  match: ModelMatchRule;
  override: Partial<ProviderModeConfig>;
};

type ProviderModeConfig = {
  strategy: ProviderStrategy;
  endpoint?: string;
  authMode?: AuthMode;
  baseUrlType?: "origin" | "openai" | "gemini" | "raw";
  imageDefaults?: ImageDefaults;
  videoDefaults?: VideoDefaults;
  imageUrlPolicy?: "any" | "data-only";
  supportsEdit?: boolean;
  modelRules?: ProviderModelRule[];
};

type ProviderProfile = {
  id: ProviderType;
  authMode?: AuthMode;
  modes: Partial<Record<ProviderMode, ProviderModeConfig>>;
};

type VideoImageMode = "auto" | "reference" | "first" | "firstlast";

type ChatContext = {
  providerConfig: ProviderConfig;
  model: string;
  config: DB;
  modeConfig: ProviderModeConfig;
  question: string;
  images: AIContentPart[];
  token?: AbortToken;
};

type ImageContext = {
  providerConfig: ProviderConfig;
  model: string;
  config: DB;
  modeConfig: ProviderModeConfig;
  prompt: string;
  image?: AIImage;
  token?: AbortToken;
};

type VideoContext = {
  providerConfig: ProviderConfig;
  model: string;
  config: DB;
  modeConfig: ProviderModeConfig;
  prompt: string;
  images: AIContentPart[];
  imageMode: VideoImageMode;
  token?: AbortToken;
};

type StrategyHandler = {
  chat?: (ctx: ChatContext) => Promise<{ text: string; images: AIImage[] }>;
  search?: (ctx: ChatContext) => Promise<{
    text: string;
    sources: Array<{ url: string; title?: string }>;
  }>;
  image?: (ctx: ImageContext) => Promise<AIImage[]>;
  video?: (ctx: VideoContext) => Promise<AIVideo[]>;
};

const DEFAULT_PROVIDER_TYPE: ProviderType = "openai";

const mapHostsToProviderType = (
  hostList: string[],
  providerType: ProviderType,
): Record<string, ProviderType> => {
  const out: Record<string, ProviderType> = {};
  for (const h of hostList) {
    const host = h.trim();
    if (!host) continue;
    out[host] = providerType;
  }
  return out;
};

const createProviderProfile = (
  id: ProviderType,
  options: Omit<ProviderProfile, "id">,
): ProviderProfile => ({
  id,
  ...options,
});

const createOpenAIProfile = (
  id: "openai-compatible" | "openai",
): ProviderProfile =>
  createProviderProfile(id, {
    authMode: "bearer",
    modes: {
      chat: { strategy: "openai-rest" },
      search: { strategy: "openai-rest" },
      image: { strategy: "openai-rest", supportsEdit: true },
      video: { strategy: "openai-rest", endpoint: "chat/completions" },
    },
  });

const PROVIDER_PROFILES: Record<ProviderType, ProviderProfile> = {
  "openai-compatible": createOpenAIProfile("openai-compatible"),
  openai: createOpenAIProfile("openai"),
  gemini: createProviderProfile("gemini", {
    authMode: "query-key",
    modes: {
      chat: { strategy: "gemini-rest" },
      search: { strategy: "gemini-rest" },
      image: { strategy: "gemini-rest" },
      video: {
        strategy: "gemini-video-rest",
        baseUrlType: "gemini",
        endpoint: "v1beta/models/{model}:generateVideos",
      },
    },
  }),
  doubao: createProviderProfile("doubao", {
    authMode: "bearer",
    modes: {
      chat: {
        strategy: "openai-rest",
        baseUrlType: "origin",
        endpoint: "api/v3/chat/completions",
        imageUrlPolicy: "data-only",
      },
      image: {
        strategy: "doubao-rest",
        baseUrlType: "origin",
        endpoint: "api/v3/images/generations",
        imageDefaults: {
          size: "2K",
          responseFormat: "url",
          extraParams: {
            sequential_image_generation: "disabled",
            watermark: true,
          },
        },
        supportsEdit: true,
      },
      video: {
        strategy: "doubao-rest",
        baseUrlType: "origin",
        endpoint: "api/v3/contents/generations/tasks",
        videoDefaults: {
          extraParams: {},
        },
      },
    },
  }),
  moonshot: createProviderProfile("moonshot", {
    authMode: "bearer",
    modes: {
      chat: { strategy: "openai-rest" },
    },
  }),
  "local-cliproxy": createProviderProfile("local-cliproxy", {
    authMode: "query-key",
    modes: {
      chat: { strategy: "openai-rest", baseUrlType: "openai" },
      search: {
        strategy: "openai-rest",
        baseUrlType: "openai",
        modelRules: [
          {
            match: { type: "includes", value: "gemini" },
            override: {
              strategy: "gemini-rest",
              baseUrlType: "gemini",
            },
          },
        ],
      },
      image: {
        strategy: "gemini-image-rest",
        baseUrlType: "gemini",
        endpoint: "models/{model}:generateContent",
        authMode: "query-key",
        supportsEdit: true,
      },
      video: {
        strategy: "openai-rest",
        baseUrlType: "openai",
        endpoint: "chat/completions",
      },
    },
  }),
  muse: createProviderProfile("muse", {
    authMode: "bearer",
    modes: {
      chat: { strategy: "openai-rest", baseUrlType: "openai" },
      search: { strategy: "openai-rest", baseUrlType: "openai" },
      image: {
        strategy: "muse-rest",
        baseUrlType: "openai",
        supportsEdit: true,
        imageDefaults: { responseFormat: "url" },
      },
      video: {
        strategy: "muse-video-rest",
        baseUrlType: "openai",
      },
    },
  }),
  fal: createProviderProfile("fal", {
    authMode: "bearer",
    modes: {
      image: {
        strategy: "fal-rest",
        baseUrlType: "raw",
        imageDefaults: { responseFormat: "url" },
      },
      video: {
        strategy: "fal-rest",
        baseUrlType: "raw",
      },
    },
  }),
  zhipu: createProviderProfile("zhipu", {
    authMode: "bearer",
    modes: {
      image: {
        strategy: "zhipu-image-rest",
        baseUrlType: "origin",
        endpoint: "api/paas/v4/images/generations",
        imageDefaults: { responseFormat: "url" },
      },
      video: {
        strategy: "zhipu-video-rest",
        baseUrlType: "origin",
        endpoint: "api/paas/v4/videos/generations",
      },
    },
  }),
  replicate: createProviderProfile("replicate", {
    authMode: "bearer",
    modes: {
      image: {
        strategy: "replicate-rest",
        baseUrlType: "origin",
        imageDefaults: { responseFormat: "url" },
      },
      video: {
        strategy: "replicate-rest",
        baseUrlType: "origin",
      },
    },
  }),
  kling: createProviderProfile("kling", {
    authMode: "bearer",
    modes: {
      image: {
        strategy: "kling-rest",
        baseUrlType: "origin",
        endpoint: "v1/images/generations",
      },
      video: {
        strategy: "kling-rest",
        baseUrlType: "origin",
        endpoint: "v1/videos/image2video",
      },
    },
  }),
};

const PROVIDER_HOST_TYPES: Record<string, ProviderType> = {
  "generativelanguage.googleapis.com": "gemini",
  "ark.cn-beijing.volces.com": "doubao",
  "api.openai.com": "openai",
  "api.moonshot.cn": "moonshot",
  "open.bigmodel.cn": "zhipu",
  "fal.run": "fal",
  "queue.fal.run": "fal",
  "api.replicate.com": "replicate",
  "api.klingai.com": "kling",
  ...mapHostsToProviderType(["127.0.0.1", "api.abjj.de"], "local-cliproxy"),
};

const getProviderHost = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

const isHttpUrl = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

const isProviderType = (value: string): value is ProviderType =>
  (PROVIDER_TYPES as readonly string[]).includes(value);

const normalizeProviderType = (value: unknown): ProviderType | undefined => {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return isProviderType(normalized) ? normalized : undefined;
};

const resolveProviderType = (
  providerConfig?: Pick<ProviderConfig, "url" | "type"> | null,
): ProviderType => {
  const configuredType = normalizeProviderType(providerConfig?.type);
  if (configuredType) return configuredType;
  const host = providerConfig?.url ? getProviderHost(providerConfig.url) : null;
  if (!host) return DEFAULT_PROVIDER_TYPE;
  return PROVIDER_HOST_TYPES[host] ?? DEFAULT_PROVIDER_TYPE;
};

const getProviderProfile = (
  providerConfig?: Pick<ProviderConfig, "url" | "type"> | null,
): ProviderProfile => PROVIDER_PROFILES[resolveProviderType(providerConfig)];

const isOpenAIProviderType = (providerType: ProviderType): boolean =>
  providerType === "openai" || providerType === "openai-compatible";

const formatProviderTypeLabel = (
  providerConfig: Pick<ProviderConfig, "url" | "type">,
): string => {
  const configuredType = normalizeProviderType(providerConfig.type);
  if (configuredType) return configuredType;
  return `auto -> ${resolveProviderType(providerConfig)}`;
};

const mergeDefaults = <T extends { extraParams?: Record<string, any> }>(
  a?: T,
  b?: T,
): T | undefined => {
  if (!a && !b) return undefined;
  return {
    ...(a || {}),
    ...(b || {}),
    extraParams: { ...(a?.extraParams || {}), ...(b?.extraParams || {}) },
  } as T;
};

const matchModelRule = (model: string, rule: ModelMatchRule): boolean => {
  if (!model) return false;
  if (rule.type === "exact") return model === rule.value;
  if (rule.type === "prefix") return model.startsWith(rule.value);
  if (rule.type === "includes") return model.includes(rule.value);
  if (rule.type === "regex") {
    try {
      return new RegExp(rule.value).test(model);
    } catch {
      return false;
    }
  }
  return false;
};

const resolveModeConfig = (
  profile: ProviderProfile,
  mode: ProviderMode,
  model: string,
): ProviderModeConfig | undefined => {
  const base = profile.modes[mode];
  if (!base) return undefined;
  const rules = base.modelRules || [];
  const matchedRule = rules.find((rule) => matchModelRule(model, rule.match));
  if (!matchedRule) return { ...base };
  const ruleOverrides = matchedRule.override || {};
  return {
    ...base,
    ...ruleOverrides,
    imageDefaults: mergeDefaults(
      base.imageDefaults,
      ruleOverrides.imageDefaults,
    ),
    videoDefaults: mergeDefaults(
      base.videoDefaults,
      ruleOverrides.videoDefaults,
    ),
  };
};

const resolveBaseUrl = (
  providerConfig: ProviderConfig,
  modeConfig: ProviderModeConfig,
): string => {
  const baseType = modeConfig.baseUrlType ?? "raw";
  if (baseType === "origin") {
    return new URL(providerConfig.url).origin;
  }
  if (baseType === "openai") {
    return normalizeOpenAIBaseUrl(providerConfig.url);
  }
  if (baseType === "gemini") {
    return normalizeGeminiBaseUrl(providerConfig.url);
  }
  return providerConfig.url;
};

const resolveEndpointUrl = (baseUrl: string, endpoint?: string): string => {
  if (!endpoint) return baseUrl;
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const cleaned = endpoint.startsWith("/") ? endpoint.slice(1) : endpoint;
  return new URL(cleaned, base).toString();
};

const resolveResponsesEndpointUrl = (
  providerConfig: ProviderConfig,
  modeConfig: ProviderModeConfig,
): string => {
  const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
  const currentUrl = modeConfig.endpoint
    ? resolveEndpointUrl(baseUrl, modeConfig.endpoint)
    : baseUrl;
  const responsesBaseUrl = normalizeOpenAIBaseUrl(currentUrl);
  return resolveEndpointUrl(responsesBaseUrl, "responses");
};

const getMessageText = (m?: Api.Message | null): string => {
  if (!m) return "";
  const text = (m as any).message ?? (m as any).text ?? "";
  return typeof text === "string" ? text : "";
};

const buildResponsesInputContent = (
  text: string,
  images: AIContentPart[],
): Array<
  | { type: "input_text"; text: string }
  | {
      type: "input_image";
      image_url: string;
    }
> => {
  const parts: Array<
    | { type: "input_text"; text: string }
    | {
        type: "input_image";
        image_url: string;
      }
  > = [];

  if (text.trim()) {
    parts.push({ type: "input_text", text: text.trim() });
  }

  for (const part of images) {
    if (part.type !== "image_url") continue;
    parts.push({
      type: "input_image",
      image_url: part.image_url.url,
    });
  }

  return parts;
};

const extractErrorMessage = (error: any): string => {
  const msgText = typeof error?.message === "string" ? error.message : "";
  const reasonText =
    typeof error?.cause === "string"
      ? error.cause
      : error?.cause
        ? String(error.cause)
        : error?.config?.signal?.reason
          ? String(error.config.signal.reason)
          : "";

  if ((msgText + reasonText).includes("请求超时")) return "请求超时";
  if (error?.name === "AbortError" || msgText.toLowerCase().includes("aborted"))
    return "操作已取消";
  if (error?.code === "ECONNABORTED") return "请求超时";
  if (error?.response?.status === 429) return "请求过于频繁，请稍后重试";
  return (
    error?.response?.data?.error?.message ||
    error?.response?.data?.message ||
    msgText ||
    "未知错误"
  );
};

class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

const requireUser = (condition: any, message: string): void => {
  if (!condition) throw new UserError(message);
};

/** 校验对应模式已配置 API 与模型, 未配置给出设置指引 */
const requireAiModeConfig = (config: DB, mode: ProviderMode): void => {
  const tagKey = `current${mode[0].toUpperCase()}${mode.slice(1)}Tag` as keyof DB;
  const modelKey = `current${mode[0].toUpperCase()}${mode.slice(1)}Model` as keyof DB;
  const tag = config[tagKey] as string;
  const model = config[modelKey] as string;
  if (tag && model && config.configs[tag]) return;
  const prefixes = getPrefixes();
  throw new UserError(
    `请先配置 API 并设置模型\n使用 ${prefixes[0]}ai config add <tag> <url> <key> [type] 和 ${prefixes[0]}ai model ${mode} <tag> <model-path>`,
  );
};

type ProcessingKind = "chat" | "search" | "image" | "video";

const PROCESSING_TEXT: Record<ProcessingKind, string> = {
  chat: "💬 <b>AI 正在思考…</b>",
  search: "🔎 <b>正在联网搜索…</b>",
  image: "🖼️ <b>正在生成图片…</b>",
  video: "🎬 <b>正在生成视频…</b>",
};

const formatErrorForDisplay = (error: any): string => {
  const isAbort =
    error?.name === "AbortError" ||
    (typeof error?.message === "string" &&
      error.message.toLowerCase().includes("aborted"));
  if (error instanceof UserError || isAbort) {
    if (extractErrorMessage(error) === "请求超时")
      return `❌ <b>错误:</b> 请求超时`;
    return `🚫 ${error instanceof UserError ? error.message : "操作已取消"}`;
  }
  return `❌ <b>错误:</b> ${extractErrorMessage(error)}`;
};

const sendProcessing = async (
  msg: Api.Message,
  kind: ProcessingKind,
): Promise<void> => {
  await MessageSender.sendOrEdit(msg, PROCESSING_TEXT[kind], {
    parseMode: "html",
  });
};

const sendErrorMessage = async (
  msg: Api.Message,
  error: any,
  trigger?: Api.Message,
): Promise<void> => {
  await MessageSender.sendOrEdit(trigger || msg, formatErrorForDisplay(error), {
    parseMode: "html",
  });
};

/** Telegraph 长文回复块: Q/A 折叠 + 页面链接 + Powered by */
const formatTelegraphReply = (
  telegraphUrl: string,
  safeQuestion: string,
  config: DB,
  poweredByTag: string,
): string => {
  const poweredByText = `\n<i>🍀Powered by ${poweredByTag}</i>`;
  const qBlock = config.collapse
    ? `Q:\n<blockquote expandable>${safeQuestion}</blockquote>\n`
    : `Q:\n${safeQuestion}\n`;
  const aContent = `📰内容较长，Telegraph 观感更好:\n🔗 <a href="${telegraphUrl}">点我阅读内容</a>`;
  const aBlock = config.collapse
    ? `A:\n<blockquote expandable>${aContent}</blockquote>${poweredByText}`
    : `A:\n${aContent}${poweredByText}`;
  return qBlock + aBlock;
};

const parseDataUrl = (
  url: string,
): { mimeType: string; data: Buffer } | null => {
  const match = url.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  return { mimeType: match[1], data: Buffer.from(match[2], "base64") };
};

const normalizeDownloadedMedia = async (
  downloaded: any,
): Promise<Buffer | null> => {
  if (!downloaded) return null;
  if (Buffer.isBuffer(downloaded)) return downloaded;
  if (typeof downloaded === "string" && downloaded.length > 0) {
    try {
      const stat = await fs.promises.stat(downloaded);
      if (!stat.isFile()) return null;
      return await fs.promises.readFile(downloaded);
    } catch {
      return null;
    }
  }
  return null;
};

const getImageExtensionForMime = (mimeType: string): string => {
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "image/gif") return ".gif";
  return ".jpg";
};

const extractFirstFrame = async (buffer: Buffer): Promise<Buffer | null> => {
  try {
    return await sharp(buffer, { animated: true }).png().toBuffer();
  } catch {
    return null;
  }
};

const getDocumentThumb = (doc: Api.Document): Api.TypePhotoSize | undefined => {
  const thumbs = doc.thumbs || [];
  if (thumbs.length === 0) return undefined;
  return thumbs[thumbs.length - 1];
};

const resolveImageInputs = async (
  parts: AIContentPart[],
  httpClient: HttpClient,
  token?: AbortToken,
  options?: { allowFailures?: boolean },
): Promise<ResolvedImageData[]> => {
  const resolved: ResolvedImageData[] = [];
  const allowFailures = options?.allowFailures ?? false;
  for (const part of parts) {
    if (part.type !== "image_url") continue;
    const dataUrl = parseDataUrl(part.image_url.url);
    if (dataUrl) {
      resolved.push({ data: dataUrl.data, mimeType: dataUrl.mimeType });
      if (!allowFailures) break;
      continue;
    }
    try {
      const image = await resolveAIImageData(
        { url: part.image_url.url, mimeType: "image/jpeg" },
        httpClient,
        token,
      );
      if (image?.data) {
        resolved.push({ data: image.data, mimeType: image.mimeType });
        if (!allowFailures) break;
      }
    } catch (error) {
      if (!allowFailures) throw error;
    }
  }
  return resolved;
};

const resolveImagePart = async (
  parts: AIContentPart[],
  httpClient: HttpClient,
  token?: AbortToken,
): Promise<AIImage | null> => {
  const resolved = await resolveImageInputs(parts, httpClient, token, {
    allowFailures: false,
  });
  if (!resolved.length) return null;
  return { data: resolved[0].data, mimeType: resolved[0].mimeType };
};

const collectImagePartsFromSingleMessage = async (
  msg: Api.Message,
  out: AIContentPart[],
): Promise<void> => {
  if (!msg.media || !msg.client) return;

  if (msg.media instanceof Api.MessageMediaPhoto) {
    const downloaded = await msg.client.downloadMedia(msg);
    const buffer = await normalizeDownloadedMedia(downloaded);
    if (!buffer) return;
    const dataUrl = `data:image/jpeg;base64,${buffer.toString("base64")}`;
    out.push({ type: "image_url", image_url: { url: dataUrl } });
    return;
  }

  if (
    msg.media instanceof Api.MessageMediaDocument &&
    msg.media.document instanceof Api.Document
  ) {
    const doc = msg.media.document;
    const docMime = doc.mimeType || "";
    const isAnimated =
      docMime === "image/gif" ||
      docMime === "video/webm" ||
      docMime === "application/x-tgsticker" ||
      docMime === "application/x-tg-sticker" ||
      doc.attributes?.some(
        (attr) => attr instanceof Api.DocumentAttributeAnimated,
      );

    const thumb = getDocumentThumb(doc);

    if (!isAnimated && docMime.startsWith("image/")) {
      const downloaded = await msg.client.downloadMedia(msg);
      const buffer = await normalizeDownloadedMedia(downloaded);
      if (!buffer) return;
      const dataUrl = `data:${docMime};base64,${buffer.toString("base64")}`;
      out.push({ type: "image_url", image_url: { url: dataUrl } });
      return;
    }

    let frameBuffer: Buffer | null = null;

    if (thumb) {
      const downloaded = await msg.client.downloadMedia(msg, { thumb });
      const buffer = await normalizeDownloadedMedia(downloaded);
      if (buffer) {
        try {
          frameBuffer = await sharp(buffer).png().toBuffer();
        } catch {
          frameBuffer = buffer;
        }
      }
    }

    if (!frameBuffer) {
      const downloaded = await msg.client.downloadMedia(msg);
      const buffer = await normalizeDownloadedMedia(downloaded);
      if (buffer) {
        try {
          frameBuffer = await extractFirstFrame(buffer);
        } catch {
          frameBuffer = null;
        }
      }
    }

    if (!frameBuffer) return;

    const dataUrl = `data:image/png;base64,${frameBuffer.toString("base64")}`;
    out.push({ type: "image_url", image_url: { url: dataUrl } });
  }
};

/** 取消息所在相册 (groupedId 相同) 的全部消息, 按 id 升序 */
const getAlbumMessages = async (msg: Api.Message): Promise<Api.Message[]> => {
  const rawGroupedId = (msg as any).groupedId;
  const groupedId = rawGroupedId ? rawGroupedId.toString() : undefined;
  if (!groupedId || !msg.client) return [msg];

  const peer = msg.chatId || msg.peerId;
  const sameGroupMessages: Api.Message[] = [];

  for await (const m of msg.client.iterMessages(peer, { limit: 50 })) {
    if (!(m instanceof Api.Message)) continue;
    const g = (m as any).groupedId;
    if (!g || g.toString() !== groupedId) continue;
    sameGroupMessages.push(m);
  }

  sameGroupMessages.sort((a, b) => Number(a.id) - Number(b.id));
  return sameGroupMessages;
};

const getMessageImageParts = async (
  msg?: Api.Message,
): Promise<AIContentPart[]> => {
  if (!msg?.client) return [];

  const parts: AIContentPart[] = [];
  for (const m of await getAlbumMessages(msg)) {
    await collectImagePartsFromSingleMessage(m, parts);
  }
  return parts;
};

const getGroupedMessageIds = async (msg: Api.Message): Promise<number[]> => {
  if (!msg?.client) return [];
  const ids = (await getAlbumMessages(msg)).map((m) => Number(m.id));
  if (!ids.includes(Number(msg.id))) ids.push(Number(msg.id));
  return Array.from(new Set(ids)).sort((a, b) => a - b);
};

const deleteMessageOrGroup = async (msg: Api.Message): Promise<void> => {
  try {
    if (!msg?.client) return;
    const peer = msg.chatId || msg.peerId;
    const ids = await getGroupedMessageIds(msg);

    if (ids.length > 1) {
      await msg.client.deleteMessages(peer, ids, { revoke: true });
      return;
    }
    await msg.delete();
  } catch {}
};

const getHeaderContentType = (headers: unknown): string | undefined => {
  if (!headers || typeof headers !== "object") return undefined;
  const contentType = (headers as unknown as Record<string, unknown>)["content-type"];
  if (typeof contentType === "string") {
    return contentType.split(";")[0];
  }
  if (Array.isArray(contentType)) {
    const first = contentType.find((value) => typeof value === "string");
    if (typeof first === "string") {
      return first.split(";")[0];
    }
  }
  return undefined;
};

const getVideoExtensionForMime = (mimeType: string): string => {
  if (mimeType === "video/webm") return ".webm";
  if (mimeType === "video/quicktime") return ".mov";
  return ".mp4";
};

/** 下载媒体 URL 转 Buffer, content-type 优先取响应头, 兜底 fallbackMime */
const downloadMediaBuffer = async (
  url: string,
  httpClient: HttpClient,
  fallbackMime: string,
  token?: AbortToken,
): Promise<{ data: Buffer; mimeType: string }> => {
  const response = await httpClient.request(
    {
      url,
      method: "GET",
      responseType: "arraybuffer",
    },
    token,
  );
  const contentType = getHeaderContentType(response.headers) || fallbackMime;
  return { data: Buffer.from(response.data), mimeType: contentType };
};

const resolveAIImageData = (
  image: AIImage,
  httpClient: HttpClient,
  token?: AbortToken,
): Promise<AIImage | null> => {
  if (image.data) return Promise.resolve(image);
  if (!image.url) return Promise.resolve(null);
  return downloadMediaBuffer(image.url, httpClient, image.mimeType || "image/jpeg", token);
};

const resolveAIVideoData = (
  video: AIVideo,
  httpClient: HttpClient,
  token?: AbortToken,
): Promise<AIVideo | null> => {
  if (video.data) return Promise.resolve(video);
  if (!video.url) return Promise.resolve(null);
  return downloadMediaBuffer(video.url, httpClient, video.mimeType || "video/mp4", token);
};

// 带鉴权头的媒体下载（muse 网关 MEDIA_AUTH_REQUIRED=true 时媒体地址需要 Bearer）
const downloadMediaWithAuth = async (
  url: string,
  apiKey: string,
  httpClient: HttpClient,
  fallbackMime: string,
  token?: AbortToken,
): Promise<{ data: Buffer; mimeType: string }> => {
  const response = await httpClient.request(
    {
      url,
      method: "GET",
      responseType: "arraybuffer",
      headers: { Authorization: `Bearer ${apiKey}` },
    },
    token,
  );
  const contentType =
    getHeaderContentType(response.headers) || fallbackMime;
  return { data: Buffer.from(response.data), mimeType: contentType };
};

const videoHasAudioTrack = async (filePath: string): Promise<boolean> => {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_streams",
      "-select_streams",
      "a:0",
      "-of",
      "json",
      filePath,
    ]);

    const info = JSON.parse(stdout);
    const streams = info.streams || [];
    return streams.length > 0;
  } catch {
    return false;
  }
};

const ensureVideoHasAudio = async (
  inputPath: string,
  outputPath: string,
): Promise<string> => {
  try {
    const hasAudio = await videoHasAudioTrack(inputPath);
    if (hasAudio) {
      return inputPath;
    }

    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      inputPath,
      "-f",
      "lavfi",
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=44100",
      "-c:v",
      "copy",
      "-shortest",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      outputPath,
    ]);

    return outputPath;
  } catch {
    return inputPath;
  }
};

const createAbortToken = (): AbortToken => {
  const controller = new AbortController();
  return {
    get aborted() {
      return controller.signal.aborted;
    },
    get reason() {
      return controller.signal.reason?.toString();
    },
    get signal() {
      return controller.signal;
    },
    abort(reason?: string) {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    throwIfAborted() {
      if (controller.signal.aborted) {
        throw new UserError(
          controller.signal.reason?.toString() || "操作已取消",
        );
      }
    },
  };
};

const sleep = (ms: number, token?: AbortToken): Promise<void> => {
  return new Promise<void>((resolve, reject) => {
    token?.throwIfAborted();
    let settled = false;
    const cleanup = () => {
      if (!token?.signal) return;
      token.signal.removeEventListener("abort", abortHandler);
    };
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    const abortHandler = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      cleanup();
      reject(new UserError(token?.reason?.toString() || "操作已取消"));
    };
    if (token?.signal)
      token.signal.addEventListener("abort", abortHandler, { once: true });
  });
};

const retryWithFixedDelay = async <T>(
  operation: () => Promise<T>,
  maxRetries: number = 2,
  delayMs: number = 1000,
  token?: AbortToken,
): Promise<T> => {
  let lastError: any;
  for (let i = 0; i < maxRetries; i++) {
    token?.throwIfAborted();
    try {
      return await operation();
    } catch (error: any) {
      lastError = error;
      if (token?.aborted) throw error;
      if (!isRetryableError(error)) throw error;
      if (i === maxRetries - 1) break;
      await sleep(delayMs, token);
    }
  }
  throw lastError;
};

const isRetryableError = (error: any): boolean => {
  if (!error) return false;
  if (error.name === "AbortError") return false;
  if (
    typeof error.message === "string" &&
    error.message.toLowerCase().includes("aborted")
  )
    return false;

  const status = error.response?.status;
  if (typeof status === "number") {
    if (status === 429) return true;
    if (status >= 500 && status <= 599) return true;
    return false;
  }

  if (error.isAxiosError && !error.response) return true;
  if (typeof error.code === "string") return true;

  return false;
};

type TaskStatus = "pending" | "running" | "succeeded" | "failed";

interface TaskPollResult<T> {
  status: TaskStatus;
  result?: T;
  errorMessage?: string;
}

interface TaskPollOptions {
  maxAttempts?: number;
  intervalMs?: number;
}

type TaskFetchFn = (token?: AbortToken) => Promise<any>;
type TaskParseFn<T> = (data: any) => TaskPollResult<T>;

const pollTask = async <T>(
  fetchJob: TaskFetchFn,
  parseResult: TaskParseFn<T>,
  options: TaskPollOptions = {},
  token?: AbortToken,
): Promise<T> => {
  const maxAttempts = options.maxAttempts ?? 303;
  const intervalMs = options.intervalMs ?? 2000;

  for (let i = 0; i < maxAttempts; i++) {
    token?.throwIfAborted();

    const data = await retryWithFixedDelay(
      () => fetchJob(token),
      2,
      1000,
      token,
    );
    const result = parseResult(data);

    if (result.status === "failed") {
      throw new Error(result.errorMessage || "任务执行失败");
    }

    if (result.status === "succeeded") {
      if (result.result === undefined) {
        throw new Error("任务成功但未返回结果");
      }
      return result.result;
    }

    await sleep(intervalMs, token);
  }

  throw new Error("任务执行超时");
};

interface MessageOptions {
  parseMode?: string;
  linkPreview?: boolean;
}

const getEditErrorText = (error: any): string => {
  const parts = [
    typeof error?.errorMessage === "string" ? error.errorMessage : "",
    typeof error?.message === "string" ? error.message : "",
  ].filter(Boolean);
  return parts.join(" ");
};

const isMessageNotModifiedError = (error: any): boolean =>
  getEditErrorText(error).includes("MESSAGE_NOT_MODIFIED");

const shouldFallbackToReplyOnEditError = (error: any): boolean => {
  const text = getEditErrorText(error);
  return (
    text.includes("MESSAGE_ID_INVALID") ||
    text.includes("MESSAGE_AUTHOR_REQUIRED")
  );
};

const getTopicRootId = (msg: Api.Message): number | undefined => {
  const typedMsg = msg as Api.Message & {
    replyTo?: { replyToTopId?: number; replyToMsgId?: number };
    replyToMsgId?: number;
  };
  return typedMsg.replyTo?.replyToTopId ?? typedMsg.replyTo?.replyToMsgId ?? typedMsg.replyToMsgId;
};

class MessageSender {
  static async sendOrEdit(
    msg: Api.Message,
    text: string,
    options?: MessageOptions,
  ): Promise<Api.Message> {
    try {
      const edited = await msg.edit({ text, ...options });
      if (edited) return edited;
    } catch (error: any) {
      if (isMessageNotModifiedError(error)) {
        return msg;
      }
      if (shouldFallbackToReplyOnEditError(error)) {
        const replied = await msg.reply({ message: text, ...options });
        if (replied) return replied;
      }
      throw error;
    }

    const replied = await msg.reply({ message: text, ...options });
    if (replied) return replied;
    throw new Error("消息发送失败");
  }

  static async sendNew(
    msg: Api.Message,
    text: string,
    options?: MessageOptions,
    replyToId?: number,
  ): Promise<Api.Message> {
    if (!msg.client) {
      throw new Error("客户端未初始化");
    }

    const topicRootId = getTopicRootId(msg);
    const replyTo = replyToId ?? topicRootId;
    return await msg.client.sendMessage(msg.chatId || msg.peerId, {
      message: text,
      ...(options || {}),
      ...(replyTo ? { replyTo } : {}),
    });
  }
}

class MessageUtils {
  private configManagerPromise: Promise<ConfigManager>;
  private httpClient: HttpClient;
  private telegraphTokenPromise: Promise<string> | null = null;

  constructor(
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
  ) {
    this.configManagerPromise = configManagerPromise;
    this.httpClient = httpClient;
  }

  async createTelegraphPage(
    markdown: string,
    titleSource?: string,
    token?: AbortToken,
  ): Promise<TelegraphItem> {
    const configManager = await this.configManagerPromise;
    const config = configManager.getConfig();

    const tgToken = await this.ensureTGToken(config, token);
    const rawTitle = (titleSource || "").replace(/\s+/g, " ").trim();
    const shortTitle =
      rawTitle.length > 24 ? `${rawTitle.slice(0, 24)}…` : rawTitle;
    const title = shortTitle || `Telegraph - ${new Date().toLocaleString()}`;
    const nodes = TelegraphFormatter.toNodes(markdown);

    const response = await this.httpClient.request(
      {
        url: "https://api.telegra.ph/createPage",
        method: "POST",
        data: {
          access_token: tgToken,
          title,
          content: nodes,
          return_content: false,
        },
      },
      token,
    );

    const url = response.data?.result?.url;
    if (!url) throw new Error(response.data?.error || "Telegraph 页面创建失败");

    return { url, title, createdAt: new Date().toISOString() };
  }

  async sendLongMessage(
    msg: Api.Message,
    text: string,
    replyToId?: number,
    token?: AbortToken,
    options?: { poweredByTag?: string },
  ): Promise<Api.Message> {
    token?.throwIfAborted();

    const configManager = await this.configManagerPromise;
    const config = configManager.getConfig();

    const poweredByTag = (options?.poweredByTag ?? config.currentChatTag) || "";
    const poweredByText = poweredByTag
      ? `\n<i>🍀Powered by ${poweredByTag}</i>`
      : "";

    if (text.length <= 4050) {
      token?.throwIfAborted();

      // 只按开头的 Q:/A: 边界拆分，避免正文中的 "A:\n" 被误切
      const qaMatch = text.match(/^Q:\n([\s\S]*?)\n\nA:\n([\s\S]+)$/);
      if (qaMatch) {
        const [, cleanQuestion, cleanAnswer] = qaMatch;
        const questionBlock = `Q:\n${this.wrapHtmlWithCollapseIfNeeded(cleanQuestion, config.collapse)}\n`;
        const answerBlock = `A:\n${this.wrapHtmlWithCollapseIfNeeded(cleanAnswer, config.collapse)}`;
        const finalText = questionBlock + answerBlock + poweredByText;

        return await this.sendHtml(msg, finalText, replyToId, false);
      }
      const finalText =
        this.wrapHtmlWithCollapseIfNeeded(text, config.collapse) +
        poweredByText;
      return await this.sendHtml(msg, finalText, replyToId, false);
    }

    const qa = text.match(/Q:\n([\s\S]+?)\n\nA:\n([\s\S]+)/);
    if (!qa) {
      token?.throwIfAborted();
      const finalText =
        this.wrapHtmlWithCollapseIfNeeded(text, config.collapse) +
        poweredByText;
      return await this.sendHtml(msg, finalText, replyToId, false);
    }

    const [, question, answer] = qa;
    const answerText = answer.replace(/^A:\n/, "");
    const chunks: string[] = [];
    let current = "";

    for (const line of answerText.split("\n")) {
      token?.throwIfAborted();
      const testLength = (current + line + "\n").length;
      if (testLength > 4050 && current) {
        chunks.push(current);
        current = line;
      } else {
        current += (current ? "\n" : "") + line;
      }
    }
    if (current) chunks.push(current);

    token?.throwIfAborted();

    const firstMessageContent =
      `Q:\n${this.wrapHtmlWithCollapseIfNeeded(question, config.collapse)}\n` +
      `A:\n${this.wrapHtmlWithCollapseIfNeeded(chunks[0], config.collapse)}`;

    const firstMessage = await this.sendHtml(
      msg,
      firstMessageContent,
      replyToId,
    );

    for (let idx = 1; idx < chunks.length; idx++) {
      if (token?.aborted) break;
      await sleep(500, token);
      if (token?.aborted) break;

      const isLast = idx === chunks.length - 1;
      const wrapped = this.wrapHtmlWithCollapseIfNeeded(
        chunks[idx],
        config.collapse,
      );
      const prefix = `📋 <b>续 (${idx}/${chunks.length - 1}):</b>\n\n`;
      const finalMessage = prefix + wrapped + (isLast ? poweredByText : "");

      await this.sendHtml(msg, finalMessage, firstMessage.id, false);
    }

    return firstMessage;
  }

  async sendImages(
    msg: Api.Message,
    images: AIImage[],
    prompt: string,
    replyToId?: number,
    token?: AbortToken,
    options?: { poweredByTag?: string },
  ): Promise<Api.Message | undefined> {
    const config = (await this.configManagerPromise).getConfig();
    return await this.sendMedia(msg, images, prompt, replyToId, token, {
      previewEnabled: config.imagePreview,
      poweredByTag: options?.poweredByTag ?? config.currentImageTag,
      collapse: config.collapse,
      directory: "ai_images",
      filePrefix: "ai",
      getExtension: getImageExtensionForMime,
      resolve: (image, mediaToken) =>
        resolveAIImageData(image, this.httpClient, mediaToken),
    });
  }

  async sendVideos(
    msg: Api.Message,
    videos: AIVideo[],
    prompt: string,
    replyToId?: number,
    token?: AbortToken,
    options?: { poweredByTag?: string },
  ): Promise<Api.Message | undefined> {
    const config = (await this.configManagerPromise).getConfig();
    return await this.sendMedia(msg, videos, prompt, replyToId, token, {
      previewEnabled: config.videoPreview,
      poweredByTag: options?.poweredByTag ?? config.currentVideoTag,
      collapse: config.collapse,
      directory: "ai_videos",
      filePrefix: "ai_video",
      rawFilePrefix: "ai_video_raw",
      getExtension: getVideoExtensionForMime,
      resolve: (video, mediaToken) =>
        resolveAIVideoData(video, this.httpClient, mediaToken),
      prepareForSend: (rawPath, finalPath) =>
        ensureVideoHasAudio(rawPath, finalPath),
    });
  }

  private async sendMedia<T extends AIImage | AIVideo>(
    msg: Api.Message,
    mediaItems: T[],
    prompt: string,
    replyToId: number | undefined,
    token: AbortToken | undefined,
    options: {
      previewEnabled: boolean;
      poweredByTag: string;
      collapse: boolean;
      directory: string;
      filePrefix: string;
      rawFilePrefix?: string;
      getExtension: (mimeType: string) => string;
      resolve: (
        item: T,
        mediaToken?: AbortToken,
      ) => Promise<{ data?: Buffer; mimeType: string } | null>;
      prepareForSend?: (rawPath: string, finalPath: string) => Promise<string>;
    },
  ): Promise<Api.Message | undefined> {
    if (!mediaItems.length) return undefined;

    const peerId = msg.chatId || msg.peerId;
    const promptText = htmlEscape(prompt);
    const promptBlock = options.collapse
      ? `<blockquote expandable>${promptText}</blockquote>`
      : promptText;
    const poweredByText = `\n<i>🍀Powered by ${options.poweredByTag}</i>`;
    const caption = promptBlock + poweredByText;
    const mediaDir = createDirectoryInAssets(options.directory);
    const timestamp = Date.now();
    let lastSent: Api.Message | undefined;

    for (let i = 0; i < mediaItems.length; i++) {
      const item = mediaItems[i];
      token?.throwIfAborted();

      const resolved = await options.resolve(item, token);
      if (!resolved?.data) continue;

      const extension = options.getExtension(resolved.mimeType);
      const rawPrefix = options.rawFilePrefix ?? options.filePrefix;
      const rawName = `${rawPrefix}_${timestamp}_${i}${extension}`;
      const finalName = `${options.filePrefix}_${timestamp}_${i}${extension}`;
      const rawPath = path.join(mediaDir, rawName);
      const finalPath = path.join(mediaDir, finalName);

      try {
        await fs.promises.writeFile(rawPath, resolved.data);
        const pathToSend = options.prepareForSend
          ? await options.prepareForSend(rawPath, finalPath)
          : rawPath;

        if (!msg.client) {
          throw new Error("客户端未初始化");
        }

        const topicRootId = getTopicRootId(msg);
        const replyTo = replyToId ?? topicRootId;
        // 操作提示只在最后一条媒体上,避免每张都刷屏
        const itemCaption =
          i === mediaItems.length - 1 ? caption : promptBlock + poweredByText;
        lastSent = await msg.client.sendFile(peerId, {
          file: pathToSend,
          forceDocument: !options.previewEnabled,
          caption: itemCaption,
          parseMode: "html",
          ...(replyTo ? { replyTo } : {}),
        });
      } finally {
        const cleanupTargets = options.prepareForSend
          ? [rawPath, finalPath]
          : [rawPath];
        for (const p of cleanupTargets) {
          fs.unlink(p, () => {});
        }
      }
    }
    return lastSent;
  }

  private async ensureTGToken(config: DB, token?: AbortToken): Promise<string> {
    if (config.telegraphToken) return config.telegraphToken;
    if (this.telegraphTokenPromise) return this.telegraphTokenPromise;

    this.telegraphTokenPromise = (async () => {
      const response = await this.httpClient.request(
        {
          url: "https://api.telegra.ph/createAccount",
          method: "POST",
          data: { short_name: "TeleBoxAI", author_name: "TeleBox" },
        },
        token,
      );

      const tgToken = response.data?.result?.access_token;
      if (!tgToken) throw new Error("Telegraph 账户创建失败");

      const configManager = await this.configManagerPromise;
      await configManager.updateConfig((cfg) => {
        cfg.telegraphToken = tgToken;
      });

      return tgToken;
    })();

    try {
      return await this.telegraphTokenPromise;
    } finally {
      this.telegraphTokenPromise = null;
    }
  }

  private wrapHtmlWithCollapseIfNeeded(
    html: string,
    collapse: boolean,
  ): string {
    return collapse ? `<blockquote expandable>${html}</blockquote>` : html;
  }

  private async sendHtml(
    msg: Api.Message,
    html: string,
    replyToId?: number,
    linkPreview?: boolean,
  ): Promise<Api.Message> {
    return await MessageSender.sendNew(
      msg,
      html,
      {
        parseMode: "html",
        ...(linkPreview === undefined ? {} : { linkPreview }),
      },
      replyToId,
    );
  }
}

interface ConfigChangeListener {
  onConfigChanged(config: DB): void | Promise<void>;
}

class ConfigManager {
  private static instancePromise: Promise<ConfigManager> | null = null;
  private listeners: ConfigChangeListener[] = [];
  private currentConfig: DB;
  private db: Store<DB> | null = null;
  private baseDir: string = "";
  private file: string = "";

  private writeQueue: Promise<void> = Promise.resolve();

  private constructor() {
    this.currentConfig = this.getDefaultConfig();
  }

  private getDefaultConfig(): DB {
    return {
      version: 2,
      configs: {},
      currentChatTag: "",
      currentChatModel: "",
      currentSearchTag: "",
      currentSearchModel: "",
      currentImageTag: "",
      currentImageModel: "",
      currentVideoTag: "",
      currentVideoModel: "",
      imagePreview: true,
      videoPreview: true,
      videoAudio: false,
      videoDuration: 5,
      prompt: "",
      collapse: true,
      timeout: 30,
      telegraphToken: "",
      telegraph: { enabled: false, limit: 5, list: [] },
      mcp: { enabled: false, servers: {} },
    };
  }

  static getInstance(): Promise<ConfigManager> {
    if (ConfigManager.instancePromise) {
      return ConfigManager.instancePromise;
    }

    ConfigManager.instancePromise = (async () => {
      const instance = new ConfigManager();
      await instance.init();
      return instance;
    })();

    return ConfigManager.instancePromise;
  }

  private async init(): Promise<void> {
    if (this.db) return;

    this.baseDir = createDirectoryInAssets("ai");
    this.file = path.join(this.baseDir, "config.json");
    this.db = await openStore<DB>(this.file, this.getDefaultConfig());

    // openStore 对同一路径每进程只 open 一次 (注册表复用)。
    // 首次打开时 db.data 即文件内容 (不存在则 init);
    // 不要调用 db.read() —— 它会丢弃未提交修改,插件热重载后
    // 二次 init 会用文件内容覆盖内存中尚未落盘的配置。
    await this.writeQueue;
    this.currentConfig = { ...this.db.data };
    const before = JSON.stringify(this.currentConfig);
    this.ensureDefaults();
    const after = JSON.stringify(this.currentConfig);
    if (before !== after) {
      this.syncDbFromConfig();
      await this.db.write();
      this.currentConfig = JSON.parse(JSON.stringify(this.db.data));
    }
  }

  // 把内存配置合并进 lowdb 持有的 data 引用 (原地,不整体替换)。
  // lowdb 8 的 patch log 依赖自身 data 引用做变更追踪,
  // 整体赋值 (db.data = {...}) 会让追踪脱节,导致写入不落盘。
  // 注意: JSON 序列化会静默丢弃 undefined,但原地赋值不会 ——
  // 必须先清洗 undefined,否则 lowdb 写盘时报 "undefined is not JSON"。
  private syncDbFromConfig(): void {
    if (!this.db) return;
    const target = this.db.data as any;
    for (const [key, value] of Object.entries(this.currentConfig)) {
      if (value === undefined) continue;
      if (value && typeof value === "object") {
        if (!target[key] || typeof target[key] !== "object") {
          target[key] = {};
        }
        Object.assign(target[key], JSON.parse(JSON.stringify(value)));
      } else {
        target[key] = value;
      }
    }
    // 删除内存中已不存在的顶层键
    for (const key of Object.keys(target)) {
      if (!(key in this.currentConfig)) {
        delete target[key];
      }
    }
  }

  getConfig(): DB {
    return { ...this.currentConfig };
  }

  async updateConfig(updater: (config: DB) => void): Promise<void> {
    this.writeQueue = this.writeQueue.then(async () => {
      const oldSnapshot: DB = JSON.parse(JSON.stringify(this.currentConfig));
      updater(this.currentConfig);

      const hasChanged =
        JSON.stringify(oldSnapshot) !== JSON.stringify(this.currentConfig);

      if (!hasChanged) {
        return;
      }

      if (this.db) {
        this.syncDbFromConfig();
        await this.db.write();
      }
      await this.notifyListeners(this.currentConfig);
    });
    return this.writeQueue;
  }

  registerListener(listener: ConfigChangeListener): void {
    this.listeners.push(listener);
  }

  unregisterListener(listener: ConfigChangeListener): void {
    const idx = this.listeners.indexOf(listener);
    if (idx > -1) this.listeners.splice(idx, 1);
  }

  async destroy(): Promise<void> {
    this.listeners = [];
    ConfigManager.instancePromise = null;
    this.db = null;
  }

  private ensureDefaults(): void {
    const cfg = this.currentConfig;

    // v1 -> v2 迁移: 标记版本号。旧配置结构 (configs/tag/model) 本身兼容,
    // 新增的 provider type (muse/fal/zhipu) 走 type 显式配置即可。
    if (typeof cfg.version !== "number") cfg.version = 2;

    if (!cfg.configs || typeof cfg.configs !== "object") {
      cfg.configs = {};
    } else {
      for (const provider of Object.values(cfg.configs)) {
        const normalized = normalizeProviderType(provider.type);
        if (normalized) {
          provider.type = normalized;
        } else {
          // 无效/未设置 type: 删除该键,而不是赋 undefined
          // (undefined 在 lowdb JSON 序列化时报错)
          delete provider.type;
        }
        if (typeof provider.stream !== "boolean") provider.stream = false;
        if (typeof provider.responses !== "boolean") provider.responses = false;
      }
    }

    if (!cfg.currentSearchTag && cfg.currentChatTag)
      cfg.currentSearchTag = cfg.currentChatTag;
    if (!cfg.currentSearchModel && cfg.currentChatModel)
      cfg.currentSearchModel = cfg.currentChatModel;
    if (!cfg.currentImageTag && cfg.currentChatTag)
      cfg.currentImageTag = cfg.currentChatTag;
    if (!cfg.currentImageModel && cfg.currentChatModel)
      cfg.currentImageModel = cfg.currentChatModel;
    if (!cfg.currentVideoTag && cfg.currentChatTag)
      cfg.currentVideoTag = cfg.currentChatTag;
    if (!cfg.currentVideoModel && cfg.currentChatModel)
      cfg.currentVideoModel = cfg.currentChatModel;

    if (typeof cfg.imagePreview !== "boolean") cfg.imagePreview = true;
    if (typeof cfg.videoPreview !== "boolean") cfg.videoPreview = true;
    if (typeof cfg.videoAudio !== "boolean") cfg.videoAudio = false;
    if (
      typeof cfg.videoDuration !== "number" ||
      !Number.isFinite(cfg.videoDuration)
    )
      cfg.videoDuration = 5;
    if (cfg.videoDuration < 5 || cfg.videoDuration > 20) cfg.videoDuration = 5;
    if (typeof cfg.collapse !== "boolean") cfg.collapse = true;
    if (
      typeof cfg.timeout !== "number" ||
      !Number.isFinite(cfg.timeout) ||
      cfg.timeout <= 0
    ) {
      cfg.timeout = 30;
    }

    if (!cfg.telegraph || typeof cfg.telegraph !== "object") {
      cfg.telegraph = { enabled: false, limit: 5, list: [] };
    } else {
      if (typeof cfg.telegraph.enabled !== "boolean")
        cfg.telegraph.enabled = false;
      if (typeof cfg.telegraph.limit !== "number" || cfg.telegraph.limit <= 0)
        cfg.telegraph.limit = 5;
      if (!Array.isArray(cfg.telegraph.list)) {
        cfg.telegraph.list = [];
      } else {
        cfg.telegraph.list = cfg.telegraph.list.filter(
          (item): item is TelegraphItem =>
            !!item &&
            typeof item.url === "string" &&
            typeof item.title === "string" &&
            typeof item.createdAt === "string",
        );
      }
    }

    if (!cfg.mcp || typeof cfg.mcp !== "object") {
      cfg.mcp = { enabled: false, servers: {} };
    } else {
      if (typeof cfg.mcp.enabled !== "boolean") cfg.mcp.enabled = false;
      if (!cfg.mcp.servers || typeof cfg.mcp.servers !== "object") {
        cfg.mcp.servers = {};
      } else {
        for (const [tag, server] of Object.entries(cfg.mcp.servers)) {
          const ok =
            !!server &&
            typeof server === "object" &&
            typeof server.tag === "string" &&
            typeof server.url === "string" &&
            typeof server.key === "string";
          if (!ok) {
            delete cfg.mcp.servers[tag];
            continue;
          }
          // 清理旧版残留的 kind 字段 (新版不再区分 image/video)
          delete (server as any).kind;
        }
      }
    }
  }

  private async notifyListeners(newConfig: DB): Promise<void> {
    for (const listener of this.listeners)
      await listener.onConfigChanged(newConfig);
  }
}

const resolveAuthMode = (
  profile: ProviderProfile,
  modeConfig: ProviderModeConfig,
  config?: ProviderConfig,
): AuthMode => {
  if (modeConfig.authMode) return modeConfig.authMode;
  if (profile.authMode) return profile.authMode;
  if (config && resolveProviderType(config) === "gemini") return "query-key";
  return "bearer";
};

const applyAuthConfig = (
  authMode: AuthMode,
  config: ProviderConfig,
  url: string,
  headers: Record<string, string>,
): { url: string; headers: Record<string, string> } => {
  if (authMode === "query-key") {
    try {
      const u = new URL(url);
      if (!u.searchParams.has("key")) u.searchParams.set("key", config.key);
      return { url: u.toString(), headers };
    } catch {
      return { url, headers };
    }
  }
  return {
    url,
    headers: {
      ...headers,
      Authorization: `Bearer ${config.key}`,
    },
  };
};

/** 组合鉴权并执行 POST JSON 请求 (provider 适配器的公共样板) */
const postAuthorizedJson = async (
  providerConfig: ProviderConfig,
  modeConfig: ProviderModeConfig,
  url: string,
  data: any,
  token?: AbortToken,
  extraHeaders?: Record<string, string>,
  timeoutMs?: number,
): Promise<any> => {
  const authMode = resolveAuthMode(
    getProviderProfile(providerConfig),
    modeConfig,
    providerConfig,
  );
  const authConfig = applyAuthConfig(
    authMode,
    providerConfig,
    url,
    { "Content-Type": "application/json", ...(extraHeaders || {}) },
  );
  const response = await httpClientRef.request(
    {
      url: authConfig.url,
      method: "POST",
      headers: authConfig.headers,
      data,
      ...(timeoutMs ? { __timeoutMs: timeoutMs } : {}),
    },
    token,
  );
  return response.data;
};

/** GET 轮询请求 (带鉴权), 返回响应 data */
const getAuthorizedJson = async (
  providerConfig: ProviderConfig,
  modeConfig: ProviderModeConfig,
  url: string,
  token?: AbortToken,
): Promise<any> => {
  const authMode = resolveAuthMode(
    getProviderProfile(providerConfig),
    modeConfig,
    providerConfig,
  );
  const authConfig = applyAuthConfig(authMode, providerConfig, url, {});
  const response = await httpClientRef.request(
    {
      url: authConfig.url,
      method: "GET",
      headers: authConfig.headers,
    },
    token,
  );
  return response.data;
};

/** provider 适配器运行时共享的 HttpClient 引用 (AIService 构造时注入) */
let httpClientRef: HttpClient;
const setHttpClientRef = (client: HttpClient): void => {
  httpClientRef = client;
};

const normalizeOpenAIBaseUrl = (url: string): string => {
  try {
    const u = new URL(url);

    if (u.hostname.includes("gateway.ai.cloudflare.com")) {
      const openAiIndex = u.pathname.indexOf("/openai");
      if (openAiIndex >= 0) {
        u.pathname = u.pathname.slice(0, openAiIndex + "/openai".length);
      }
      u.search = "";
      return u.toString();
    }

    const stripSuffixes = [
      "/chat/completions",
      "/completions",
      "/responses",
      "/messages",
      "/images/generations",
    ];
    for (const s of stripSuffixes) {
      if (u.pathname.endsWith(s)) {
        u.pathname = u.pathname.slice(0, -s.length);
        break;
      }
    }

    const apiV1Index = u.pathname.indexOf("/api/v1");
    if (apiV1Index >= 0) {
      u.pathname = u.pathname.slice(0, apiV1Index + "/api/v1".length);
      u.search = "";
      return u.toString();
    }

    const v1Index = u.pathname.indexOf("/v1");
    if (v1Index >= 0) {
      u.pathname = u.pathname.slice(0, v1Index + "/v1".length);
      u.search = "";
      return u.toString();
    }

    u.pathname = "/v1";
    u.search = "";
    return u.toString();
  } catch {
    return url;
  }
};

const normalizeGeminiBaseUrl = (url: string): string => {
  try {
    const u = new URL(url);
    u.pathname = u.pathname.replace(/\/+$/, "");
    if (u.pathname === "" || u.pathname === "/") {
      u.pathname = "/v1beta";
    }
    if (!u.pathname.startsWith("/v1beta")) {
      u.pathname = "/v1beta";
    }
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
};

const parseOpenAIChatResponse = (
  data: any,
): { text: string; images: AIImage[] } => {
  const parseContent = (content: any): { text: string; images: AIImage[] } => {
    if (typeof content === "string") {
      return { text: content || "AI 回复为空", images: [] };
    }

    const parts = Array.isArray(content)
      ? content
      : content && typeof content === "object"
        ? [content]
        : [];

    if (parts.length === 0) return { text: "AI 回复为空", images: [] };

    const textSegments: string[] = [];
    const images: AIImage[] = [];
    for (const part of parts) {
      if (
        (part.type === "text" || part.type === "output_text") &&
        typeof part.text === "string"
      ) {
        textSegments.push(part.text);
      }
      if (part.type === "image_url" && part.image_url?.url) {
        const dataUrl = parseDataUrl(part.image_url.url);
        if (dataUrl)
          images.push({ data: dataUrl.data, mimeType: dataUrl.mimeType });
        else images.push({ url: part.image_url.url, mimeType: "image/jpeg" });
      }
    }

    return {
      text: textSegments.join("\n").trim() || "AI 回复为空",
      images,
    };
  };

  const message = data?.choices?.[0]?.message;
  if (!message) return { text: "AI 回复为空", images: [] };
  return parseContent(message.content);
};

const parseOpenAIStyleImageResponse = (data: any): AIImage[] => {
  const images: AIImage[] = [];
  const list = data?.data || [];
  for (const item of list) {
    if (item?.b64_json) {
      images.push({
        data: Buffer.from(item.b64_json, "base64"),
        mimeType: "image/png",
      });
    } else if (item?.url) {
      images.push({ url: item.url, mimeType: "image/png" });
    }
  }
  return images;
};

const isAsyncIterable = (value: any): value is AsyncIterable<any> =>
  !!value && typeof value[Symbol.asyncIterator] === "function";

const readResponseBodyAsText = async (data: any): Promise<string> => {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof Uint8Array) return Buffer.from(data).toString("utf8");
  if (!isAsyncIterable(data)) return "";

  let body = "";
  for await (const chunk of data) {
    if (typeof chunk === "string") {
      body += chunk;
    } else if (Buffer.isBuffer(chunk)) {
      body += chunk.toString("utf8");
    } else if (chunk instanceof Uint8Array) {
      body += Buffer.from(chunk).toString("utf8");
    } else if (chunk !== undefined && chunk !== null) {
      body += String(chunk);
    }
  }

  return body;
};

const collectOpenAISources = (
  data: any,
): Array<{ url: string; title?: string }> => {
  const sources: Array<{ url: string; title?: string }> = [];
  const seen = new Set<string>();

  const appendEntries = (entries: any[] | undefined, isAnnotation = false) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const url = isAnnotation
        ? entry?.url_citation?.url || entry?.url
        : entry?.url;
      const title = isAnnotation
        ? entry?.url_citation?.title || entry?.title
        : entry?.title;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      sources.push({ url, title });
    }
  };

  const choice = data?.choices?.[0];

  appendEntries(data?.citations);
  appendEntries(choice?.citations);
  appendEntries(choice?.message?.citations);
  appendEntries(choice?.delta?.citations);

  appendEntries(
    (data?.annotations || []).filter(
      (entry: any) => entry?.type === "url_citation" || entry?.url_citation,
    ),
    true,
  );
  appendEntries(
    (choice?.message?.annotations || []).filter(
      (entry: any) => entry?.type === "url_citation" || entry?.url_citation,
    ),
    true,
  );
  appendEntries(
    (choice?.delta?.annotations || []).filter(
      (entry: any) => entry?.type === "url_citation" || entry?.url_citation,
    ),
    true,
  );

  return sources;
};

const aggregateOpenAIResponses = (
  payloads: any[],
): {
  text: string;
  images: AIImage[];
  sources: Array<{ url: string; title?: string }>;
} => {
  const deltaTexts: string[] = [];
  const deltaImages: AIImage[] = [];
  let fallbackText = "";
  let fallbackImages: AIImage[] = [];
  const sources: Array<{ url: string; title?: string }> = [];
  const seenSources = new Set<string>();

  const appendSources = (entries: Array<{ url: string; title?: string }>) => {
    for (const entry of entries) {
      if (seenSources.has(entry.url)) continue;
      seenSources.add(entry.url);
      sources.push(entry);
    }
  };

  for (const payload of payloads) {
    const choice = payload?.choices?.[0];

    if (choice?.delta?.content !== undefined) {
      const parsedDelta = parseOpenAIChatResponse({
        choices: [{ message: { content: choice.delta.content } }],
      });
      if (parsedDelta.text && parsedDelta.text !== "AI 回复为空") {
        deltaTexts.push(parsedDelta.text);
      }
      if (parsedDelta.images.length > 0) {
        deltaImages.push(...parsedDelta.images);
      }
    }

    const fallbackContent =
      choice?.message?.content ?? choice?.content ?? payload?.content;
    if (fallbackContent !== undefined) {
      const parsedFallback = parseOpenAIChatResponse({
        choices: [{ message: { content: fallbackContent } }],
      });
      if (parsedFallback.text && parsedFallback.text !== "AI 回复为空") {
        fallbackText = parsedFallback.text;
      }
      if (parsedFallback.images.length > 0) {
        fallbackImages = parsedFallback.images;
      }
    } else if (typeof choice?.text === "string" && choice.text.trim()) {
      fallbackText = choice.text.trim();
      fallbackImages = [];
    } else if (typeof payload?.text === "string" && payload.text.trim()) {
      fallbackText = payload.text.trim();
      fallbackImages = [];
    }

    appendSources(collectOpenAISources(payload));
  }

  const text =
    (deltaTexts.length > 0
      ? deltaTexts.join("").trim()
      : fallbackText.trim()) || "AI 回复为空";
  const images = deltaImages.length > 0 ? deltaImages : fallbackImages;

  return { text, images, sources };
};

const collectResponsesSources = (
  item: any,
): Array<{ url: string; title?: string }> => {
  const sources: Array<{ url: string; title?: string }> = [];
  const seen = new Set<string>();

  const appendSource = (url?: string, title?: string) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    sources.push({ url, title });
  };

  const appendAnnotations = (annotations: any[] | undefined) => {
    if (!Array.isArray(annotations)) return;
    for (const entry of annotations) {
      if (entry?.type !== "url_citation") continue;
      appendSource(entry?.url, entry?.title);
    }
  };

  const appendActionSources = (action: any) => {
    const sourceList = Array.isArray(action?.sources)
      ? action.sources
      : Array.isArray(action)
        ? action
        : [];
    for (const entry of sourceList) {
      if (typeof entry?.url !== "string") continue;
      appendSource(entry.url, entry.title);
    }
  };

  if (item?.type === "message") {
    for (const part of item.content || []) {
      appendAnnotations(part?.annotations);
    }
  }

  if (item?.type === "web_search_call") {
    if (Array.isArray(item?.action)) {
      for (const action of item.action) appendActionSources(action);
    } else {
      appendActionSources(item?.action);
    }
  }

  return sources;
};

const parseResponsesOutputContent = (
  item: any,
): {
  text: string;
  images: AIImage[];
  sources: Array<{ url: string; title?: string }>;
} => {
  const textSegments: string[] = [];
  const images: AIImage[] = [];
  const sources = collectResponsesSources(item);

  if (item?.type !== "message") {
    return { text: "", images, sources };
  }

  for (const part of item.content || []) {
    if (part?.type === "output_text" && typeof part.text === "string") {
      textSegments.push(part.text);
      continue;
    }
    if (part?.type === "image_url" && part.image_url?.url) {
      const dataUrl = parseDataUrl(part.image_url.url);
      if (dataUrl) {
        images.push({ data: dataUrl.data, mimeType: dataUrl.mimeType });
      } else {
        images.push({ url: part.image_url.url, mimeType: "image/jpeg" });
      }
    }
  }

  return {
    text: textSegments.join("\n").trim(),
    images,
    sources,
  };
};

const aggregateResponsesApiPayloads = (
  payloads: any[],
): {
  text: string;
  images: AIImage[];
  sources: Array<{ url: string; title?: string }>;
} => {
  const deltaTexts: string[] = [];
  let fallbackText = "";
  let fallbackImages: AIImage[] = [];
  const sources: Array<{ url: string; title?: string }> = [];
  const seenSources = new Set<string>();

  const appendSources = (entries: Array<{ url: string; title?: string }>) => {
    for (const entry of entries) {
      if (seenSources.has(entry.url)) continue;
      seenSources.add(entry.url);
      sources.push(entry);
    }
  };

  const appendItem = (item: any) => {
    const parsed = parseResponsesOutputContent(item);
    if (parsed.text) fallbackText = parsed.text;
    if (parsed.images.length > 0) fallbackImages = parsed.images;
    appendSources(parsed.sources);
  };

  for (const payload of payloads) {
    if (
      payload?.type === "response.output_text.delta" &&
      typeof payload.delta === "string"
    ) {
      deltaTexts.push(payload.delta);
    }

    if (
      payload?.type === "response.output_text.done" &&
      typeof payload.text === "string" &&
      deltaTexts.length === 0
    ) {
      fallbackText = payload.text.trim();
    }

    if (payload?.type === "response.content_part.done") {
      appendSources(
        collectResponsesSources({
          type: "message",
          content: [payload.part],
        }),
      );
    }

    if (payload?.item) appendItem(payload.item);

    const response =
      payload?.response?.object === "response"
        ? payload.response
        : payload?.object === "response"
          ? payload
          : null;
    if (!response?.output || !Array.isArray(response.output)) continue;

    for (const item of response.output) {
      appendItem(item);
    }
  }

  return {
    text:
      (deltaTexts.length > 0
        ? deltaTexts.join("").trim()
        : fallbackText.trim()) || "AI 回复为空",
    images: fallbackImages,
    sources,
  };
};

const parseOpenAIResponsePayloads = (raw: string): any[] => {
  const payloads: any[] = [];
  let sawDataLine = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    sawDataLine = true;

    const body = trimmed.slice(5).trim();
    if (!body || body === "[DONE]") continue;

    try {
      payloads.push(JSON.parse(body));
    } catch {}
  }

  if (payloads.length > 0 || sawDataLine) return payloads;

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
};

const parseOpenAIResponseData = async (
  data: any,
): Promise<{
  text: string;
  images: AIImage[];
  sources: Array<{ url: string; title?: string }>;
}> => {
  if (
    data &&
    typeof data === "object" &&
    !Buffer.isBuffer(data) &&
    !(data instanceof Uint8Array) &&
    !isAsyncIterable(data)
  ) {
    if (data?.object === "response") {
      return aggregateResponsesApiPayloads([data]);
    }
    return aggregateOpenAIResponses([data]);
  }

  const raw = await readResponseBodyAsText(data);
  const payloads = parseOpenAIResponsePayloads(raw);
  if (payloads.length > 0) {
    const hasResponsesPayload = payloads.some(
      (payload) =>
        payload?.object === "response" ||
        payload?.response?.object === "response" ||
        (typeof payload?.type === "string" &&
          payload.type.startsWith("response.")),
    );
    return hasResponsesPayload
      ? aggregateResponsesApiPayloads(payloads)
      : aggregateOpenAIResponses(payloads);
  }

  return { text: raw.trim() || "AI 回复为空", images: [], sources: [] };
};

const buildDoubaoVideoUrl = (data: any): string | null => {
  return (
    data?.data?.result?.video_url ||
    data?.data?.output?.video_url ||
    data?.data?.video_url ||
    data?.video_url ||
    data?.content?.video_url ||
    data?.data?.content?.video_url ||
    null
  );
};

const buildGeminiVideoApiUrl = (
  baseUrl: string,
  model: string,
  key: string,
  endpoint?: string,
): string => {
  const urlObj = new URL(baseUrl);
  const finalModel = model || "veo-2.0-generate-001";
  const endpointTemplate = endpoint || "v1beta/models/{model}:generateVideos";
  urlObj.pathname = endpointTemplate
    .replace("{model}", finalModel)
    .replace(/^\/+/, "/");
  urlObj.searchParams.set("key", key);
  return urlObj.toString();
};

const buildGeminiOperationUrl = (
  baseOrigin: string,
  name: string,
  key: string,
): string => {
  const urlObj = new URL(baseOrigin);
  const cleanName = name.replace(/^\/+/, "");
  const path = cleanName.startsWith("v1beta/")
    ? cleanName
    : `v1beta/${cleanName}`;
  urlObj.pathname = `/${path}`;
  urlObj.searchParams.set("key", key);
  return urlObj.toString();
};

const extractGeminiOperationError = (data: any): string => {
  const err = data?.error || data?.data?.error;
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err.message === "string") return err.message;
  if (typeof err.status === "string") return err.status;
  if (Array.isArray(err.details) && err.details.length > 0) {
    const detail = err.details[0];
    if (typeof detail?.message === "string") return detail.message;
  }
  return "视频生成失败";
};

const extractGeminiVideoResult = (
  data: any,
): { uri?: string; bytes?: string } | null => {
  const response = data?.response ?? data?.data?.response ?? data;
  const sampleUri =
    response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ||
    response?.generate_video_response?.generated_samples?.[0]?.video?.uri;
  if (sampleUri) return { uri: sampleUri };

  const videoBytes =
    response?.generatedVideos?.[0]?.video?.videoBytes ||
    response?.generated_videos?.[0]?.video?.video_bytes ||
    response?.generatedVideos?.[0]?.video?.video_bytes ||
    response?.generated_videos?.[0]?.video?.videoBytes;
  if (videoBytes) return { bytes: videoBytes };

  return null;
};

const buildGeminiParts = async (
  prompt: string,
  images: AIContentPart[],
  httpClient: HttpClient,
  token?: AbortToken,
): Promise<Array<Record<string, any>>> => {
  const parts: Array<Record<string, any>> = [];
  if (prompt.trim()) parts.push({ text: prompt });

  const resolvedImages = await resolveImageInputs(images, httpClient, token, {
    allowFailures: true,
  });
  for (const image of resolvedImages) {
    parts.push({
      inlineData: {
        data: image.data.toString("base64"),
        mimeType: image.mimeType,
      },
    });
  }

  return parts;
};

class FeatureRegistry {
  private features = new Map<string, FeatureHandler>();

  register(handler: FeatureHandler): void {
    this.features.set(handler.command.toLowerCase(), handler);
  }

  getHandler(command: string): FeatureHandler | undefined {
    return this.features.get(command.toLowerCase());
  }
}

// ============ 回复式操作 ============
// 生成结果消息 id -> 操作上下文,供 .ai v / .ai m / .ai r 回复使用
interface MediaOperation {
  kind: "image" | "video";
  providerTag: string;
  model: string;
  prompt: string;
  inputImages?: AIImage[];
  createdAt: number;
}

class OperationStore {
  private static MAX = 50;
  private static TTL_MS = 6 * 60 * 60 * 1000; // 6 小时
  private store = new Map<string, MediaOperation>();

  set(messageId: number, op: MediaOperation): void {
    if (this.store.size >= OperationStore.MAX) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(String(messageId), op);
  }

  get(messageId: number): MediaOperation | null {
    const key = String(messageId);
    const op = this.store.get(key);
    if (!op) return null;
    if (Date.now() - op.createdAt > OperationStore.TTL_MS) {
      this.store.delete(key);
      return null;
    }
    return op;
  }
}

// ============ 生图参数旗标解析 ============
// .ai image [--n 4] [--ar 16:9] [--s 2k | --size 2048x2048] [--q hd] prompt...
// 简写: .ai image 4 prompt... (数字开头 = 张数)
interface ParsedImageArgs {
  count: number;
  aspectRatio?: string;
  size?: string;
  quality?: string;
  prompt: string;
}

const parseImageFlags = (args: string[]): ParsedImageArgs => {
  const out: ParsedImageArgs = { count: 1, prompt: "" };
  const rest: string[] = [];

  // 数字开头简写: 第一个参数是纯数字且无旗标前缀
  if (args.length > 0 && /^\d+$/.test(args[0])) {
    out.count = Math.min(parseInt(args[0]), 10);
    args = args.slice(1);
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = args[i + 1];
    if (a === "--n" || a === "-n") {
      const v = parseInt(next || "");
      if (!isNaN(v) && v >= 1) out.count = Math.min(v, 10);
      i++;
    } else if (a === "--ar" || a === "-ar") {
      if (next && /^\d{1,2}:\d{1,2}$/.test(next)) out.aspectRatio = next;
      i++;
    } else if (a === "--s" || a === "-s" || a === "--size") {
      if (next) out.size = next;
      i++;
    } else if (a === "--q" || a === "-q" || a === "--quality") {
      if (next) out.quality = next;
      i++;
    } else {
      rest.push(a);
    }
  }

  out.prompt = rest.join(" ").trim();
  return out;
};

/** 组合输入提示词与回复消息文本 (回复带图时以输入为准, 否则合并) */
const mergeReplyPrompt = (
  promptInput: string,
  replyText: string,
  replyImageCount: number,
): string => {
  if (promptInput && replyText && replyImageCount === 0)
    return `${replyText}\n\n${promptInput}`;
  return promptInput || replyText;
};

class MiddlewarePipeline {
  private middlewares: Middleware[] = [];

  use(middleware: Middleware): void {
    this.middlewares.push(middleware);
  }

  async execute<T>(
    input: T,
    finalHandler: (input: T, token?: AbortToken) => Promise<any>,
    token?: AbortToken,
  ): Promise<any> {
    const exec = async (
      idx: number,
      curInput: T,
      curToken?: AbortToken,
    ): Promise<any> => {
      if (idx >= this.middlewares.length)
        return await finalHandler(curInput, curToken);
      const mw = this.middlewares[idx];
      return await mw.process(
        curInput,
        (nextInput, nextToken) => exec(idx + 1, nextInput, nextToken),
        curToken,
      );
    };
    return await exec(0, input, token);
  }
}

class TimeoutMiddleware implements Middleware {
  private configManagerPromise: Promise<ConfigManager>;

  constructor(configManagerPromise: Promise<ConfigManager>) {
    this.configManagerPromise = configManagerPromise;
  }

  async process<T>(
    input: T,
    next: (input: T, token?: AbortToken) => Promise<any>,
    token?: AbortToken,
  ): Promise<any> {
    const config = (await this.configManagerPromise).getConfig();
    // 请求级覆盖: 生图/生视频等长任务用 __timeoutMs,不受全局 timeout 限制
    const overrideMs = (input as any)?.__timeoutMs;
    const timeoutMs =
      typeof overrideMs === "number" && overrideMs > 0
        ? overrideMs
        : config.timeout * 1000;

    const timeoutController = new AbortController();
    const timeoutId = setTimeout(
      () => timeoutController.abort(`请求超时: ${timeoutMs}ms`),
      timeoutMs,
    );

    try {
      const combined = this.combine(timeoutController, token);
      combined.signal.addEventListener("abort", () => clearTimeout(timeoutId), {
        once: true,
      });
      return await next(input, combined);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private combine(
    timeoutController: AbortController,
    externalToken?: AbortToken,
  ): AbortToken {
    const controller = new AbortController();

    if (timeoutController.signal.aborted)
      controller.abort(timeoutController.signal.reason);
    else
      timeoutController.signal.addEventListener(
        "abort",
        () => controller.abort(timeoutController.signal.reason),
        {
          once: true,
        },
      );

    if (externalToken) {
      if (externalToken.aborted) controller.abort(externalToken.reason);
      else
        externalToken.signal.addEventListener(
          "abort",
          () => controller.abort(externalToken.reason),
          {
            once: true,
          },
        );
    }

    return {
      get aborted() {
        return controller.signal.aborted;
      },
      get reason() {
        return controller.signal.reason?.toString();
      },
      get signal() {
        return controller.signal;
      },
      abort(reason?: string) {
        controller.abort(reason);
      },
      throwIfAborted() {
        if (controller.signal.aborted) {
          throw new UserError(
            controller.signal.reason?.toString() || "操作已取消",
          );
        }
      },
    };
  }
}

class HttpClient {
  private axiosInstance: AxiosInstance;
  private middlewarePipeline: MiddlewarePipeline;
  private httpAgent: http.Agent;
  private httpsAgent: https.Agent;

  constructor(configManagerPromise: Promise<ConfigManager>) {
    this.httpAgent = new http.Agent({ keepAlive: true });
    this.httpsAgent = new https.Agent({ keepAlive: true });
    const keepAliveAgent = {
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
    };
    this.axiosInstance = axios.create(keepAliveAgent);

    this.middlewarePipeline = new MiddlewarePipeline();
    this.middlewarePipeline.use(new TimeoutMiddleware(configManagerPromise));
  }

  destroy(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  async request<T = any>(
    requestConfig: AxiosRequestConfig,
    token?: AbortToken,
  ): Promise<AxiosResponse<T>> {
    return await this.middlewarePipeline.execute(
      requestConfig,
      async (config: AxiosRequestConfig, pipelineToken?: AbortToken) => {
        // __timeoutMs 只用于超时中间件,不发给服务端
        const { __timeoutMs, ...rest } = config as any;
        const finalConfig: AxiosRequestConfig = {
          ...rest,
          signal: pipelineToken?.signal ?? config.signal,
        };
        return await this.axiosInstance(finalConfig);
      },
      token,
    );
  }
}

// ============ MCP (Streamable HTTP) 客户端 ============
interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: any;
}

interface McpParsedResult {
  text: string;
  images: AIImage[];
  videos: AIVideo[];
}

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_HANDSHAKE_TIMEOUT_MS = 30_000;
const MCP_TOOLS_CACHE_TTL_MS = 60_000;
const MCP_VIDEO_URL_RE = /(https?:\/\/[^\s"'<>]+\.(?:mp4|webm))(?:\?[^\s"'<>]*)?/i;

/** 解析 tools/call 返回的 content 数组 → 文本/图片/视频 */
const parseMcpContentArray = (content: any): McpParsedResult => {
  const out: McpParsedResult = { text: "", images: [], videos: [] };
  const textParts: string[] = [];
  // URL 提取的图片单独记录: magpie/muse 等网关的响应文本里带下载链接,
  // 内容里又内嵌同一张原图, 两处都收会造成"两张相同的图"
  const urlImages: AIImage[] = [];

  const collectUrl = (url: string, mime?: string) => {
    const m = mime || "";
    if (m.startsWith("video/") || MCP_VIDEO_URL_RE.test(url)) {
      out.videos.push({ url, mimeType: m || "video/mp4" });
    } else {
      const dataUrl = parseDataUrl(url);
      if (dataUrl) {
        out.images.push({ data: dataUrl.data, mimeType: dataUrl.mimeType });
      } else {
        urlImages.push({ url, mimeType: m || "image/png" });
      }
    }
  };

  const visit = (node: any, depth = 0) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node === "string") {
      // 文本里可能内嵌 data URI 或媒体 URL
      const dataUriRe = /data:(image\/[a-zA-Z0-9.+-]+|video\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g;
      let dm: RegExpExecArray | null;
      let consumed = "";
      while ((dm = dataUriRe.exec(node))) {
        consumed += dm[0];
        if (dm[1].startsWith("video/")) {
          out.videos.push({
            data: Buffer.from(dm[2], "base64"),
            mimeType: dm[1],
          });
        } else {
          out.images.push({ data: Buffer.from(dm[2], "base64"), mimeType: dm[1] });
        }
      }
      const rest = node.replace(dataUriRe, " ");
      const vm = rest.match(MCP_VIDEO_URL_RE);
      if (vm) out.videos.push({ url: vm[1], mimeType: "video/mp4" });
      const im = rest.match(/https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>]*)?/i);
      // 文本内嵌图片 URL 归入 urlImages: 与内嵌原图并存时属同一张, 去重时丢弃
      if (im) urlImages.push({ url: im[0], mimeType: "image/png" });
      textParts.push(consumed ? node.replace(dataUriRe, "[媒体数据]") : node);
      return;
    }
    if (typeof node !== "object") return;
    const type = typeof node.type === "string" ? node.type : "";
    if (type === "text" && typeof node.text === "string") {
      visit(node.text, depth + 1);
      return;
    }
    if (type === "image" || (node.data && node.mimeType && !type)) {
      const data = typeof node.data === "string" ? node.data : "";
      const mime = typeof node.mimeType === "string" ? node.mimeType : "image/png";
      if (data) {
        if (mime.startsWith("video/")) {
          out.videos.push({ data: Buffer.from(data, "base64"), mimeType: mime });
        } else {
          out.images.push({ data: Buffer.from(data, "base64"), mimeType: mime });
        }
      }
      return;
    }
    if (type === "resource_link" && typeof node.url === "string") {
      collectUrl(node.url, node.mimeType);
      return;
    }
    if (type === "resource" && node.resource) {
      const r = node.resource;
      if (typeof r.uri === "string" && /^https?:/.test(r.uri)) {
        collectUrl(r.uri, r.mimeType);
      } else if (typeof r.blob === "string") {
        const mime = typeof r.mimeType === "string" ? r.mimeType : "image/png";
        if (mime.startsWith("video/")) {
          out.videos.push({ data: Buffer.from(r.blob, "base64"), mimeType: mime });
        } else {
          out.images.push({ data: Buffer.from(r.blob, "base64"), mimeType: mime });
        }
      }
      return;
    }
    // 兜底: 通用对象带 url/blob 字段
    if (typeof node.url === "string" && isHttpUrl(node.url)) {
      collectUrl(node.url, node.mimeType);
      return;
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };

  visit(content);
  out.text = textParts.join("\n").trim();
  // 去重策略: 响应既有内嵌图又带下载 URL 时视为同一张, 内嵌图优先;
  // 只有纯 URL 图片 (无内嵌) 时才保留 URL 图
  if (out.images.length === 0 && urlImages.length > 0) {
    out.images.push(...urlImages);
  }
  return out;
};

class McpClient {
  private httpClient: HttpClient;
  /** url -> Mcp-Session-Id */
  private sessions = new Map<string, string>();
  /** url -> { tools, at } 工具列表缓存 */
  private toolsCache = new Map<string, { tools: McpToolDef[]; at: number }>();
  /** tag -> 会话化服务器引用，避免并发 initialize */
  private sessionPromises = new Map<string, Promise<void>>();

  constructor(httpClient: HttpClient) {
    this.httpClient = httpClient;
  }

  private requestHeaders(server: McpServerConfig, withSession: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${server.key}`,
    };
    const session = this.sessions.get(server.url);
    if (withSession && session) headers["Mcp-Session-Id"] = session;
    return headers;
  }

  private extractSessionId(headers: unknown): string | undefined {
    if (!headers || typeof headers !== "object") return undefined;
    const h = headers as Record<string, unknown>;
    const raw = h["mcp-session-id"] ?? h["Mcp-Session-Id"];
    return typeof raw === "string" ? raw : undefined;
  }

  /** 解析响应体: 标准 JSON 或 SSE (data: 行) */
  private parseRpcResponse(data: any, requestId: number | string): any {
    if (data && typeof data === "object" && !Buffer.isBuffer(data) && !isAsyncIterable(data)) {
      return data;
    }
    // SSE 或文本: 找匹配 id 的响应
    return (async () => {
      const raw = await readResponseBodyAsText(data);
      const lines = raw.split(/\r?\n/);
      const payloads: any[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const body = trimmed.slice(5).trim();
        if (!body || body === "[DONE]") continue;
        try {
          payloads.push(JSON.parse(body));
        } catch {}
      }
      const hit = payloads.find(
        (p) => p?.id === requestId && (p?.result !== undefined || p?.error !== undefined),
      );
      if (hit) return hit;
      // 没有 id 匹配: 返回第一个带 result 的 (通知流里响应可能只来一次)
      return payloads.find((p) => p?.result !== undefined || p?.error !== undefined) || null;
    })();
  }

  private async rawRpc(
    server: McpServerConfig,
    body: Record<string, any>,
    requestId: number,
    timeoutMs: number,
    token?: AbortToken,
  ): Promise<{ status: number; response: any }> {
    const response = await this.httpClient.request(
      {
        url: server.url,
        method: "POST",
        headers: this.requestHeaders(server, true),
        data: body,
        responseType: "arraybuffer",
        __timeoutMs: timeoutMs,
      },
      token,
    );
    let parsed: any = response.data;
    const contentType = getHeaderContentType(response.headers) || "";
    if (contentType.includes("text/event-stream") || isAsyncIterable(response.data)) {
      parsed = await this.parseRpcResponse(response.data, requestId);
    } else {
      // arraybuffer → JSON 文本
      try {
        const text = Buffer.from(response.data as any).toString("utf8");
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    const sessionId = this.extractSessionId(response.headers);
    if (sessionId) this.sessions.set(server.url, sessionId);
    return { status: response.status, response: parsed };
  }

  private async ensureSession(server: McpServerConfig, token?: AbortToken): Promise<void> {
    if (this.sessions.has(server.url)) return;
    const existing = this.sessionPromises.get(server.url);
    if (existing) return existing;

    const promise = (async () => {
      let requestId = 1;
      const { response } = await this.rawRpc(
        server,
        {
          jsonrpc: "2.0",
          id: requestId,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "telebox-ai", version: "2.1" },
          },
        },
        requestId,
        MCP_HANDSHAKE_TIMEOUT_MS,
        token,
      );
      if (response?.error) {
        throw new Error(`MCP initialize 失败: ${response.error.message || "未知错误"}`);
      }
      // initialized 通知 (无需响应)
      try {
        await this.httpClient.request(
          {
            url: server.url,
            method: "POST",
            headers: this.requestHeaders(server, true),
            data: { jsonrpc: "2.0", method: "notifications/initialized" },
            __timeoutMs: MCP_HANDSHAKE_TIMEOUT_MS,
          },
          token,
        );
      } catch {}
    })();

    this.sessionPromises.set(server.url, promise);
    try {
      await promise;
    } finally {
      this.sessionPromises.delete(server.url);
    }
  }

  private async rpc(
    server: McpServerConfig,
    method: string,
    params: any,
    timeoutMs: number,
    token?: AbortToken,
  ): Promise<any> {
    await this.ensureSession(server, token);
    let requestId = Date.now() % 1_000_000 + 1;
    let { status, response } = await this.rawRpc(
      server,
      { jsonrpc: "2.0", id: requestId, method, params },
      requestId,
      timeoutMs,
      token,
    );
    // 会话失效 (4xx, 非 401/403): 重建会话重试一次
    if ((status >= 400 && status < 500 && status !== 401 && status !== 403) || response?.error?.code === -32001) {
      this.sessions.delete(server.url);
      await this.ensureSession(server, token);
      requestId = Date.now() % 1_000_000 + 2;
      const retry = await this.rawRpc(
        server,
        { jsonrpc: "2.0", id: requestId, method, params },
        requestId,
        timeoutMs,
        token,
      );
      status = retry.status;
      response = retry.response;
    }
    if (response?.error) {
      throw new UserError(`MCP ${method} 失败: ${response.error.message || "未知错误"}`);
    }
    if (!response) {
      throw new Error(`MCP ${method} 无有效响应`);
    }
    return response.result;
  }

  async listTools(server: McpServerConfig, token?: AbortToken, force = false): Promise<McpToolDef[]> {
    const cached = this.toolsCache.get(server.url);
    if (!force && cached && Date.now() - cached.at < MCP_TOOLS_CACHE_TTL_MS) {
      return cached.tools;
    }
    const result = await this.rpc(server, "tools/list", {}, MCP_HANDSHAKE_TIMEOUT_MS, token);
    const tools: McpToolDef[] = Array.isArray(result?.tools)
      ? result.tools.filter(
          (t: any) => t && typeof t.name === "string",
        )
      : [];
    this.toolsCache.set(server.url, { tools, at: Date.now() });
    return tools;
  }

  async callTool(
    server: McpServerConfig,
    toolName: string,
    args: Record<string, any>,
    token?: AbortToken,
  ): Promise<McpParsedResult> {
    const result = await this.rpc(
      server,
      "tools/call",
      { name: toolName, arguments: args },
      MEDIA_SYNC_TIMEOUT_MS,
      token,
    );
    if (result?.isError) {
      const errText = Array.isArray(result?.content)
        ? result.content
            .filter((c: any) => c?.type === "text")
            .map((c: any) => c.text)
            .join("\n")
        : "";
      throw new UserError(`MCP 工具 ${toolName} 执行失败: ${errText || "未知错误"}`);
    }
    return parseMcpContentArray(result?.content);
  }

  destroy(): void {
    this.sessions.clear();
    this.toolsCache.clear();
    this.sessionPromises.clear();
  }
}

// ============ MCP 工具参数映射与高层生成 ============
const MCP_PROMPT_KEYS = ["prompt", "text", "query", "message", "input", "description", "content"];
const MCP_IMAGE_KEYS = ["image", "image_url", "imageUrl", "reference_image", "images", "imageUri", "input_image"];
const MCP_COUNT_KEYS = ["count", "n", "num_images", "numberOfImages"];
const MCP_ASPECT_KEYS = ["aspect_ratio", "aspectRatio", "ratio"];
const MCP_SIZE_KEYS = ["size", "resolution"];
const MCP_DURATION_KEYS = ["duration", "duration_seconds", "video_duration", "seconds"];
const MCP_QUALITY_KEYS = ["quality", "style"];

/** 按候选键名从 schema properties 中找参数 (返回实际键名) */
const findSchemaKey = (
  schema: any,
  candidates: string[],
): string | null => {
  const props = schema?.properties;
  if (!props || typeof props !== "object") return null;
  const keys = Object.keys(props);
  for (const candidate of candidates) {
    const hit = keys.find((k) => k.toLowerCase() === candidate.toLowerCase());
    if (hit) return hit;
  }
  // 模糊: 属性名包含候选词
  for (const candidate of candidates) {
    const hit = keys.find((k) => k.toLowerCase().includes(candidate.toLowerCase()));
    if (hit) return hit;
  }
  return null;
};

const firstStringKey = (schema: any, requiredOnly: boolean): string | null => {
  const props = schema?.properties;
  if (!props || typeof props !== "object") return null;
  const keys = Object.keys(props);
  const required: string[] = Array.isArray(schema?.required) ? schema.required : [];
  if (requiredOnly) {
    for (const key of required) {
      const t = props[key]?.type;
      if (t === "string" || t === undefined) return key;
    }
    return null;
  }
  for (const key of keys) {
    const t = props[key]?.type;
    if (t === "string" || t === undefined) return key;
  }
  return null;
};

/** 生图/生视频工具名称关键词 (单台服务器可同时暴露多种工具) */
const MCP_IMAGE_TOOL_RE = /image|img|draw|picture|paint|flux|seedream|cogview/i;
const MCP_VIDEO_TOOL_RE = /video|clip|animate|movie|seedance|cogvideo|veo/i;
/** 异步任务结果查询工具 (如 generation_result / task_result / get_result) */
const MCP_RESULT_TOOL_RE = /^(generation_result|.*result.*|.*task.*status.*|.*poll.*)$/i;

/** MCP 工具暴露给 chat 模型时的 OpenAI function name */
const mcpOpenAiToolName = (tag: string, toolName: string): string =>
  `mcp_${tag.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 12)}_${toolName
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 48)}`.slice(0, 64);

/** 索引单台服务器的工具: 生图/生视频/异步结果查询 */
const indexMcpServerTools = (server: McpServerConfig, tools: McpToolDef[]): McpServerTools => {
  const imageTools: McpToolDef[] = [];
  const videoTools: McpToolDef[] = [];
  let resultTool: McpToolDef | null = null;

  for (const tool of tools) {
    if (MCP_RESULT_TOOL_RE.test(tool.name)) {
      resultTool = resultTool || tool;
      continue;
    }
    if (MCP_IMAGE_TOOL_RE.test(tool.name)) imageTools.push(tool);
    if (MCP_VIDEO_TOOL_RE.test(tool.name)) videoTools.push(tool);
  }

  return { server, imageTools, videoTools, resultTool };
};

/**
 * 异步任务自动完成: generate_* 工具返回的文本/JSON 里若只有任务 id 而没有媒体,
 * 且服务器暴露了 result 查询工具, 就自动轮询直到拿到媒体或超时。
 * 返回补充了媒体的结果。
 */
const completeMcpAsyncResult = async (
  client: McpClient,
  tools: McpServerTools,
  submitResult: McpParsedResult,
  callArgs: Record<string, any>,
  token?: AbortToken,
): Promise<McpParsedResult> => {
  const hasMedia = submitResult.images.length > 0 || submitResult.videos.length > 0;
  if (hasMedia || !tools.resultTool) return submitResult;

  // 从提交结果文本里提取任务 id 候选
  // 兼容: JSON "task_id":"x" / id: x / magpie 风格 id "x" / 裸 hex 串
  const idMatch =
    submitResult.text.match(/(?:task|job|generation)[_\s-]?id"?\s*[:=]\s*"?([A-Za-z0-9_-]{6,})"?/i) ||
    submitResult.text.match(/\bid\s*[:=]\s*"?([A-Za-z0-9_-]{6,})"?/i) ||
    submitResult.text.match(/\bid\s+"([A-Za-z0-9_-]{6,})"/i) ||
    submitResult.text.match(/\b([a-f0-9]{16,})\b/i);
  if (!idMatch) return submitResult;
  const taskId = idMatch[1];

  const sleep = (ms: number, t?: AbortToken) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      t?.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new UserError(t?.reason || "操作已取消"));
        },
        { once: true },
      );
    });

  // 提交结果文本保留为 fallback
  const merged: McpParsedResult = {
    text: submitResult.text,
    images: [...submitResult.images],
    videos: [...submitResult.videos],
  };

  const maxAttempts = 100; // 100 * 3s = 5 分钟
  for (let i = 0; i < maxAttempts; i++) {
    token?.throwIfAborted();
    await sleep(i === 0 ? 1500 : 3000, token);
    try {
      const probe = await client.callTool(
        tools.server,
        tools.resultTool.name,
        { ...callArgs, task_id: taskId, id: taskId, generation_id: taskId },
        token,
      );
      if (probe.images.length > 0 || probe.videos.length > 0) {
        merged.images.push(...probe.images);
        merged.videos.push(...probe.videos);
        // 任务完成后结果文本比提交时的"任务已提交"更有用
        if (probe.text) merged.text = probe.text;
        return merged;
      }
      // 失败信号: 明确的失败文案则提前终止
      if (/失败|failed|error|invalid/i.test(probe.text) && !/排队|处理中|pending|queued|等待/i.test(probe.text)) {
        merged.text = probe.text;
        return merged;
      }
    } catch (e: any) {
      // 单次查询失败不终止轮询 (网关瞬时错误), 最后一次则透出
      if (i === maxAttempts - 1) merged.text = `${merged.text}\n[结果轮询失败: ${String(e?.message || e).slice(0, 200)}]`;
    }
  }
  return merged;
};

/** 调用指定工具生成媒体 (自动适配异步任务模式) */
const callMcpGenerateTool = async (
  client: McpClient,
  tools: McpServerTools,
  tool: McpToolDef,
  prompt: string,
  opts: {
    inputImage?: AIImage;
    count?: number;
    aspectRatio?: string;
    size?: string;
    quality?: string;
    duration?: number;
    modelArgs?: Record<string, any>;
  },
  token?: AbortToken,
): Promise<McpParsedResult> => {
  const args = buildMcpToolArgs(tool, prompt, opts);
  const result = await client.callTool(tools.server, tool.name, args, token);
  // 异步任务模式: 提交返回无媒体但有任务 id → 自动轮询 generation_result
  return await completeMcpAsyncResult(client, tools, result, args, token);
};

/** 构造 tools/call 参数: prompt 必填 + 可选图片/旗标, 模型已给参数优先 */
const buildMcpToolArgs = (
  tool: McpToolDef,
  prompt: string,
  opts: {
    inputImage?: AIImage;
    count?: number;
    aspectRatio?: string;
    size?: string;
    quality?: string;
    duration?: number;
    modelArgs?: Record<string, any>;
  },
): Record<string, any> => {
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const args: Record<string, any> = {};

  // 模型透传参数优先 (只保留 schema 声明过的属性)
  if (opts.modelArgs && typeof opts.modelArgs === "object") {
    for (const [key, value] of Object.entries(opts.modelArgs)) {
      if (key in props && value !== undefined && value !== null) {
        args[key] = value;
      }
    }
  }

  // prompt: 模型没给就按候选键填
  const promptKey = findSchemaKey(schema, MCP_PROMPT_KEYS) || firstStringKey(schema, true);
  if (promptKey && args[promptKey] === undefined) args[promptKey] = prompt;
  else if (!promptKey && !Object.keys(args).length) args.prompt = prompt;

  // 输入图片 (图生图/图生视频)
  const imageKey = findSchemaKey(schema, MCP_IMAGE_KEYS);
  if (imageKey && opts.inputImage?.data) {
    const dataUri = `data:${opts.inputImage.mimeType};base64,${opts.inputImage.data.toString("base64")}`;
    const prop = props[imageKey] || {};
    if (prop.type === "array") args[imageKey] = [dataUri];
    else args[imageKey] = dataUri;
  }

  // 旗标参数
  const countKey = findSchemaKey(schema, MCP_COUNT_KEYS);
  if (countKey && args[countKey] === undefined && opts.count && opts.count > 1)
    args[countKey] = opts.count;
  const aspectKey = findSchemaKey(schema, MCP_ASPECT_KEYS);
  if (aspectKey && args[aspectKey] === undefined && opts.aspectRatio)
    args[aspectKey] = opts.aspectRatio;
  const sizeKey = findSchemaKey(schema, MCP_SIZE_KEYS);
  if (sizeKey && args[sizeKey] === undefined && opts.size) args[sizeKey] = opts.size;
  const qualityKey = findSchemaKey(schema, MCP_QUALITY_KEYS);
  if (qualityKey && args[qualityKey] === undefined && opts.quality)
    args[qualityKey] = opts.quality;
  const durationKey = findSchemaKey(schema, MCP_DURATION_KEYS);
  if (durationKey && args[durationKey] === undefined && opts.duration)
    args[durationKey] = opts.duration;

  return args;
};

class AIService implements ConfigChangeListener {
  private configManager?: ConfigManager;
  private configManagerPromise: Promise<ConfigManager>;
  private activeTokens: Set<AbortToken> = new Set();
  private httpClient: HttpClient;
  private mcpClient: McpClient;
  private strategyHandlers: Record<ProviderStrategy, StrategyHandler>;

  constructor(
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
    mcpClient?: McpClient,
  ) {
    this.configManagerPromise = configManagerPromise;
    this.httpClient = httpClient;
    setHttpClientRef(httpClient);
    this.mcpClient = mcpClient || new McpClient(httpClient);
    this.strategyHandlers = this.createStrategyHandlers();

    this.initConfigListener();
  }

  private async initConfigListener(): Promise<void> {
    this.configManager = await this.configManagerPromise;
    this.configManager.registerListener(this);
  }

  private async getConfigManager(): Promise<ConfigManager> {
    if (this.configManager) return this.configManager;
    this.configManager = await this.configManagerPromise;
    return this.configManager;
  }

  async onConfigChanged(_config: DB): Promise<void> {}

  private async getCurrentProviderConfig(
    type: "chat" | "search" | "image" | "video",
  ): Promise<{ providerConfig: ProviderConfig; model: string; config: DB }> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    const tag =
      type === "chat"
        ? config.currentChatTag
        : type === "search"
          ? config.currentSearchTag
          : type === "image"
            ? config.currentImageTag
            : config.currentVideoTag;

    const model =
      type === "chat"
        ? config.currentChatModel
        : type === "search"
          ? config.currentSearchModel
          : type === "image"
            ? config.currentImageModel
            : config.currentVideoModel;

    if (!tag || !model || !config.configs[tag]) {
      throw new UserError("请先配置 API 并设置模型");
    }

    return { providerConfig: config.configs[tag], model, config };
  }

  private resolveMode(
    providerConfig: ProviderConfig,
    mode: ProviderMode,
    model: string,
  ): { profile: ProviderProfile; modeConfig: ProviderModeConfig } {
    const profile = getProviderProfile(providerConfig);
    const modeConfig = resolveModeConfig(profile, mode, model);
    if (!modeConfig) {
      throw new UserError(`当前 ${profile.id} 提供商不支持 ${mode} 模式`);
    }
    return { profile, modeConfig };
  }

  private applyImageDefaults(
    request: Record<string, any>,
    providerConfig: ProviderConfig,
    model: string,
    modeConfig: ProviderModeConfig,
  ): void {
    if (modeConfig.imageDefaults?.size)
      request.size = modeConfig.imageDefaults.size;
    if (modeConfig.imageDefaults?.quality)
      request.quality = modeConfig.imageDefaults.quality;
    if (modeConfig.imageDefaults?.responseFormat) {
      request.responseFormat = modeConfig.imageDefaults.responseFormat;
      request.response_format = modeConfig.imageDefaults.responseFormat;
    }
    if (modeConfig.imageDefaults?.extraParams)
      Object.assign(request, modeConfig.imageDefaults.extraParams);

    if (isOpenAIProviderType(resolveProviderType(providerConfig))) {
      if (!model.startsWith("gpt-") && !model.includes("chatgpt-image")) {
        request.responseFormat = "b64_json";
        request.response_format = "b64_json";
      }
      if (!request.size) request.size = "auto";
      if (model.startsWith("dall-e-3")) {
        request.quality = "hd";
      } else if (model.startsWith("gpt-image")) {
        request.quality = "high";
      }
    }
  }

  private applyVideoDefaults(
    request: Record<string, any>,
    modeConfig: ProviderModeConfig,
  ): void {
    if (modeConfig.videoDefaults?.responseFormat) {
      request.responseFormat = modeConfig.videoDefaults.responseFormat;
      request.response_format = modeConfig.videoDefaults.responseFormat;
    }
    if (modeConfig.videoDefaults?.extraParams)
      Object.assign(request, modeConfig.videoDefaults.extraParams);
  }

  /** MCP 路由: enabled 时返回全部已添加服务器的工具索引 (不再区分 image/video 选择) */
  private async resolveMcpServers(
    token?: AbortToken,
  ): Promise<{ config: DB; indexed: McpServerTools[] } | null> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();
    const mcp = config.mcp;
    if (!mcp?.enabled) return null;
    const tags = Object.keys(mcp.servers);
    if (tags.length === 0) return null;

    const indexed: McpServerTools[] = [];
    for (const tag of tags) {
      const server = mcp.servers[tag];
      try {
        const tools = await this.mcpClient.listTools(server, token);
        indexed.push(indexMcpServerTools(server, tools));
      } catch {
        // 单台握手失败不阻塞其他服务器
      }
    }
    if (indexed.length === 0) return null;
    return { config, indexed };
  }

  private createStrategyHandlers(): Record<ProviderStrategy, StrategyHandler> {
    return {
      "openai-rest": {
        chat: async (ctx) =>
          this.callOpenAIChatOrSearch(
            ctx.providerConfig,
            ctx.model,
            ctx.question,
            ctx.images,
            ctx.modeConfig,
            ctx.config.prompt || "",
            ctx.token,
          ),
        search: async (ctx) =>
          this.callOpenAIChatOrSearch(
            ctx.providerConfig,
            ctx.model,
            ctx.question,
            ctx.images,
            ctx.modeConfig,
            ctx.config.prompt || "",
            ctx.token,
            true,
          ),
        image: async (ctx) =>
          this.generateImageWithOpenAIRest(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.image,
            ctx.modeConfig,
            ctx.token,
          ),
        video: async (ctx) =>
          this.generateVideoWithOpenAIRest(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "gemini-rest": {
        chat: async (ctx) =>
          this.callGeminiChatOrSearch(
            ctx.providerConfig,
            ctx.model,
            ctx.question,
            ctx.images,
            ctx.modeConfig,
            ctx.config.prompt || "",
            ctx.token,
          ),
        search: async (ctx) =>
          this.callGeminiChatOrSearch(
            ctx.providerConfig,
            ctx.model,
            ctx.question,
            ctx.images,
            ctx.modeConfig,
            ctx.config.prompt || "",
            ctx.token,
            true,
          ),
        image: async (ctx) =>
          this.generateGeminiImageRest(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.modeConfig,
            ctx.image,
            ctx.token,
          ),
      },
      "doubao-rest": {
        image: async (ctx) =>
          this.generateImageWithDoubao(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.image,
            ctx.modeConfig,
            ctx.token,
          ),
        video: async (ctx) =>
          this.generateVideoWithDoubao(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.imageMode,
            ctx.config.videoAudio,
            ctx.config.videoDuration,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "muse-rest": {
        image: async (ctx) =>
          this.generateImageWithMuse(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.image,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "muse-video-rest": {
        video: async (ctx) =>
          this.generateVideoWithMuse(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.config.videoDuration,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "fal-rest": {
        image: async (ctx) =>
          this.generateWithFal(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.image,
            ctx.modeConfig,
            ctx.token,
          ).then((result) => result.images),
        video: async (ctx) =>
          this.generateWithFal(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            undefined,
            ctx.modeConfig,
            ctx.token,
            ctx.images,
          ).then((result) => result.videos),
      },
      "zhipu-image-rest": {
        image: async (ctx) =>
          this.generateImageWithZhipu(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "zhipu-video-rest": {
        video: async (ctx) =>
          this.generateVideoWithZhipu(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.config.videoDuration,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "replicate-rest": {
        image: async (ctx) =>
          this.generateWithReplicate(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.image,
            ctx.modeConfig,
            ctx.token,
          ).then((result) => result.images),
        video: async (ctx) =>
          this.generateWithReplicate(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            undefined,
            ctx.modeConfig,
            ctx.token,
            ctx.images,
          ).then((result) => result.videos),
      },
      "kling-rest": {
        image: async (ctx) =>
          this.generateImageWithKling(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.modeConfig,
            ctx.token,
          ),
        video: async (ctx) =>
          this.generateVideoWithKling(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.config.videoDuration,
            ctx.modeConfig,
            ctx.token,
          ),
      },
      "gemini-image-rest": {
        image: async (ctx) =>
          this.generateGeminiImageRest(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.modeConfig,
            ctx.image,
            ctx.token,
          ),
      },
      "gemini-video-rest": {
        video: async (ctx) =>
          this.generateGeminiVideo(
            ctx.providerConfig,
            ctx.model,
            ctx.prompt,
            ctx.images,
            ctx.config.videoAudio,
            ctx.config.videoDuration,
            ctx.modeConfig,
            ctx.token,
          ),
      },
    };
  }

  private async callOpenAIChatOrSearch(
    providerConfig: ProviderConfig,
    model: string,
    question: string,
    images: AIContentPart[],
    modeConfig: ProviderModeConfig,
    systemPrompt: string,
    token?: AbortToken,
    isSearch = false,
  ): Promise<{
    text: string;
    sources: Array<{ url: string; title?: string }>;
    images: AIImage[];
  }> {
    const url = providerConfig.responses
      ? resolveResponsesEndpointUrl(providerConfig, modeConfig)
      : resolveEndpointUrl(
          resolveBaseUrl(providerConfig, modeConfig),
          modeConfig.endpoint || "chat/completions",
        );
    const authMode = resolveAuthMode(
      getProviderProfile(providerConfig),
      modeConfig,
      providerConfig,
    );

    const imageUrlPolicy = modeConfig.imageUrlPolicy ?? "any";
    const safeImages =
      imageUrlPolicy === "data-only"
        ? images.filter(
            (part) =>
              part.type === "image_url" && !!parseDataUrl(part.image_url.url),
          )
        : images;

    const authConfig = applyAuthConfig(authMode, providerConfig, url, {
      "Content-Type": "application/json",
    });

    const sys = (systemPrompt || "").trim();
    let data: any;

    if (providerConfig.responses) {
      const inputContent = buildResponsesInputContent(question, safeImages);
      data = {
        model,
        input:
          inputContent.length > 0
            ? [{ role: "user", content: inputContent }]
            : question,
        stream: providerConfig.stream,
      };
      if (sys) data.instructions = sys;
      if (isSearch) {
        data.tools = [{ type: "web_search" }];
        data.include = ["web_search_call.action.sources"];
      }
    } else {
      const messages: any[] = [];
      if (sys) messages.push({ role: "system", content: sys });

      let userContent: any = [];
      if (question.trim())
        userContent.push({ type: "text", text: question.trim() });

      for (const img of safeImages) {
        if (img.type === "image_url") {
          userContent.push(img);
        }
      }

      if (userContent.length === 0) userContent = question;
      else if (userContent.length === 1 && userContent[0].type === "text")
        userContent = userContent[0].text;

      messages.push({
        role: "user",
        content: userContent,
      });

      data = {
        model,
        messages,
        stream: providerConfig.stream,
      };

      if (isSearch) {
        data.tools = [
          {
            type: "web_search",
            web_search: {
              searchContextSize: "high",
            },
          },
        ];
        data.web_search_options = { search_context_size: "high" };
      }
    }

    const response = await this.httpClient.request(
      {
        url: authConfig.url,
        method: "POST",
        headers: authConfig.headers,
        data,
        ...(providerConfig.stream ? { responseType: "stream" } : {}),
      },
      token,
    );

    const parsed = await parseOpenAIResponseData(response.data);
    return {
      text: parsed.text,
      images: parsed.images,
      sources: isSearch ? parsed.sources : [],
    };
  }

  private async callGeminiChatOrSearch(
    providerConfig: ProviderConfig,
    model: string,
    question: string,
    images: AIContentPart[],
    modeConfig: ProviderModeConfig,
    systemPrompt: string,
    token?: AbortToken,
    isSearch = false,
  ): Promise<{
    text: string;
    sources: Array<{ url: string; title?: string }>;
    images: AIImage[];
  }> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const endpoint = (
      modeConfig.endpoint || "models/{model}:generateContent"
    ).replace("{model}", model);
    const url = resolveEndpointUrl(baseUrl, endpoint);

    const authMode = resolveAuthMode(
      getProviderProfile(providerConfig),
      modeConfig,
      providerConfig,
    );
    const authConfig = applyAuthConfig(authMode, providerConfig, url, {
      "Content-Type": "application/json",
    });

    const parts = await buildGeminiParts(
      question,
      images,
      this.httpClient,
      token,
    );

    const data: any = {
      contents: [{ role: "user", parts }],
    };

    if (systemPrompt?.trim()) {
      data.systemInstruction = {
        role: "system",
        parts: [{ text: systemPrompt.trim() }],
      };
    }

    if (isSearch) {
      data.tools = [{ googleSearch: {} }];
    }

    const response = await this.httpClient.request(
      {
        url: authConfig.url,
        method: "POST",
        headers: authConfig.headers,
        data,
      },
      token,
    );

    const root =
      response.data?.response ?? response.data?.data ?? response.data;
    const candidate = root?.candidates?.[0];
    const cparts = candidate?.content?.parts ?? [];

    let text = "";
    let extractedImages: AIImage[] = [];

    for (const p of cparts) {
      if (p.text) text += p.text;
      const inline = p.inlineData || p.inline_data;
      if (inline?.data) {
        extractedImages.push({
          data: Buffer.from(inline.data, "base64"),
          mimeType: inline.mimeType || inline.mime_type || "image/png",
        });
      }
    }

    let sources: Array<{ url: string; title?: string }> = [];
    if (isSearch) {
      const groundingMetadata =
        candidate?.groundingMetadata || candidate?.grounding_metadata;
      const groundingChunks =
        groundingMetadata?.groundingChunks ||
        groundingMetadata?.grounding_chunks ||
        [];
      for (const chunk of groundingChunks) {
        const web = chunk.web || chunk.web_chunk;
        if (web?.uri) {
          sources.push({ url: web.uri, title: web.title });
        }
      }
    }

    return {
      text: text.trim() || "AI 回复为空",
      images: extractedImages,
      sources,
    };
  }

  private async generateImageWithDoubao(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    image: AIImage | undefined,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    const data: Record<string, any> = {
      prompt,
      model,
    };
    if (image) {
      if (!image.data) throw new Error("无法解析图片数据");
      data.image = `data:${image.mimeType};base64,${image.data.toString("base64")}`;
    }
    if (modeConfig.imageDefaults?.size)
      data.size = modeConfig.imageDefaults.size;
    if (modeConfig.imageDefaults?.responseFormat)
      data.response_format = modeConfig.imageDefaults.responseFormat;
    if (modeConfig.imageDefaults?.extraParams)
      Object.assign(data, modeConfig.imageDefaults.extraParams);

    const endpoint = modeConfig.endpoint || "api/v3/images/generations";
    const responseData = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
    );
    return parseOpenAIStyleImageResponse(responseData);
  }

  private async generateImageWithOpenAIRest(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    image: AIImage | undefined,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    let endpoint = modeConfig.endpoint || "images/generations";

    const requestModel = model;

    let data: any;
    let headers: Record<string, string> = {};

    if (image && image.data) {
      const dataUri = `data:${image.mimeType};base64,${image.data.toString("base64")}`;

      if (
        model.includes("gpt-image") ||
        model.includes("chatgpt-image") ||
        model.includes("dall-e")
      ) {
        endpoint = modeConfig.endpoint || "images/edits";
        data = {
          model: requestModel,
          prompt,
          images: [
            {
              image_url: dataUri,
            },
          ],
        };
        this.applyImageDefaults(data, providerConfig, requestModel, modeConfig);
        headers["Content-Type"] = "application/json";
      } else {
        endpoint = modeConfig.endpoint || "images/edits";
        const fields: Record<string, any> = {
          model: requestModel,
          prompt,
        };
        this.applyImageDefaults(
          fields,
          providerConfig,
          requestModel,
          modeConfig,
        );

        const boundary =
          "----WebKitFormBoundary" + Math.random().toString(36).substring(2);
        const chunks: Buffer[] = [];

        for (const [key, value] of Object.entries(fields)) {
          if (value !== undefined && value !== null) {
            chunks.push(Buffer.from(`--${boundary}\r\n`));
            chunks.push(
              Buffer.from(
                `Content-Disposition: form-data; name="${String(key).replace(/\r\n/g, " ")}"\r\n\r\n`,
              ),
            );
            chunks.push(Buffer.from(`${String(value).replace(/\r\n/g, " ")}\r\n`));
          }
        }

        chunks.push(Buffer.from(`--${boundary}\r\n`));
        chunks.push(
          Buffer.from(
            `Content-Disposition: form-data; name="image"; filename="image.png"\r\n`,
          ),
        );
        chunks.push(
          Buffer.from(`Content-Type: ${image.mimeType || "image/png"}\r\n\r\n`),
        );
        chunks.push(image.data);
        chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));

        data = Buffer.concat(chunks);
        headers["Content-Type"] = `multipart/form-data; boundary=${boundary}`;
      }
    } else {
      endpoint = modeConfig.endpoint || "images/generations";
      data = {
        model: requestModel,
        prompt,
      };
      this.applyImageDefaults(data, providerConfig, requestModel, modeConfig);
      headers["Content-Type"] = "application/json";
    }

    const responseData = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      headers,
    );
    return parseOpenAIStyleImageResponse(responseData);
  }

  private async generateVideoWithOpenAIRest(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const url = resolveEndpointUrl(
      baseUrl,
      modeConfig.endpoint || "chat/completions",
    );
    const authMode = resolveAuthMode(
      getProviderProfile(providerConfig),
      modeConfig,
      providerConfig,
    );

    const authConfig = applyAuthConfig(authMode, providerConfig, url, {
      "Content-Type": "application/json",
    });

    const content: any[] = [];
    if (prompt.trim()) {
      content.push({ type: "text", text: prompt.trim() });
    }

    const safeImages = images.filter(
      (part) => part.type === "image_url" && !!parseDataUrl(part.image_url.url),
    );
    for (const img of safeImages) {
      content.push(img);
    }

    let userContent: any = content;
    if (content.length === 1 && content[0].type === "text") {
      userContent = content[0].text;
    } else if (content.length === 0) {
      userContent = prompt || "Generate a video";
    }

    const data: any = {
      model,
      messages: [{ role: "user", content: userContent }],
      stream: providerConfig.stream,
    };

    const response = await this.httpClient.request(
      {
        url: authConfig.url,
        method: "POST",
        headers: authConfig.headers,
        data,
        ...(providerConfig.stream ? { responseType: "stream" } : {}),
      },
      token,
    );

    const parsed = await parseOpenAIResponseData(response.data);
    const replyText = parsed.text;

    if (!replyText) {
      throw new Error("视频生成失败，AI 返回为空");
    }

    const match = replyText.match(/(https?:\/\/[^\s"'>]+\.(?:mp4|webm))/i);
    if (match && match[1]) {
      const isWebm = match[1].toLowerCase().endsWith(".webm");
      return [{ url: match[1], mimeType: isWebm ? "video/webm" : "video/mp4" }];
    }

    throw new Error(`未能从返回结果中提取到视频链接。\nAI 返回: ${replyText}`);
  }

  private buildDoubaoVideoContent(
    prompt: string,
    images: AIContentPart[],
    imageMode: VideoImageMode,
  ): Array<Record<string, any>> {
    const content: Array<Record<string, any>> = [];
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt) {
      content.push({ type: "text", text: trimmedPrompt });
    }

    const imageParts = images.filter(
      (part) => part.type === "image_url" && !!parseDataUrl(part.image_url.url),
    );
    const imageCount = imageParts.length;

    for (const [index, part] of imageParts.entries()) {
      if (part.type !== "image_url") continue;
      const item: Record<string, any> = {
        type: "image_url",
        image_url: { url: part.image_url.url },
      };
      if (imageMode === "first") {
        item.role = "first_frame";
      } else if (imageMode === "firstlast") {
        item.role = index === 0 ? "first_frame" : "last_frame";
      } else if (imageMode === "reference") {
        item.role = "reference_image";
      } else if (imageCount === 2) {
        item.role = index === 0 ? "first_frame" : "last_frame";
      } else if (imageCount > 2) {
        item.role = "reference_image";
      }
      content.push(item);
    }

    return content;
  }

  private async generateGeminiImageRest(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    modeConfig: ProviderModeConfig,
    image?: AIImage,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    if (model.includes("imagen")) {
      const endpoint = `v1beta/models/${model}:predict`;
      const url = resolveEndpointUrl(baseUrl, endpoint);

      const data: any = {
        instances: [{ prompt: prompt || "" }],
        parameters: {
          sampleCount: 1,
          outputOptions: { mimeType: "image/png" },
        },
      };

      const response = await postAuthorizedJson(
        providerConfig,
        modeConfig,
        url,
        data,
        token,
      );

      const predictions = response?.predictions || [];
      const images: AIImage[] = [];
      for (const p of predictions) {
        if (p.bytesBase64Encoded) {
          images.push({
            data: Buffer.from(p.bytesBase64Encoded, "base64"),
            mimeType: p.mimeType || "image/png",
          });
        }
      }
      if (images.length === 0) throw new Error("图片生成失败");
      return images;
    }

    const endpoint = (
      modeConfig.endpoint || "models/{model}:generateContent"
    ).replace("{model}", model);
    const url = resolveEndpointUrl(baseUrl, endpoint);

    const authMode = resolveAuthMode(
      getProviderProfile(providerConfig),
      modeConfig,
      providerConfig,
    );
    const authConfig = applyAuthConfig(authMode, providerConfig, url, {
      "Content-Type": "application/json",
    });

    const parts: any[] = [];
    if (prompt?.trim()) parts.push({ text: prompt.trim() });

    if (image?.data) {
      parts.push({
        inlineData: {
          data: image.data.toString("base64"),
          mimeType: image.mimeType || "image/png",
        },
      });
    }

    const response = await this.httpClient.request(
      {
        url: authConfig.url,
        method: "POST",
        headers: authConfig.headers,
        data: {
          contents: [{ parts }],
        },
      },
      token,
    );

    const root =
      response.data?.response ?? response.data?.data ?? response.data;
    const candidates = root?.candidates ?? [];
    const images: AIImage[] = [];

    for (const c of candidates) {
      const cparts = c?.content?.parts ?? [];
      for (const p of cparts) {
        const inline = p?.inlineData || p?.inline_data;
        if (inline?.data) {
          images.push({
            data: Buffer.from(inline.data, "base64"),
            mimeType: inline.mimeType || inline.mime_type || "image/png",
          });
        }
      }
    }

    if (images.length === 0) {
      throw new Error(
        "未在 candidates[].content.parts[].inlineData 中找到图片数据",
      );
    }

    return images;
  }

  private async generateGeminiVideo(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    videoAudio: boolean,
    videoDuration: number,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const apiUrl = buildGeminiVideoApiUrl(
      baseUrl,
      model,
      providerConfig.key,
      modeConfig.endpoint,
    );
    const parts = await buildGeminiParts(
      prompt,
      images,
      this.httpClient,
      token,
    );

    const response = await this.httpClient.request(
      {
        url: apiUrl,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        data: {
          contents: [
            {
              parts,
            },
          ],
          videoGenerationConfig: {
            numberOfVideos: 1,
            durationSeconds: videoDuration,
            enableAudio: videoAudio,
          },
        },
      },
      token,
    );

    const directResult = extractGeminiVideoResult(response.data);
    if (directResult) {
      return await this.downloadGeminiVideoResult(directResult, token);
    }

    const operationName = response.data?.name;
    if (!operationName || typeof operationName !== "string") {
      throw new Error("视频生成失败");
    }

    const baseOrigin = normalizeGeminiBaseUrl(providerConfig.url);
    const operation = await pollTask<any>(
      async (abortToken) => {
        const url = buildGeminiOperationUrl(
          baseOrigin,
          operationName,
          providerConfig.key,
        );
        const opResponse = await this.httpClient.request(
          { url, method: "GET" },
          abortToken,
        );
        return opResponse.data;
      },
      (data): TaskPollResult<any> => {
        if (!data || data.done !== true) {
          return { status: "pending" };
        }
        if (data.error) {
          return {
            status: "failed",
            errorMessage: extractGeminiOperationError(data),
          };
        }
        return { status: "succeeded", result: data };
      },
      { maxAttempts: 303, intervalMs: 2000 },
      token,
    );

    const finalResult = extractGeminiVideoResult(operation);
    if (finalResult) {
      return await this.downloadGeminiVideoResult(finalResult, token);
    }

    throw new Error("视频生成失败");
  }

  /** gemini 视频结果: bytes 直接解码, uri 下载转本地 (带 content-type) */
  private async downloadGeminiVideoResult(
    result: { uri?: string; bytes?: string },
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    if (result.bytes) {
      return [
        { data: Buffer.from(result.bytes, "base64"), mimeType: "video/mp4" },
      ];
    }
    if (result.uri) {
      const download = await this.httpClient.request(
        {
          url: result.uri,
          method: "GET",
          responseType: "arraybuffer",
        },
        token,
      );
      const contentType = getHeaderContentType(download.headers) || "video/mp4";
      return [{ data: Buffer.from(download.data), mimeType: contentType }];
    }
    return [];
  }

  private async generateVideoWithDoubao(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    imageMode: VideoImageMode,
    videoAudio: boolean,
    videoDuration: number,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    const content = this.buildDoubaoVideoContent(prompt, images, imageMode);
    const data: Record<string, any> = {
      model,
      content,
      generateAudio: videoAudio,
      duration: videoDuration,
    };
    this.applyVideoDefaults(data, modeConfig);

    const endpoint = modeConfig.endpoint || "api/v3/contents/generations/tasks";
    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
    );

    const taskId =
      response?.task_id || response?.data?.task_id || response?.data?.id || response?.id;
    if (!taskId) throw new Error("视频生成任务创建失败");

    const videoUrl = await pollTask<string>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `${endpoint}/${taskId}`),
          abortToken,
        ),
      (data): TaskPollResult<string> => {
        const statusRaw = data?.status || data?.data?.status;
        if (statusRaw === "failed") {
          return { status: "failed", errorMessage: "视频生成失败" };
        }

        const url = buildDoubaoVideoUrl(data);
        if (url) {
          return { status: "succeeded", result: url };
        }

        return { status: "pending" };
      },
      {
        maxAttempts: 303,
        intervalMs: 2000,
      },
      token,
    );

    return [{ url: videoUrl, mimeType: "video/mp4" }];
  }

  // muse2api 网关: /v1/images/generations (文生图) / /v1/images/edits (图生图, JSON body)
  private async generateImageWithMuse(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    image: AIImage | undefined,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    // muse2api 生成耗时经常超过同步 HTTP 等待上限,统一走异步任务接口:
    // POST /v1/images/tasks -> 轮询 GET /v1/images/tasks/{id}
    const data: Record<string, any> = { model, prompt };

    if (image?.data) {
      data.images = [
        `data:${image.mimeType};base64,${image.data.toString("base64")}`,
      ];
    }
    if (modeConfig.imageDefaults?.responseFormat) {
      data.response_format = modeConfig.imageDefaults.responseFormat;
    }

    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, "images/tasks"),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    const taskId = response?.id || response?.task_id;
    if (!taskId) {
      // 网关不支持异步任务接口时回退同步响应
      const directImages = parseOpenAIStyleImageResponse(response);
      if (directImages.length > 0) return this.resolveMuseImages(directImages, providerConfig, token);
      throw new Error("图片生成任务创建失败");
    }

    const images = await pollTask<AIImage[]>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `images/tasks/${taskId}`),
          abortToken,
        ),
      (pollData): TaskPollResult<AIImage[]> => {
        const status = pollData?.status;
        if (status === "failed") {
          return {
            status: "failed",
            errorMessage: pollData?.error || "图片生成失败",
          };
        }
        if (status === "completed") {
          // completed 任务的视图含 image_response 格式的 data 字段
          const parsed = parseOpenAIStyleImageResponse(pollData);
          if (parsed.length === 0) {
            return { status: "failed", errorMessage: "任务成功但未返回图片" };
          }
          return { status: "succeeded", result: parsed };
        }
        return { status: "pending" };
      },
      { maxAttempts: 300, intervalMs: 3000 },
      token,
    );

    return this.resolveMuseImages(images, providerConfig, token);
  }

  // muse 网关的媒体地址可能需要 Bearer 鉴权,下载后转本地数据
  private async resolveMuseImages(
    images: AIImage[],
    providerConfig: ProviderConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const resolved: AIImage[] = [];
    for (const img of images) {
      if (img.data) {
        resolved.push(img);
        continue;
      }
      if (img.url) {
        try {
          const downloaded = await downloadMediaWithAuth(
            img.url,
            providerConfig.key,
            this.httpClient,
            img.mimeType || "image/png",
            token,
          );
          resolved.push({ data: downloaded.data, mimeType: downloaded.mimeType });
        } catch {
          // 带鉴权下载失败则保留 URL,交给通用下载器兜底
          resolved.push(img);
        }
      }
    }
    return resolved;
  }

  // muse2api 网关: POST /v1/videos -> 轮询 GET /v1/videos/{id}
  private async generateVideoWithMuse(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    videoDuration: number,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    const refs = images
      .filter(
        (part) =>
          part.type === "image_url" &&
          !!parseDataUrl(part.image_url.url),
      )
      .map((part) => (part as any).image_url.url);

    const data: Record<string, any> = {
      model,
      prompt,
      duration: videoDuration,
    };
    if (refs.length > 0) data.images = refs;

    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, "videos"),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    const taskId = response?.id || response?.task_id;
    if (!taskId) throw new Error("视频生成任务创建失败");

    const videoUrl = await pollTask<string>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `videos/${taskId}`),
          abortToken,
        ),
      (pollData): TaskPollResult<string> => {
        const status = pollData?.status;
        if (status === "failed") {
          return {
            status: "failed",
            errorMessage: pollData?.error || "视频生成失败",
          };
        }
        const url = pollData?.url || pollData?.video?.url;
        if (status === "completed" && url) {
          return { status: "succeeded", result: url };
        }
        return { status: "pending" };
      },
      { maxAttempts: 300, intervalMs: 2000 },
      token,
    );

    // 媒体地址可能需要 Bearer,优先带鉴权下载
    try {
      const downloaded = await downloadMediaWithAuth(
        videoUrl,
        providerConfig.key,
        this.httpClient,
        "video/mp4",
        token,
      );
      return [{ data: downloaded.data, mimeType: downloaded.mimeType }];
    } catch {
      return [{ url: videoUrl, mimeType: "video/mp4" }];
    }
  }

  // fal.ai: https://fal.run/{model-id} 同步,或 queue.fal.run 提交后轮询 status
  private async generateWithFal(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    image: AIImage | undefined,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
    videoImages?: AIContentPart[],
  ): Promise<{ images: AIImage[]; videos: AIVideo[] }> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const modelPath = model.replace(/^\/+|\/+$/g, "");
    const isQueue = baseUrl.includes("queue.fal.run");

    // fal 请求体:model id 的最后一段是 endpoint 名,输入字段因模型而异,通用用 prompt/input
    const data: Record<string, any> = { prompt };
    if (image?.data) {
      data.image_url = `data:${image.mimeType};base64,${image.data.toString("base64")}`;
    }
    const videoRefs = (videoImages || [])
      .filter(
        (part) => part.type === "image_url" && !!parseDataUrl(part.image_url.url),
      )
      .map((part) => (part as any).image_url.url);
    if (videoRefs.length === 1) data.image_url = videoRefs[0];
    else if (videoRefs.length > 1) data.image_urls = videoRefs;
    if (modeConfig.imageDefaults?.extraParams) {
      Object.assign(data, modeConfig.imageDefaults.extraParams);
    }

    const submitUrl = resolveEndpointUrl(baseUrl, modelPath);
    let result = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      submitUrl,
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    // queue 模式: 返回 {status:"IN_QUEUE", status_url / response_url}
    const statusUrl = result?.status_url;
    const responseUrl = result?.response_url;
    if (isQueue && statusUrl && responseUrl) {
      await pollTask<true>(
        async (abortToken) =>
          await getAuthorizedJson(providerConfig, modeConfig, statusUrl, abortToken),
        (pollData): TaskPollResult<true> => {
          const status = pollData?.status;
          if (status === "COMPLETED") {
            return { status: "succeeded", result: true };
          }
          if (status === "FAILED" || status === "ERROR") {
            return {
              status: "failed",
              errorMessage: pollData?.error || "fal 任务失败",
            };
          }
          return { status: "pending" };
        },
        { maxAttempts: 300, intervalMs: 2000 },
        token,
      );
      result = await getAuthorizedJson(providerConfig, modeConfig, responseUrl, token);
    }

    const images: AIImage[] = [];
    const videos: AIVideo[] = [];

    const collect = (node: any) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) collect(item);
        return;
      }
      if (typeof node !== "object") return;
      // fal 输出: {images: [{url}], video: {url}} 或 {image: {url}}
      if (typeof node.url === "string" && isHttpUrl(node.url)) {
        const mime = (node.content_type as string) || "";
        if (
          mime.startsWith("video/") ||
          /\.(mp4|webm)(\?|$)/i.test(node.url)
        ) {
          videos.push({ url: node.url, mimeType: mime || "video/mp4" });
        } else {
          images.push({
            url: node.url,
            mimeType: mime || "image/png",
          });
        }
      }
      if (typeof node.b64_json === "string") {
        images.push({
          data: Buffer.from(node.b64_json, "base64"),
          mimeType: "image/png",
        });
      }
    };

    collect(result?.images);
    collect(result?.video);
    collect(result?.image);
    collect(result?.videos);

    return { images, videos };
  }

  // 智谱 CogView-4: POST api/paas/v4/images/generations (类 openai)
  private async generateImageWithZhipu(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const endpoint = modeConfig.endpoint || "api/paas/v4/images/generations";

    const data: Record<string, any> = { model, prompt };
    if (modeConfig.imageDefaults?.size) data.size = modeConfig.imageDefaults.size;

    const responseData = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    // 智谱返回 {data:[{url}]} 类 openai;CogView 部分模型返回 b64_json
    const images = parseOpenAIStyleImageResponse(responseData);
    if (images.length === 0) throw new Error("图片生成失败");
    return images;
  }

  // 智谱 CogVideoX: POST api/paas/v4/videos/generations -> 轮询 GET .../videos/generations/{id}
  private async generateVideoWithZhipu(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    videoDuration: number,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const endpoint = modeConfig.endpoint || "api/paas/v4/videos/generations";

    const ref = await resolveImagePart(images, this.httpClient, token);
    const data: Record<string, any> = { model, prompt, duration: videoDuration };
    if (ref?.data) {
      // CogVideoX 图生视频字段为 image_url (data URI)
      data.image_url = `data:${ref.mimeType};base64,${ref.data.toString("base64")}`;
    }
    if (modeConfig.videoDefaults?.extraParams) {
      Object.assign(data, modeConfig.videoDefaults.extraParams);
    }

    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    const taskId = response?.id;
    if (!taskId) throw new Error("视频生成任务创建失败");

    const videoUrl = await pollTask<string>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `api/paas/v4/videos/generations/${taskId}`),
          abortToken,
        ),
      (pollData): TaskPollResult<string> => {
        const status = pollData?.task_status;
        if (status === "FAIL") {
          return { status: "failed", errorMessage: pollData?.error || "视频生成失败" };
        }
        if (status === "SUCCESS") {
          const url = pollData?.video_result?.[0]?.url;
          if (url) return { status: "succeeded", result: url };
          return { status: "failed", errorMessage: "任务成功但未返回视频地址" };
        }
        return { status: "pending" };
      },
      { maxAttempts: 300, intervalMs: 2000 },
      token,
    );

    return [{ url: videoUrl, mimeType: "video/mp4" }];
  }

  // Replicate: POST https://api.replicate.com/v1/models/{owner}/{name}/predictions -> 轮询
  // 返回 {id, status: starting|processing|succeeded|failed|canceled, output}
  // output 因模型而异: 字符串 / 字符串数组 / {video: url} 等
  private async generateWithReplicate(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    image: AIImage | undefined,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
    videoImages?: AIContentPart[],
  ): Promise<{ images: AIImage[]; videos: AIVideo[] }> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);

    // model 形如 owner/name 或带版本: owner/name:version
    // 带 version 时走通用 v1/predictions 端点 (body.version),否则走 models 端点
    const [modelPath, version] = model.split(":");
    const endpoint = version
      ? "v1/predictions"
      : modeConfig.endpoint || `v1/models/${modelPath}/predictions`;
    const data: Record<string, any> = version
      ? { version, input: { prompt } }
      : { input: { prompt } };

    const inputImage =
      image?.data
        ? `data:${image.mimeType};base64,${image.data.toString("base64")}`
        : await (async () => {
          const refs = (videoImages || []).filter(
            (part) =>
              part.type === "image_url" && !!parseDataUrl(part.image_url.url),
          );
          if (refs.length === 0) return undefined;
          const resolved = await resolveImagePart(
            refs,
            this.httpClient,
            token,
          );
          if (!resolved?.data) return undefined;
          return `data:${resolved.mimeType};base64,${resolved.data.toString("base64")}`;
        })();

    // 常见输入字段兼容: image / image_url / start_image
    if (inputImage) {
      data.input.image = inputImage;
    }
    if (modeConfig.imageDefaults?.extraParams) {
      Object.assign(data.input, modeConfig.imageDefaults.extraParams);
    }

    // Replicate 支持同步等待最多 60s (Prefer: wait),失败则轮询
    let prediction = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      { Prefer: "wait" },
      MEDIA_SYNC_TIMEOUT_MS,
    );

    // Prefer: wait 未生效时返回 starting/processing -> 轮询
    if (
      prediction?.id &&
      prediction?.status &&
      prediction.status !== "succeeded" &&
      prediction.status !== "failed" &&
      prediction.status !== "canceled"
    ) {
      prediction = await pollTask<any>(
        async (abortToken) =>
          await getAuthorizedJson(
            providerConfig,
            modeConfig,
            resolveEndpointUrl(baseUrl, `v1/predictions/${prediction.id}`),
            abortToken,
          ),
        (pollData): TaskPollResult<any> => {
          const status = pollData?.status;
          if (status === "succeeded") {
            return { status: "succeeded", result: pollData };
          }
          if (status === "failed" || status === "canceled") {
            return {
              status: "failed",
              errorMessage: pollData?.error || "Replicate 任务失败",
            };
          }
          return { status: "pending" };
        },
        { maxAttempts: 300, intervalMs: 2000 },
        token,
      );
    }

    if (prediction?.status === "failed" || prediction?.status === "canceled") {
      throw new Error(prediction?.error || "Replicate 任务失败");
    }

    const images: AIImage[] = [];
    const videos: AIVideo[] = [];

    const collect = (node: any) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) collect(item);
        return;
      }
      if (typeof node === "string") {
        const url = node;
        if (/\.(mp4|webm)(\?|$)/i.test(url) || url.includes("replicate.delivery")) {
          // replicate.delivery 输出无法从 URL 判断类型,按扩展名/由调用侧再判断
          if (/\.(mp4|webm)(\?|$)/i.test(url)) {
            videos.push({ url, mimeType: "video/mp4" });
          } else {
            images.push({ url, mimeType: "image/png" });
          }
        } else {
          images.push({ url, mimeType: "image/png" });
        }
        return;
      }
      if (typeof node !== "object") return;
      if (typeof node.url === "string") collect(node.url);
      else if (typeof node.video === "string") collect(node.video);
      else if (typeof node.b64_json === "string") {
        images.push({
          data: Buffer.from(node.b64_json, "base64"),
          mimeType: "image/png",
        });
      }
    };

    collect(prediction?.output);

    return { images, videos };
  }

  // 可灵 (Kling AI): API 为 JWT 鉴权,但网关常直接给 AK;支持 Bearer token
  // 图生图: POST v1/images/generations -> task_id -> 轮询 v1/images/generations/{id}
  private async generateImageWithKling(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const endpoint = modeConfig.endpoint || "v1/images/generations";

    const data: Record<string, any> = {
      model_name: model,
      prompt,
    };
    if (modeConfig.imageDefaults?.extraParams) {
      Object.assign(data, modeConfig.imageDefaults.extraParams);
    }

    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    const taskData = response?.data || response;
    const taskId = taskData?.task_id || taskData?.id;
    if (!taskId) throw new Error("图片生成任务创建失败");

    const result = await pollTask<any>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `v1/images/generations/${taskId}`),
          abortToken,
        ),
      (pollData): TaskPollResult<any> => {
        const body = pollData?.data || pollData;
        const status = body?.task_status;
        if (status === "failed") {
          return {
            status: "failed",
            errorMessage: body?.task_status_msg || "图片生成失败",
          };
        }
        if (status === "succeed") {
          const images: AIImage[] = [];
          for (const item of body?.task_result?.images || []) {
            if (item?.url) {
              images.push({ url: item.url, mimeType: "image/jpeg" });
            }
          }
          if (images.length === 0) {
            return { status: "failed", errorMessage: "任务成功但未返回图片" };
          }
          return { status: "succeeded", result: images };
        }
        return { status: "pending" };
      },
      { maxAttempts: 300, intervalMs: 2000 },
      token,
    );

    return result;
  }

  // 可灵图生视频: POST v1/videos/image2video -> task_id -> 轮询
  private async generateVideoWithKling(
    providerConfig: ProviderConfig,
    model: string,
    prompt: string,
    images: AIContentPart[],
    videoDuration: number,
    modeConfig: ProviderModeConfig,
    token?: AbortToken,
  ): Promise<AIVideo[]> {
    const baseUrl = resolveBaseUrl(providerConfig, modeConfig);
    const endpoint = modeConfig.endpoint || "v1/videos/image2video";

    const ref = await resolveImagePart(images, this.httpClient, token);
    if (!ref?.data) {
      throw new UserError(
        "可灵视频生成需要一张参考图 (回复图片或发送图片后调用)",
      );
    }

    const data: Record<string, any> = {
      model_name: model,
      prompt,
      duration: String(videoDuration),
      image: `data:${ref.mimeType};base64,${ref.data.toString("base64")}`,
    };
    if (modeConfig.videoDefaults?.extraParams) {
      Object.assign(data, modeConfig.videoDefaults.extraParams);
    }

    const response = await postAuthorizedJson(
      providerConfig,
      modeConfig,
      resolveEndpointUrl(baseUrl, endpoint),
      data,
      token,
      undefined,
      MEDIA_SYNC_TIMEOUT_MS,
    );

    const taskData = response?.data || response;
    const taskId = taskData?.task_id || taskData?.id;
    if (!taskId) throw new Error("视频生成任务创建失败");

    const videoUrl = await pollTask<string>(
      async (abortToken) =>
        await getAuthorizedJson(
          providerConfig,
          modeConfig,
          resolveEndpointUrl(baseUrl, `v1/videos/image2video/${taskId}`),
          abortToken,
        ),
      (pollData): TaskPollResult<string> => {
        const body = pollData?.data || pollData;
        const status = body?.task_status;
        if (status === "failed") {
          return {
            status: "failed",
            errorMessage: body?.task_status_msg || "视频生成失败",
          };
        }
        if (status === "succeed") {
          const url = body?.task_result?.videos?.[0]?.url;
          if (url) return { status: "succeeded", result: url };
          return { status: "failed", errorMessage: "任务成功但未返回视频地址" };
        }
        return { status: "pending" };
      },
      { maxAttempts: 300, intervalMs: 2000 },
      token,
    );

    return [{ url: videoUrl, mimeType: "video/mp4" }];
  }

  createAbortToken(): AbortToken {
    const token = createAbortToken();
    this.activeTokens.add(token);
    token.signal.addEventListener(
      "abort",
      () => this.activeTokens.delete(token),
      { once: true },
    );
    return token;
  }

  releaseToken(token: AbortToken): void {
    this.activeTokens.delete(token);
  }

  cancelAllOperations(reason?: string): void {
    const tokens = Array.from(this.activeTokens);
    this.activeTokens.clear();
    for (const token of tokens) {
      if (!token.aborted) token.abort(reason || "操作已取消");
    }
  }

  async destroy(): Promise<void> {
    this.cancelAllOperations("服务已停止");
    this.mcpClient.destroy();
    if (this.configManager) this.configManager.unregisterListener(this);
  }

  async callAI(
    question: string,
    images: AIContentPart[] = [],
    token?: AbortToken,
  ): Promise<{ text: string; images: AIImage[]; videos: AIVideo[] }> {
    const { providerConfig, model, config } =
      await this.getCurrentProviderConfig("chat");
    const { modeConfig } = this.resolveMode(providerConfig, "chat", model);

    // MCP 工具循环: enabled 且已添加服务器且 chat 走 openai-rest 时, 暴露全部服务器工具给模型
    const mcpActive =
      config.mcp?.enabled && Object.keys(config.mcp?.servers || {}).length > 0;
    if (mcpActive && modeConfig.strategy === "openai-rest") {
      return await this.callAIWithMcpTools(
        providerConfig,
        model,
        modeConfig,
        config,
        question,
        images,
        token,
      );
    }

    const handler = this.strategyHandlers[modeConfig.strategy]?.chat;
    if (!handler) throw new UserError("当前提供商不支持聊天");
    const result = await handler({
      providerConfig,
      model,
      config,
      modeConfig,
      question,
      images,
      token,
    });
    return { text: result.text, images: result.images, videos: [] };
  }

  /** 带用户附加图片的 data URI (供 MCP 工具注入) */
  private async resolveUserImageDatas(
    images: AIContentPart[],
    token?: AbortToken,
  ): Promise<AIImage[]> {
    const resolved = await resolveImageInputs(images, this.httpClient, token, {
      allowFailures: true,
    });
    return resolved.map((r) => ({ data: r.data, mimeType: r.mimeType }));
  }

  /** MCP function-calling 循环 (仅 openai-rest chat) */
  private async callAIWithMcpTools(
    providerConfig: ProviderConfig,
    model: string,
    modeConfig: ProviderModeConfig,
    config: DB,
    question: string,
    images: AIContentPart[],
    token?: AbortToken,
  ): Promise<{ text: string; images: AIImage[]; videos: AIVideo[] }> {
    const mcp = config.mcp;
    // 全部已添加服务器都暴露给模型 (不再区分 image/video 选择)
    const servers: McpServerConfig[] = Object.values(mcp.servers);

    // 收集两台服务器的工具, 建立 OpenAI tool name -> {server, tool} 映射
    interface ChatToolEntry {
      server: McpServerConfig;
      tool: McpToolDef;
    }
    const entries: ChatToolEntry[] = [];
    const tools: any[] = [];
    // tag -> 工具索引 (生图/生视频/异步结果查询), 用于判断生成类工具
    const serverToolIndexes = new Map<string, McpServerTools>();
    for (const server of servers) {
      let defs: McpToolDef[] = [];
      try {
        defs = await this.mcpClient.listTools(server, token);
      } catch (e: any) {
        // 单台服务器握手失败不阻塞整体, 记录到最终答案
        entries.push({
          server,
          tool: { name: `__error_${server.tag}`, description: String(e?.message || e) },
        });
        continue;
      }
      const index = indexMcpServerTools(server, defs);
      serverToolIndexes.set(server.tag, index);
      // chat 只暴露生图及普通工具: 生视频仅限 .ai video 命令, result 查询由系统自动轮询
      const chatDefs = defs.filter(
        (t) =>
          !index.videoTools.some((vt) => vt.name === t.name) &&
          index.resultTool?.name !== t.name,
      );
      for (const tool of chatDefs) {
        const openaiName = mcpOpenAiToolName(server.tag, tool.name);
        entries.push({ server, tool });
        tools.push({
          type: "function",
          function: {
            name: openaiName,
            description: tool.description || tool.name,
            parameters: tool.inputSchema && Object.keys(tool.inputSchema).length ? tool.inputSchema : { type: "object", properties: {} },
          },
        });
      }
    }
    // 错误占位条目没有工具可调用, 从映射中移除
    const callable = entries.filter((e) => e.tool.name !== `__error_${e.server.tag}`);
    const errorNotes = entries
      .filter((e) => e.tool.name === `__error_${e.server.tag}`)
      .map((e) => `[MCP ${e.server.tag}] ${e.tool.description}`)
      .join("\n");

    if (tools.length === 0) {
      // 没有任何可用工具: 回落普通 chat
      const handler = this.strategyHandlers[modeConfig.strategy]?.chat;
      if (!handler) throw new UserError("当前提供商不支持聊天");
      const result = await handler({
        providerConfig,
        model,
        config,
        modeConfig,
        question,
        images,
        token,
      });
      const note = errorNotes ? `\n\n⚠️ MCP 服务器连接失败:\n${errorNotes}` : "";
      return { text: result.text + note, images: result.images, videos: [] };
    }

    // 预取用户附加图片 (供工具参数注入)
    const userImageDatas = await this.resolveUserImageDatas(images, token);

    const url = resolveEndpointUrl(
      resolveBaseUrl(providerConfig, modeConfig),
      modeConfig.endpoint || "chat/completions",
    );
    const authMode = resolveAuthMode(
      getProviderProfile(providerConfig),
      modeConfig,
      providerConfig,
    );
    const authConfig = applyAuthConfig(authMode, providerConfig, url, {
      "Content-Type": "application/json",
    });

    const sys = (config.prompt || "").trim();
    // MCP 工具使用引导: chat 只区分"对话/生图", 生视频一律走 .ai video 命令
    const mcpHint = [
      "[MCP 工具使用说明]",
      "- 用户消息附带的图片会自动注入生图工具的图片参数 (作为编辑原图), 无需在参数中重复传图",
      "- 用户要求画画/修图/改图等生成图片时调用生图工具; 单纯提问/聊天/文字创作则不要调用任何工具",
      "- 生图工具返回的就是最终结果 (系统已自动等待异步任务完成), 不要再调用 result/查询类工具",
      "- 你无法生成视频; 用户要求生成视频时请引导其使用视频生成命令",
    ].join("\n");
    const sysFull = sys ? `${sys}\n\n${mcpHint}` : mcpHint;
    const userContent: any[] = [];
    if (question.trim()) userContent.push({ type: "text", text: question.trim() });
    for (const img of images) {
      if (img.type === "image_url") userContent.push(img);
    }
    const messages: any[] = [];
    messages.push({ role: "system", content: sysFull });
    messages.push({
      role: "user",
      content:
        userContent.length === 0
          ? question
          : userContent.length === 1
            ? userContent[0].text
            : userContent,
    });

    const collected: { images: AIImage[]; videos: AIVideo[] } = {
      images: [],
      videos: [],
    };
    // 跨工具调用媒体去重: 同一媒体 (同 URL 或同内容指纹) 只发送一次
    // (自动轮询已产出媒体后, 模型可能仍调一次 generation_result, 返回同一张图)
    const seenMedia = new Set<string>();
    const pushCollected = (imgs: AIImage[], vids: AIVideo[]) => {
      const add = (m: AIImage | AIVideo, list: AIImage[] | AIVideo[]) => {
        const key = m.url
          ? `u:${m.url}`
          : m.data
            ? `d:${m.data.length}:${m.data.slice(-80)}`
            : JSON.stringify(m);
        if (seenMedia.has(key)) return;
        seenMedia.add(key);
        (list as any[]).push(m);
      };
      for (const img of imgs) add(img, collected.images);
      for (const vid of vids) add(vid, collected.videos);
    };
    const MAX_ROUNDS = 5;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      token?.throwIfAborted();

      const response = await this.httpClient.request(
        {
          url: authConfig.url,
          method: "POST",
          headers: authConfig.headers,
          data: {
            model,
            messages,
            tools,
            tool_choice: "auto",
            stream: false,
          },
          __timeoutMs: MEDIA_SYNC_TIMEOUT_MS,
        },
        token,
      );

      const choice = response.data?.choices?.[0];
      const message = choice?.message;
      const toolCalls: any[] = Array.isArray(message?.tool_calls)
        ? message.tool_calls
        : [];

      if (toolCalls.length === 0) {
        // 最终回答
        const parsed = parseOpenAIChatResponse(response.data);
        let text = parsed.text;
        // 不再把文本里提取的图片并入产出——模型常在答案中复述工具产出的
        // 图片 URL, 会造成同一张图重复发送; 媒体只认 MCP 工具产出渠道
        if (errorNotes) text += `\n\n⚠️ MCP 服务器连接失败:\n${errorNotes}`;
        return { text, images: collected.images, videos: collected.videos };
      }

      // 记录 assistant 的 tool_calls 消息
      messages.push({
        role: "assistant",
        content: message?.content || "",
        tool_calls: toolCalls,
      });

      // 执行每个工具调用
      for (const call of toolCalls) {
        token?.throwIfAborted();
        const fnName: string = call?.function?.name || "";
        let fnArgs: Record<string, any> = {};
        try {
          fnArgs = JSON.parse(call?.function?.arguments || "{}");
        } catch {}

        const entry = callable.find(
          (e) => mcpOpenAiToolName(e.server.tag, e.tool.name) === fnName,
        );

        let toolResultText: string;
        if (!entry) {
          toolResultText = `未知工具: ${fnName}`;
        } else {
          try {
            const toolOpts = {
              inputImage: userImageDatas[0],
              count: typeof fnArgs.count === "number" ? fnArgs.count : undefined,
              aspectRatio:
                typeof fnArgs.aspect_ratio === "string"
                  ? fnArgs.aspect_ratio
                  : undefined,
              size: typeof fnArgs.size === "string" ? fnArgs.size : undefined,
              quality: typeof fnArgs.quality === "string" ? fnArgs.quality : undefined,
              duration:
                typeof fnArgs.duration === "number" ? fnArgs.duration : undefined,
              modelArgs: fnArgs,
            };
            // 生成类工具 (生图/生视频) 走异步任务自动完成; 其他工具直接调用
            const serverIndex = serverToolIndexes.get(entry.server.tag);
            const isGenerateTool =
              !!serverIndex &&
              (serverIndex.imageTools.some((t) => t.name === entry.tool.name) ||
                serverIndex.videoTools.some((t) => t.name === entry.tool.name));
            const result = isGenerateTool
              ? await callMcpGenerateTool(
                  this.mcpClient,
                  serverIndex!,
                  entry.tool,
                  question,
                  toolOpts,
                  token,
                )
              : await this.mcpClient.callTool(
                  entry.server,
                  entry.tool.name,
                  buildMcpToolArgs(entry.tool, question, toolOpts),
                  token,
                );
            pushCollected(result.images, result.videos);
            const parts: string[] = [];
            if (result.text) parts.push(result.text.slice(0, 800));
            if (result.images.length) parts.push(`已生成 ${result.images.length} 张图片`);
            if (result.videos.length) parts.push(`已生成 ${result.videos.length} 个视频`);
            toolResultText = parts.join("\n") || "工具执行完成，无返回内容";
          } catch (e: any) {
            toolResultText = `工具执行失败: ${String(e?.message || e).slice(0, 500)}`;
          }
        }

        messages.push({
          role: "tool",
          tool_call_id: call?.id || `call_${round}`,
          content: toolResultText,
        });
      }
    }

    // 轮次耗尽: 让模型做一次无工具总结 (文本里的图片 URL 不再提取, 避免重复)
    const response = await this.httpClient.request(
      {
        url: authConfig.url,
        method: "POST",
        headers: authConfig.headers,
        data: { model, messages, stream: false },
        __timeoutMs: MEDIA_SYNC_TIMEOUT_MS,
      },
      token,
    );
    const parsed = parseOpenAIChatResponse(response.data);
    return {
      text: parsed.text,
      images: collected.images,
      videos: collected.videos,
    };
  }

  async callSearch(
    question: string,
    images: AIContentPart[] = [],
    token?: AbortToken,
  ): Promise<{
    text: string;
    sources: Array<{ url: string; title?: string }>;
  }> {
    const { providerConfig, model, config } =
      await this.getCurrentProviderConfig("search");
    const { modeConfig } = this.resolveMode(providerConfig, "search", model);
    const handler = this.strategyHandlers[modeConfig.strategy]?.search;
    if (!handler) throw new UserError("当前提供商不支持搜索模式");
    return await handler({
      providerConfig,
      model,
      config,
      modeConfig,
      question,
      images,
      token,
    });
  }

  async generateImage(
    prompt: string,
    token?: AbortToken,
    options?: {
      count?: number;
      aspectRatio?: string;
      size?: string;
      quality?: string;
    },
  ): Promise<{ images: AIImage[]; providerTag: string; model: string }> {
    // MCP 路由: enabled 时遍历全部已添加服务器, 用各自第一个生图工具生成
    const mcp = await this.resolveMcpServers(token);
    if (mcp) {
      const allImages: AIImage[] = [];
      let usedTag = "";
      let usedTool = "";
      for (const serverTools of mcp.indexed) {
        const tool = serverTools.imageTools[0] || null;
        if (!tool) continue;
        token?.throwIfAborted();
        try {
          const result = await callMcpGenerateTool(
            this.mcpClient,
            serverTools,
            tool,
            prompt,
            {
              count: options?.count,
              aspectRatio: options?.aspectRatio,
              size: options?.size,
              quality: options?.quality,
            },
            token,
          );
          allImages.push(...result.images);
          if (!usedTag && result.images.length > 0) {
            usedTag = serverTools.server.tag;
            usedTool = tool.name;
          }
        } catch {
          // 单台失败继续下一台
        }
      }
      if (allImages.length === 0) {
        throw new UserError("MCP 服务器均未返回图片");
      }
      return { images: allImages, providerTag: usedTag || "mcp", model: usedTool || "mcp" };
    }

    const { providerConfig, model, config } =
      await this.getCurrentProviderConfig("image");
    const { modeConfig } = this.resolveMode(providerConfig, "image", model);
    const handler = this.strategyHandlers[modeConfig.strategy]?.image;
    if (!handler) throw new UserError("当前提供商不支持图片生成");

    const count = Math.max(1, options?.count ?? 1);
    const allImages: AIImage[] = [];

    // 多张请求: 适配器单次只产一张时循环补齐
    for (let i = 0; i < count; i++) {
      token?.throwIfAborted();
      const images = await handler({
        providerConfig,
        model,
        config,
        modeConfig,
        prompt,
        token,
      });
      allImages.push(...images);
    }

    return { images: allImages, providerTag: config.currentImageTag, model };
  }

  async editImage(
    prompt: string,
    image: AIImage,
    token?: AbortToken,
  ): Promise<{ images: AIImage[]; providerTag: string; model: string }> {
    // MCP 路由: 带输入图走各服务器的生图工具 (schema 有 image 参数即图生图)
    const mcp = await this.resolveMcpServers(token);
    if (mcp) {
      for (const serverTools of mcp.indexed) {
        // 编辑优先选带图片参数的工具
        const tool =
          serverTools.imageTools.find((t) => findSchemaKey(t.inputSchema, MCP_IMAGE_KEYS)) ||
          serverTools.imageTools[0] ||
          null;
        if (!tool) continue;
        token?.throwIfAborted();
        try {
          const result = await callMcpGenerateTool(
            this.mcpClient,
            serverTools,
            tool,
            prompt,
            { inputImage: image },
            token,
          );
          if (result.images.length > 0) {
            return {
              images: result.images,
              providerTag: serverTools.server.tag,
              model: tool.name,
            };
          }
        } catch {
          // 单台失败继续下一台
        }
      }
      throw new UserError("MCP 服务器均未返回图片");
    }

    const { providerConfig, model, config } =
      await this.getCurrentProviderConfig("image");
    const { modeConfig } = this.resolveMode(providerConfig, "image", model);

    if (!modeConfig.supportsEdit) {
      throw new UserError("当前提供商未启用图片编辑支持");
    }

    if (!image.data) {
      throw new Error("无法解析图片数据");
    }

    const handler = this.strategyHandlers[modeConfig.strategy]?.image;
    if (!handler) throw new UserError("当前提供商不支持图片编辑");
    const images = await handler({
      providerConfig,
      model,
      config,
      modeConfig,
      prompt,
      image,
      token,
    });
    return { images, providerTag: config.currentImageTag, model };
  }

  async generateVideo(
    prompt: string,
    images: AIContentPart[],
    imageMode: VideoImageMode = "auto",
    token?: AbortToken,
  ): Promise<{ videos: AIVideo[]; providerTag: string; model: string }> {
    // MCP 路由
    const mcp = await this.resolveMcpServers(token);
    if (mcp) {
      const configManager = await this.getConfigManager();
      const config = configManager.getConfig();
      const inputImage = await resolveImagePart(images, this.httpClient, token);
      for (const serverTools of mcp.indexed) {
        const tool = serverTools.videoTools[0] || null;
        if (!tool) continue;
        token?.throwIfAborted();
        try {
          const result = await callMcpGenerateTool(
            this.mcpClient,
            serverTools,
            tool,
            prompt,
            {
              inputImage: inputImage || undefined,
              duration: config.videoDuration,
            },
            token,
          );
          if (result.videos.length > 0) {
            return {
              videos: result.videos,
              providerTag: serverTools.server.tag,
              model: tool.name,
            };
          }
        } catch {
          // 单台失败继续下一台
        }
      }
      throw new UserError("MCP 服务器均未返回视频");
    }

    const { providerConfig, model, config } =
      await this.getCurrentProviderConfig("video");
    const { modeConfig } = this.resolveMode(providerConfig, "video", model);
    const handler = this.strategyHandlers[modeConfig.strategy]?.video;
    if (!handler) throw new UserError("当前提供商不支持视频生成");
    const videos = await handler({
      providerConfig,
      model,
      config,
      modeConfig,
      prompt,
      images,
      imageMode,
      token,
    });
    return { videos, providerTag: config.currentVideoTag, model };
  }
}

abstract class BaseFeatureHandler implements FeatureHandler {
  abstract readonly name: string;
  abstract readonly command: string;
  abstract readonly description: string;
  abstract execute(
    msg: Api.Message,
    args: string[],
    prefixes: string[],
  ): Promise<void>;

  protected configManagerPromise: Promise<ConfigManager>;

  constructor(configManagerPromise: Promise<ConfigManager>) {
    this.configManagerPromise = configManagerPromise;
  }

  protected async getConfigManager(): Promise<ConfigManager> {
    return await this.configManagerPromise;
  }

  protected async getConfig(): Promise<DB> {
    const configManager = await this.getConfigManager();
    return configManager.getConfig();
  }

  protected async editMessage(
    msg: Api.Message,
    text: string,
    parseMode: string = "html",
  ): Promise<void> {
    await MessageSender.sendOrEdit(msg, text, { parseMode });
  }

  /** on/off 子命令通用处理: 无参数查询状态, on/off 设置并回复 */
  protected async handleBooleanToggle(
    msg: Api.Message,
    args: string[],
    state: boolean,
    apply: (cfg: DB, enabled: boolean) => void,
    label: string,
  ): Promise<void> {
    const arg = args[2]?.toLowerCase();
    if (!arg) {
      await this.editMessage(
        msg,
        `${label}\n\n📄 当前状态: ${state ? "开启" : "关闭"}`,
      );
      return;
    }
    requireUser(arg === "on" || arg === "off", "参数必须是 on 或 off");
    const enabled = arg === "on";
    const configManager = await this.getConfigManager();
    await configManager.updateConfig((cfg) => apply(cfg, enabled));
    const shortLabel = label.replace(/<[^>]+>/g, "").replace(/状态:$/, "");
    await this.editMessage(msg, `✅ ${shortLabel}已${enabled ? "开启" : "关闭"}`);
  }
}

class ConfigFeature extends BaseFeatureHandler {
  readonly name = "配置管理";
  readonly command = "config";
  readonly description = "管理 API 配置";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>⚙️ API 配置</b>\n\n` +
          `• <code>${prefixes[0]}ai config</code> - 配置列表\n` +
          `• <code>${prefixes[0]}ai config add tag url key [type]</code> - 添加\n` +
          `• <code>${prefixes[0]}ai config del tag</code> - 删除\n` +
          `• <code>${prefixes[0]}ai config type tag &lt;type&gt;</code> - 类型 (不填按 URL 自动识别)\n` +
          `• <code>${prefixes[0]}ai config stream tag on|off</code> - 流式传输\n` +
          `• <code>${prefixes[0]}ai config responses tag on|off</code> - Responses 模式\n` +
          `• type: <code>${PROVIDER_TYPE_OPTIONS}</code>`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      const list =
        Object.values(config.configs)
          .map(
            (c) =>
              `🏷️ <code>${c.tag}</code> - ${c.url}\n🧩 Type: <code>${formatProviderTypeLabel(c)}</code>\n🌊 Stream: <code>${c.stream ? "on" : "off"}</code>\n🧠 Responses(chat/search): <code>${c.responses ? "on" : "off"}</code>`,
          )
          .join("\n") || "暂无配置";
      await this.editMessage(
        msg,
        `📋 <b>API 配置列表:</b>\n\n⚙️ 配置:\n${list}`,
      );
      return;
    }

    const action = args[1].toLowerCase();
    if (action === "add") {
      requireUser(args.length >= 5, "参数格式错误");
      await this.addConfig(msg, args, configManager);
      return;
    }
    if (action === "del") {
      requireUser(args.length >= 3, "参数格式错误");
      await this.deleteConfig(msg, args, configManager);
      return;
    }
    if (action === "stream") {
      requireUser(args.length >= 4, "参数不足");
      await this.setStream(msg, args, configManager);
      return;
    }
    if (action === "responses") {
      requireUser(args.length >= 4, "参数不足");
      await this.setResponses(msg, args, configManager);
      return;
    }
    if (action === "type") {
      requireUser(args.length >= 4, "参数不足");
      await this.setProviderType(msg, args, configManager);
      return;
    }
    throw new UserError("参数格式错误");
  }

  private parseProviderType(value: string): ProviderType {
    const providerType = normalizeProviderType(value);
    requireUser(!!providerType, `type 必须是 ${PROVIDER_TYPE_OPTIONS}`);
    if (!providerType) throw new UserError("无效的 provider type");
    return providerType;
  }

  private parseAddConfigArgs(args: string[]): {
    tag: string;
    url: string;
    key: string;
    type?: ProviderType;
  } {
    const rawArgs = args.slice(2);
    let urlIndex = -1;
    for (let i = rawArgs.length - 2; i >= 1; i--) {
      const trailingCount = rawArgs.length - i - 1;
      if (trailingCount > 2) continue;
      if (!isHttpUrl(rawArgs[i])) continue;
      urlIndex = i;
      break;
    }

    requireUser(urlIndex > 0, "参数格式错误");

    const tag = rawArgs.slice(0, urlIndex).join(" ").trim();
    const url = rawArgs[urlIndex];
    const tail = rawArgs.slice(urlIndex + 1);
    requireUser(
      !!tag && (tail.length === 1 || tail.length === 2),
      "参数格式错误",
    );

    return {
      tag,
      url,
      key: tail[0],
      type: tail[1] ? this.parseProviderType(tail[1]) : undefined,
    };
  }

  private async addConfig(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    requireUser(
      !!(msg as any).savedPeerId,
      "出于安全考虑，禁止在公开场景添加/修改 API 密钥",
    );
    const { tag, url, key, type } = this.parseAddConfigArgs(args);

    requireUser(!!key.trim(), "API 密钥不能为空");
    requireUser(key.length >= 10, "API 密钥长度过短");

    await configManager.updateConfig((cfg) => {
      cfg.configs[tag] = {
        tag,
        url,
        key,
        type,
        stream: false,
        responses: false,
      };
    });

    await this.editMessage(
      msg,
      "✅ API 配置已添加:\n\n" +
        `🏷️ 标签: <code>${tag}</code>\n` +
        `🔗 地址: <code>${url}</code>\n` +
        `🧩 Type: <code>${formatProviderTypeLabel({ url, type })}</code>\n` +
        `🔑 密钥: <code>${key.slice(0, 4)}****${key.slice(-4)}</code>\n` +
        `🌊 Stream: <code>off</code>\n` +
        `🧠 Responses(chat/search): <code>off</code>`,
    );
  }

  private async setStream(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const state = args[args.length - 1]?.toLowerCase();
    const tag = args.slice(2, -1).join(" ").trim();
    const config = configManager.getConfig();

    requireUser(!!tag, "参数格式错误");
    requireUser(state === "on" || state === "off", "参数必须是 on 或 off");
    requireUser(!!config.configs[tag], "配置不存在");

    const enabled = state === "on";
    await configManager.updateConfig((cfg) => {
      cfg.configs[tag].stream = enabled;
    });

    await this.editMessage(
      msg,
      `✅ 已将配置 <code>${tag}</code> 的 Stream 设置为 <code>${enabled ? "on" : "off"}</code>`,
    );
  }

  private async setResponses(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const state = args[args.length - 1]?.toLowerCase();
    const tag = args.slice(2, -1).join(" ").trim();
    const config = configManager.getConfig();

    requireUser(!!tag, "参数格式错误");
    requireUser(state === "on" || state === "off", "参数必须是 on 或 off");
    requireUser(!!config.configs[tag], "配置不存在");

    const enabled = state === "on";
    await configManager.updateConfig((cfg) => {
      cfg.configs[tag].responses = enabled;
    });

    await this.editMessage(
      msg,
      `✅ 已将配置 <code>${tag}</code> 的 Responses(chat/search) 模式设置为 <code>${enabled ? "on" : "off"}</code>`,
    );
  }

  private async setProviderType(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const type = this.parseProviderType(args[args.length - 1] || "");
    const tag = args.slice(2, -1).join(" ").trim();
    const config = configManager.getConfig();

    requireUser(!!tag, "参数格式错误");
    requireUser(!!config.configs[tag], "配置不存在");

    await configManager.updateConfig((cfg) => {
      cfg.configs[tag].type = type;
    });

    await this.editMessage(
      msg,
      `✅ 已将配置 <code>${tag}</code> 的 Type 设置为 <code>${type}</code>`,
    );
  }

  private async deleteConfig(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const delTag = args[2];
    const config = configManager.getConfig();

    requireUser(!!config.configs[delTag], "配置不存在");

    await configManager.updateConfig((cfg) => {
      delete cfg.configs[delTag];
      if (cfg.currentChatTag === delTag) {
        cfg.currentChatTag = "";
        cfg.currentChatModel = "";
      }
      if (cfg.currentSearchTag === delTag) {
        cfg.currentSearchTag = "";
        cfg.currentSearchModel = "";
      }
      if (cfg.currentImageTag === delTag) {
        cfg.currentImageTag = "";
        cfg.currentImageModel = "";
      }
      if (cfg.currentVideoTag === delTag) {
        cfg.currentVideoTag = "";
        cfg.currentVideoModel = "";
      }
    });

    await this.editMessage(msg, `✅ 已删除配置: ${delTag}`);
  }
}

class ModelFeature extends BaseFeatureHandler {
  readonly name = "模型管理";
  readonly command = "model";
  readonly description = "设置 AI 模型";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>🧠 模型设置</b>\n\n` +
          `• <code>${prefixes[0]}ai model</code> - 当前四模式模型\n` +
          `• <code>${prefixes[0]}ai model chat|search|image|video tag &lt;model-path&gt;</code>\n\n` +
          `💡 模型路径以服务端实际列表为准 (如 <code>gpt-image-2</code> / <code>gemini-3.1-flash-image</code> / <code>seedance-1.0-pro</code>)`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      await this.editMessage(
        msg,
        `🤖 <b>当前 AI 配置:</b>\n\n` +
          `💬 chat 配置: <code>${config.currentChatTag || "未设置"}</code>\n` +
          `🧠 chat 模型: <code>${config.currentChatModel || "未设置"}</code>\n` +
          `🔎 search 配置: <code>${config.currentSearchTag || "未设置"}</code>\n` +
          `📚 search 模型: <code>${config.currentSearchModel || "未设置"}</code>\n` +
          `🖼️ image 配置: <code>${config.currentImageTag || "未设置"}</code>\n` +
          `🎨 image 模型: <code>${config.currentImageModel || "未设置"}</code>\n` +
          `🎬 video 配置: <code>${config.currentVideoTag || "未设置"}</code>\n` +
          `📹 video 模型: <code>${config.currentVideoModel || "未设置"}</code>`,
      );
      return;
    }

    const mode = args[1]?.toLowerCase();
    requireUser(
      mode === "chat" ||
        mode === "search" ||
        mode === "image" ||
        mode === "video",
      "参数格式错误",
    );
    requireUser(args.length >= 4, "参数不足");

    const model = args[args.length - 1];
    const tag = args.slice(2, -1).join(" ").trim();
    requireUser(!!config.configs[tag], `配置标签 "${tag}" 不存在`);

    await configManager.updateConfig((cfg) => {
      if (mode === "chat") {
        cfg.currentChatTag = tag;
        cfg.currentChatModel = model;
      } else if (mode === "search") {
        cfg.currentSearchTag = tag;
        cfg.currentSearchModel = model;
      } else if (mode === "video") {
        cfg.currentVideoTag = tag;
        cfg.currentVideoModel = model;
      } else {
        cfg.currentImageTag = tag;
        cfg.currentImageModel = model;
      }
    });

    const modeLabel =
      mode === "chat"
        ? "chat 模型"
        : mode === "search"
          ? "search 模型"
          : mode === "image"
            ? "image 模型"
            : "video 模型";
    await this.editMessage(
      msg,
      `✅ ${modeLabel} 已切换到:\n\n🏷️ 配置: <code>${tag}</code>\n🧠 模型: <code>${model}</code>`,
    );
  }
}

class PromptFeature extends BaseFeatureHandler {
  readonly name = "提示词管理";
  readonly command = "prompt";
  readonly description = "管理提示词";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>✍️ 系统提示词</b>\n\n` +
          `• <code>${prefixes[0]}ai prompt</code> - 查看当前提示词\n` +
          `• <code>${prefixes[0]}ai prompt set &lt;内容&gt;</code> - 设置 (chat/搜索回答前附加的人设或指令)\n` +
          `• <code>${prefixes[0]}ai prompt del</code> - 删除`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      await this.editMessage(
        msg,
        `💭 <b>当前提示词:</b>\n\n📝 内容: <code>${config.prompt || "未设置"}</code>`,
      );
      return;
    }

    const action = args[1].toLowerCase();
    if (action === "set") {
      requireUser(args.length >= 3, "参数格式错误");
      await configManager.updateConfig((cfg) => {
        cfg.prompt = args.slice(2).join(" ");
      });
      await this.editMessage(
        msg,
        `✅ 提示词已设置:\n\n<code>${args.slice(2).join(" ")}</code>`,
      );
      return;
    }

    if (action === "del") {
      await configManager.updateConfig((cfg) => {
        cfg.prompt = "";
      });
      await this.editMessage(msg, "✅ 提示词已删除");
      return;
    }

    throw new UserError("参数格式错误");
  }
}

class CollapseFeature extends BaseFeatureHandler {
  readonly name = "折叠设置";
  readonly command = "collapse";
  readonly description = "设置消息折叠";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      await this.editMessage(
        msg,
        `📖 <b>消息折叠状态:</b>\n\n📄 当前状态: ${config.collapse ? "开启" : "关闭"}`,
      );
      return;
    }

    const state = args[1].toLowerCase();
    requireUser(state === "on" || state === "off", "参数必须是 on 或 off");

    await configManager.updateConfig((cfg) => {
      cfg.collapse = state === "on";
    });

    await this.editMessage(
      msg,
      `✅ 引用折叠已${state === "on" ? "开启" : "关闭"}`,
    );
  }
}

class TelegraphFeature extends BaseFeatureHandler {
  readonly name = "Telegraph 管理";
  readonly command = "telegraph";
  readonly description = "管理 Telegraph";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>📰 Telegraph 长文</b>\n\n` +
          `• <code>${prefixes[0]}ai telegraph</code> - 状态与记录\n` +
          `• <code>${prefixes[0]}ai telegraph on|off</code> - 超长回答自动发布为 Telegraph 页面\n` +
          `• <code>${prefixes[0]}ai telegraph limit n</code> - 记录容量\n` +
          `• <code>${prefixes[0]}ai telegraph del 序号|all</code> - 删除记录`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      await this.showTelegraphStatus(msg, config);
      return;
    }

    const action = args[1].toLowerCase();
    if (action === "on") {
      await this.enableTelegraph(msg, configManager);
      return;
    }
    if (action === "off") {
      await this.disableTelegraph(msg, configManager);
      return;
    }
    if (action === "limit") {
      requireUser(args.length >= 3, "参数格式错误");
      await this.setTelegraphLimit(msg, args, configManager);
      return;
    }
    if (action === "del") {
      requireUser(args.length >= 3, "参数格式错误");
      await this.deleteTelegraphItem(msg, args, configManager);
      return;
    }
    await this.showTelegraphStatus(msg, config);
  }

  private async showTelegraphStatus(
    msg: Api.Message,
    config: DB,
  ): Promise<void> {
    let status =
      `📰 <b>Telegraph 状态:</b>\n\n` +
      `🌐 当前状态: ${config.telegraph.enabled ? "开启" : "关闭"}\n` +
      `📊 限制数量: <code>${config.telegraph.limit}</code>\n` +
      `📈 记录数量: <code>${config.telegraph.list.length}/${config.telegraph.limit}</code>`;

    if (config.telegraph.list.length > 0) {
      status += "\n\n";
      config.telegraph.list.forEach((item, index) => {
        status += `${index + 1}. <a href="${item.url}">🔗 ${item.title}</a>\n`;
      });
    }

    await this.editMessage(msg, status);
  }

  private async enableTelegraph(
    msg: Api.Message,
    configManager: ConfigManager,
  ): Promise<void> {
    await configManager.updateConfig((cfg) => {
      cfg.telegraph.enabled = true;
    });
    await this.editMessage(msg, "✅ Telegraph 已开启");
  }

  private async disableTelegraph(
    msg: Api.Message,
    configManager: ConfigManager,
  ): Promise<void> {
    await configManager.updateConfig((cfg) => {
      cfg.telegraph.enabled = false;
    });
    await this.editMessage(msg, "✅ Telegraph 已关闭");
  }

  private async setTelegraphLimit(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const limit = parseInt(args[2]);
    requireUser(!isNaN(limit) && limit > 0, "限制数量必须大于 0");

    await configManager.updateConfig((cfg) => {
      cfg.telegraph.limit = limit;
    });

    await this.editMessage(msg, `✅ Telegraph 限制已设置为 ${limit}`);
  }

  private async deleteTelegraphItem(
    msg: Api.Message,
    args: string[],
    configManager: ConfigManager,
  ): Promise<void> {
    const del = args[2];
    const config = configManager.getConfig();

    if (del.toLowerCase() === "all") {
      await configManager.updateConfig((cfg) => {
        cfg.telegraph.list = [];
      });
      await this.editMessage(msg, "✅ 已删除所有记录");
      return;
    }

    const idx = parseInt(del) - 1;
    requireUser(
      !isNaN(idx) && idx >= 0 && idx < config.telegraph.list.length,
      `序号超出范围 (1-${config.telegraph.list.length})`,
    );

    await configManager.updateConfig((cfg) => {
      cfg.telegraph.list.splice(idx, 1);
    });

    await this.editMessage(msg, `✅ 已删除第 ${idx + 1} 项`);
  }
}

class TimeoutFeature extends BaseFeatureHandler {
  readonly name = "超时设置";
  readonly command = "timeout";
  readonly description = "设置请求超时";

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    if (args.length < 2) {
      await this.editMessage(
        msg,
        `⏱️ <b>当前超时设置:</b>\n\n⏰ 超时时间: <code>${config.timeout} 秒</code>`,
      );
      return;
    }

    const timeout = parseInt(args[1]);
    requireUser(
      !isNaN(timeout) && timeout >= 1 && timeout <= 600,
      "超时时间必须在 1 到 600 秒之间",
    );

    await configManager.updateConfig((cfg) => {
      cfg.timeout = timeout;
    });

    await this.editMessage(msg, `✅ 超时时间已设置为 ${timeout} 秒`);
  }
}

class QuestionFeature extends BaseFeatureHandler {
  readonly name = "AI 提问";
  readonly command = "";
  readonly description = "向 AI 提问";

  private aiService: AIService;
  private messageUtils: MessageUtils;
  private activeToken?: AbortToken;

  constructor(
    aiService: AIService,
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
  ) {
    super(configManagerPromise);
    this.aiService = aiService;
    this.messageUtils = new MessageUtils(configManagerPromise, httpClient);
  }

  cancelCurrentOperation(): void {
    if (this.activeToken && !this.activeToken.aborted)
      this.activeToken.abort("操作被取消");
    this.activeToken = undefined;
  }

  private async runQuestion(
    msg: Api.Message,
    question: string,
  ): Promise<void> {
    this.cancelCurrentOperation();

    const token = this.aiService.createAbortToken();
    this.activeToken = token;

    try {
      await this.handleQuestion(msg, question, token);
    } finally {
      this.activeToken = undefined;
      this.aiService.releaseToken(token);
    }
  }

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const question = args.join(" ").trim();
    await this.runQuestion(msg, question);
  }

  async askFromReply(msg: Api.Message): Promise<void> {
    const replyMsg = await safeGetReplyMessage(msg);
    requireUser(!!replyMsg, "至少需要一条提示");
    const question = getMessageText(replyMsg).trim();
    await this.runQuestion(msg, question);
  }

  async handleQuestion(
    msg: Api.Message,
    question: string,
    token?: AbortToken,
  ): Promise<void> {
    const config = await this.getConfig();

    requireAiModeConfig(config, "chat");

    token?.throwIfAborted();

    await sendProcessing(msg, "chat");

    const replyMsg = await safeGetReplyMessage(msg);
    let context = getMessageText(replyMsg);
    const replyToId = replyMsg?.id;
    const imageParts = [
      ...(await getMessageImageParts(replyMsg)),
      ...(await getMessageImageParts(msg)),
    ];

    const normalizedQuestion = question.trim();
    const normalizedContext = context.trim();
    if (
      normalizedQuestion &&
      normalizedContext &&
      normalizedQuestion === normalizedContext
    ) {
      context = "";
    }

    const userText = context
      ? `上下文:\n${context}\n\n问题:\n${question}`
      : question;

    const response = await this.aiService.callAI(userText, imageParts, token);
    const answer = response.text || "AI 回复为空";

    const collapseSafe = config.collapse;
    const htmlAnswer = TelegramFormatter.markdownToHtml(answer, {
      collapseSafe,
    });
    const safeQuestion = htmlEscape(question);
    const formattedAnswer = `Q:\n${safeQuestion}\n\nA:\n${htmlAnswer}`;

    token?.throwIfAborted();

    // chat 工具产出 (MCP) 的媒体: 先发媒体再发答案/或答案后发
    if (response.images.length > 0) {
      await this.messageUtils.sendImages(
        msg,
        response.images,
        question,
        replyToId,
        token,
        { poweredByTag: config.currentChatTag },
      );
    }
    if (response.videos.length > 0) {
      await this.messageUtils.sendVideos(
        msg,
        response.videos,
        question,
        replyToId,
        token,
        { poweredByTag: config.currentChatTag },
      );
    }

    if (config.telegraph.enabled && formattedAnswer.length > 4050) {
      await this.handleLongContentWithTelegraph(
        msg,
        question,
        answer,
        replyToId,
        token,
      );
    } else {
      await this.messageUtils.sendLongMessage(
        msg,
        formattedAnswer,
        replyToId,
        token,
        {
          poweredByTag: config.currentChatTag,
        },
      );
    }
    await deleteMessageOrGroup(msg);
  }

  private async handleLongContentWithTelegraph(
    msg: Api.Message,
    question: string,
    rawAnswer: string,
    replyToId?: number,
    token?: AbortToken,
  ): Promise<void> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();

    const telegraphMarkdown = `**Q:**\n${question}\n\n**A:**\n${rawAnswer}\n`;
    const telegraphResult = await this.messageUtils.createTelegraphPage(
      telegraphMarkdown,
      question,
      token,
    );

    const safeQuestion = htmlEscape(question);
    await MessageSender.sendNew(
      msg,
      formatTelegraphReply(telegraphResult.url, safeQuestion, config, config.currentChatTag),
      { parseMode: "html", linkPreview: false },
      replyToId,
    );

    await configManager.updateConfig((cfg) => {
      cfg.telegraph.list.push(telegraphResult);
      if (cfg.telegraph.list.length > cfg.telegraph.limit)
        cfg.telegraph.list.shift();
    });
  }
}

class SearchFeature extends BaseFeatureHandler {
  readonly name = "联网搜索";
  readonly command = "search";
  readonly description = "使用联网能力搜索并回答";

  private aiService: AIService;
  private messageUtils: MessageUtils;

  constructor(
    aiService: AIService,
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
  ) {
    super(configManagerPromise);
    this.aiService = aiService;
    this.messageUtils = new MessageUtils(configManagerPromise, httpClient);
  }

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const config = await this.getConfig();

    const promptInput = args.slice(1).join(" ").trim();

    const replyMsg = await safeGetReplyMessage(msg);
    requireUser(!!promptInput || !!replyMsg, "至少需要一条提示");

    requireAiModeConfig(config, "search");

    await sendProcessing(msg, "search");

    const replyToId = replyMsg?.id;

    let context = getMessageText(replyMsg);
    const imageParts = [
      ...(await getMessageImageParts(replyMsg)),
      ...(await getMessageImageParts(msg)),
    ];

    const normalizedPrompt = promptInput.trim();
    const normalizedContext = (context || "").trim();

    if (
      normalizedPrompt &&
      normalizedContext &&
      normalizedPrompt === normalizedContext
    ) {
      context = "";
    }

    const userText = context
      ? `上下文:\n${context}\n\n问题:\n${promptInput}`
      : promptInput;

    const token = this.aiService.createAbortToken();
    try {
      const { text, sources } = await this.aiService.callSearch(
        userText,
        imageParts,
        token,
      );

      const sourcesText =
        sources && sources.length > 0
          ? "\n\n<b>🔗 Sources</b>\n" +
            sources
              .slice(0, 8)
              .map((s, i) => {
                const safeUrl = htmlEscape(s.url);
                const safeTitle = htmlEscape(s.title || s.url);
                return `${i + 1}. <a href="${safeUrl}">${safeTitle}</a>`;
              })
              .join("\n")
          : "";

      const collapseSafe = config.collapse;
      const htmlAnswer = TelegramFormatter.markdownToHtml(
        text || "AI 回复为空",
        { collapseSafe },
      );

      const safeQuestion = htmlEscape(promptInput);
      const formatted = `Q:\n${safeQuestion}\n\nA:\n${htmlAnswer}${sourcesText}`;

      if (config.telegraph.enabled && formatted.length > 4050) {
        const telegraphMarkdown =
          `**Q:**\n${promptInput}\n\n**A:**\n${text || "AI 回复为空"}\n\n` +
          (sources && sources.length
            ? `**Sources:**\n` +
              sources
                .slice(0, 20)
                .map((s, i) => `${i + 1}. ${s.title || s.url}\n${s.url}`)
                .join("\n")
            : "");

        const telegraphResult = await this.messageUtils.createTelegraphPage(
          telegraphMarkdown,
          promptInput,
          token,
        );

        await MessageSender.sendNew(
          msg,
          formatTelegraphReply(telegraphResult.url, safeQuestion, config, config.currentSearchTag),
          { parseMode: "html", linkPreview: false },
          replyToId,
        );

        const configManager = await this.getConfigManager();
        await configManager.updateConfig((cfg) => {
          cfg.telegraph.list.push(telegraphResult);
          if (cfg.telegraph.list.length > cfg.telegraph.limit)
            cfg.telegraph.list.shift();
        });
      } else {
        await this.messageUtils.sendLongMessage(
          msg,
          formatted,
          replyToId,
          token,
          {
            poweredByTag: config.currentSearchTag,
          },
        );
      }

      await deleteMessageOrGroup(msg);
    } finally {
      this.aiService.releaseToken(token);
    }
  }
}

/** 发送图片/视频并记录到操作存储 (供回复式 v/r/m 使用) */
const sendAndRecordMedia = async (
  messageUtils: MessageUtils,
  operationStore: OperationStore,
  msg: Api.Message,
  params: {
    kind: "image" | "video";
    media: AIImage[] | AIVideo[];
    prompt: string;
    replyToId?: number;
    token?: AbortToken;
    poweredByTag: string;
    result: { providerTag: string; model: string };
  },
): Promise<void> => {
  const sentMessage =
    params.kind === "image"
      ? await messageUtils.sendImages(
          msg,
          params.media as AIImage[],
          params.prompt,
          params.replyToId,
          params.token,
          { poweredByTag: params.poweredByTag },
        )
      : await messageUtils.sendVideos(
          msg,
          params.media as AIVideo[],
          params.prompt,
          params.replyToId,
          params.token,
          { poweredByTag: params.poweredByTag },
        );
  if (sentMessage) {
    operationStore.set(Number(sentMessage.id), {
      kind: params.kind,
      providerTag: params.result.providerTag,
      model: params.result.model,
      prompt: params.prompt,
      createdAt: Date.now(),
    });
  }
};

class ImageFeature extends BaseFeatureHandler {
  readonly name = "图片生成";
  readonly command = "image";
  readonly description = "生成图片";

  private aiService: AIService;
  private messageUtils: MessageUtils;
  private httpClient: HttpClient;
  private operationStore: OperationStore;

  constructor(
    aiService: AIService,
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
    operationStore: OperationStore,
  ) {
    super(configManagerPromise);
    this.aiService = aiService;
    this.messageUtils = new MessageUtils(configManagerPromise, httpClient);
    this.httpClient = httpClient;
    this.operationStore = operationStore;
  }

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>🖼️ 生图</b>\n\n` +
          `• <code>${prefixes[0]}ai image &lt;提示词&gt;</code> - 生图\n` +
          `• 旗标: <code>--n 4</code> 张数 | <code>--ar 16:9</code> 比例 | <code>--s 2k</code> 尺寸 | <code>--q hd</code> 质量\n` +
          `• <code>${prefixes[0]}ai image 4 提示词</code> - 数字开头 = 张数\n` +
          `• 回复图片 + <code>${prefixes[0]}ai image &lt;要求&gt;</code> - 图生图编辑\n` +
          `• <code>${prefixes[0]}ai image preview on|off</code> - 图片预览`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();
    const replyMsg = await safeGetReplyMessage(msg);
    const replyToId = replyMsg?.id;

    const subCommand = args[1]?.toLowerCase();
    if (subCommand === "preview") {
      await this.handleBooleanToggle(
        msg,
        args,
        config.imagePreview,
        (cfg, enabled) => {
          cfg.imagePreview = enabled;
        },
        "🖼️ <b>图片预览状态:</b>",
      );
      return;
    }

    // 旗标参数解析: --n 张数 / --ar 比例 / --s 尺寸 / --q 质量; 数字开头简写 = 张数
    const parsed = parseImageFlags(args.slice(1));
    const promptInput = parsed.prompt;
    const replyText = getMessageText(replyMsg).trim();
    const replyImageParts = await getMessageImageParts(replyMsg);
    const messageImageParts = await getMessageImageParts(msg);
    const imageParts = [...replyImageParts, ...messageImageParts];

    const hasPrompt = !!promptInput || !!replyText;
    requireUser(hasPrompt, "至少需要一条文字提示");

    requireAiModeConfig(config, "image");

    const token = this.aiService.createAbortToken();
    await sendProcessing(msg, "image");

    try {
      const prompt = mergeReplyPrompt(promptInput, replyText, replyImageParts.length);

      const genOptions = {
        count: parsed.count,
        aspectRatio: parsed.aspectRatio,
        size: parsed.size,
        quality: parsed.quality,
      };

      let result: { images: AIImage[]; providerTag: string; model: string };
      if (imageParts.length > 0) {
        let inputImage = await resolveImagePart(
          imageParts,
          this.httpClient,
          token,
        );
        if (!inputImage?.data) throw new Error("无法解析图片数据");
        if (inputImage.data && inputImage.mimeType !== "image/png") {
          try {
            const pngBuffer = await sharp(inputImage.data).png().toBuffer();
            inputImage = { data: pngBuffer, mimeType: "image/png" };
          } catch {}
        }
        result = await this.aiService.editImage(prompt, inputImage, token);
      } else {
        result = await this.aiService.generateImage(prompt, token, genOptions);
      }
      if (result.images.length === 0) throw new Error("AI 回复为空");

      await sendAndRecordMedia(this.messageUtils, this.operationStore, msg, {
        kind: "image",
        media: result.images,
        prompt,
        replyToId,
        token,
        poweredByTag: config.currentImageTag,
        result,
      });
      await deleteMessageOrGroup(msg);
    } finally {
      this.aiService.releaseToken(token);
    }
  }
}

class VideoFeature extends BaseFeatureHandler {
  readonly name = "视频生成";
  readonly command = "video";
  readonly description = "生成视频";

  private aiService: AIService;
  private messageUtils: MessageUtils;
  private operationStore: OperationStore;

  constructor(
    aiService: AIService,
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
    operationStore: OperationStore,
  ) {
    super(configManagerPromise);
    this.aiService = aiService;
    this.messageUtils = new MessageUtils(configManagerPromise, httpClient);
    this.operationStore = operationStore;
  }

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const prefixes = getPrefixes();
    if (args[1]?.toLowerCase() === "help") {
      await this.editMessage(
        msg,
        `<b>🎬 生视频</b>\n\n` +
          `• <code>${prefixes[0]}ai video &lt;提示词&gt;</code> - 文生/参考图视频\n` +
          `• <code>${prefixes[0]}ai video first &lt;提示词&gt;</code> - 首帧生视频 (回复图片)\n` +
          `• <code>${prefixes[0]}ai video firstlast &lt;提示词&gt;</code> - 首尾帧 (回复两张图)\n` +
          `• <code>${prefixes[0]}ai video audio on|off</code> - 音频轨\n` +
          `• <code>${prefixes[0]}ai video duration &lt;5-20&gt;</code> - 时长 (秒)\n` +
          `• <code>${prefixes[0]}ai video preview on|off</code> - 预览`,
      );
      return;
    }
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();
    const replyMsg = await safeGetReplyMessage(msg);
    const replyToId = replyMsg?.id;

    const subCommand = args[1]?.toLowerCase();
    let imageMode: VideoImageMode = "auto";
    let promptStartIndex = 1;
    if (subCommand === "preview") {
      await this.handleBooleanToggle(
        msg,
        args,
        config.videoPreview,
        (cfg, enabled) => {
          cfg.videoPreview = enabled;
        },
        "🎬 <b>视频预览状态:</b>",
      );
      return;
    }
    if (subCommand === "audio") {
      await this.handleBooleanToggle(
        msg,
        args,
        config.videoAudio,
        (cfg, enabled) => {
          cfg.videoAudio = enabled;
        },
        "🔊 <b>视频音频状态:</b>",
      );
      return;
    }
    if (subCommand === "duration") {
      const duration = parseInt(args[2]);
      if (!args[2]) {
        await this.editMessage(
          msg,
          `⏱️ <b>视频时长:</b>\n\n⏰ 当前时长: <code>${config.videoDuration} 秒</code>`,
        );
        return;
      }
      requireUser(
        !isNaN(duration) && duration >= 5 && duration <= 20,
        "时长必须是 5-20 的整数",
      );
      await configManager.updateConfig((cfg) => {
        cfg.videoDuration = duration;
      });
      await this.editMessage(msg, `✅ 视频时长已设置为 ${duration} 秒`);
      return;
    }
    if (subCommand === "first") {
      imageMode = "first";
      promptStartIndex = 2;
    } else if (subCommand === "firstlast") {
      imageMode = "firstlast";
      promptStartIndex = 2;
    }

    const promptInput = args.slice(promptStartIndex).join(" ").trim();
    const replyText = getMessageText(replyMsg).trim();

    const replyImageParts = await getMessageImageParts(replyMsg);
    const messageImageParts = await getMessageImageParts(msg);

    const finalPrompt = mergeReplyPrompt(promptInput, replyText, replyImageParts.length);

    const allImageParts = [...replyImageParts, ...messageImageParts];
    const hasPrompt = !!finalPrompt.trim();

    requireUser(hasPrompt || allImageParts.length > 0, "至少需要一条提示");

    requireAiModeConfig(config, "video");

    const token = this.aiService.createAbortToken();
    await sendProcessing(msg, "video");

    try {
      let imageParts = allImageParts;

      if (imageMode === "firstlast" && allImageParts.length < 2) {
        if (allImageParts.length === 1) {
          imageMode = "first";
        } else if (hasPrompt) {
          imageMode = "auto";
          imageParts = [];
        }
      }

      if (imageMode === "first" && allImageParts.length < 1) {
        if (hasPrompt) {
          imageMode = "auto";
          imageParts = [];
        }
      }
      if (imageMode === "first") {
        imageParts = allImageParts.slice(0, 1);
      } else if (imageMode === "firstlast") {
        imageParts = allImageParts.slice(0, 2);
      } else if (allImageParts.length > 0) {
        imageMode = "reference";
        imageParts = allImageParts.slice(0, 4);
      }

      const result = await this.aiService.generateVideo(
        finalPrompt,
        imageParts,
        imageMode,
        token,
      );
      if (result.videos.length === 0) throw new Error("AI 回复为空");
      await sendAndRecordMedia(this.messageUtils, this.operationStore, msg, {
        kind: "video",
        media: result.videos,
        prompt: finalPrompt,
        replyToId,
        token,
        poweredByTag: result.providerTag,
        result,
      });
      await deleteMessageOrGroup(msg);
    } finally {
      this.aiService.releaseToken(token);
    }
  }
}

// MCP 服务器管理: .ai mcp 状态/add/del/on/off/tools/help
class McpFeature extends BaseFeatureHandler {
  readonly name = "MCP 服务器管理";
  readonly command = "mcp";
  readonly description = "管理 MCP 服务器 (生图/生视频/chat 工具)";

  private mcpClient: McpClient;

  constructor(
    configManagerPromise: Promise<ConfigManager>,
    mcpClient: McpClient,
  ) {
    super(configManagerPromise);
    this.mcpClient = mcpClient;
  }

  private maskKey(key: string): string {
    if (!key) return "";
    return key.length <= 8 ? "***" : `${key.slice(0, 4)}****${key.slice(-4)}`;
  }

  private serverLine(server: McpServerConfig): string {
    return `🔌 <code>${htmlEscape(server.tag)}</code>\n   ${htmlEscape(server.url)}\n   🔑 ${this.maskKey(server.key)}`;
  }

  async execute(
    msg: Api.Message,
    args: string[],
    _prefixes: string[],
  ): Promise<void> {
    const configManager = await this.getConfigManager();
    const config = configManager.getConfig();
    const prefixes = getPrefixes();
    const mcp = config.mcp;

    if (args.length < 2) {
      // 状态展示
      const servers = Object.values(mcp.servers);
      let text =
        `🔌 <b>MCP 服务器状态:</b>\n\n` +
        `⚡ 总开关: ${mcp.enabled ? "✅ 开启" : "❌ 关闭"}\n`;
      if (servers.length > 0) {
        text += `\n📋 服务器 (${servers.length}):\n`;
        text += servers.map((s) => this.serverLine(s)).join("\n\n");
      } else {
        text += `\n暂无服务器。添加: <code>${prefixes[0]}ai mcp add tag url key</code>`;
      }
      text += `\n\n开启后: .ai image 遍历全部服务器生成; .ai 对话中模型可调用生图工具; .ai video 走生视频工具`;
      await this.editMessage(msg, text);
      return;
    }

    const action = args[1].toLowerCase();

    if (action === "add") {
      requireUser(
        !!(msg as any).savedPeerId,
        "出于安全考虑，禁止在公开场景添加/修改 API 密钥",
      );
      requireUser(args.length >= 5, "参数格式错误");
      const tag = args[2];
      const url = args[3];
      const key = args[4];
      requireUser(!!tag && !!url && !!key, "参数格式错误");
      requireUser(isHttpUrl(url), "url 必须是 http(s) 地址");
      requireUser(key.length >= 4, "API 密钥长度过短");

      await configManager.updateConfig((cfg) => {
        cfg.mcp.servers[tag] = { tag, url, key };
      });

      await this.editMessage(
        msg,
        `✅ MCP 服务器已添加:\n\n` +
          `🏷️ 标签: <code>${htmlEscape(tag)}</code>\n` +
          `🔗 地址: <code>${htmlEscape(url)}</code>\n` +
          `🔑 密钥: <code>${this.maskKey(key)}</code>\n\n` +
          `💡 可用 <code>${prefixes[0]}ai mcp tools ${htmlEscape(tag)}</code> 查看工具列表`,
      );
      return;
    }

    if (action === "del") {
      const tag = args[2];
      requireUser(!!tag, "参数格式错误");
      requireUser(!!mcp.servers[tag], "配置不存在");
      await configManager.updateConfig((cfg) => {
        delete cfg.mcp.servers[tag];
      });
      await this.editMessage(msg, `✅ 已删除 MCP 服务器: ${htmlEscape(tag)}`);
      return;
    }

    if (action === "on" || action === "off") {
      const enabled = action === "on";
      if (enabled) {
        requireUser(
          Object.keys(mcp.servers).length > 0,
          "还没有添加 MCP 服务器",
        );
      }
      await configManager.updateConfig((cfg) => {
        cfg.mcp.enabled = enabled;
      });
      await this.editMessage(
        msg,
        enabled
          ? `✅ MCP 已开启 (${Object.keys(mcp.servers).length} 台服务器全部参与)\n.ai image/video/chat 优先走 MCP, .ai mcp off 后回落普通 API`
          : "❌ MCP 已关闭, 生图/生视频/chat 回落普通 API",
      );
      return;
    }

    if (action === "tools") {
      const tag = args[2];
      requireUser(!!tag, "参数格式错误");
      const server = mcp.servers[tag];
      requireUser(!!server, `配置不存在: ${htmlEscape(tag)}`);
      await this.editMessage(msg, `🔍 正在获取 <code>${htmlEscape(tag)}</code> 的工具列表...`);
      const tools = await this.mcpClient.listTools(server, undefined, true);
      if (tools.length === 0) {
        await this.editMessage(
          msg,
          `🔍 <code>${htmlEscape(tag)}</code>: 服务器未暴露任何工具`,
        );
        return;
      }
      // 标注工具归类: 🖼️ 生图 / 🎬 生视频 / 📡 异步结果查询 / ❓ 其他
      const indexed = indexMcpServerTools(server, tools);
      const classify = (name: string): string => {
        if (indexed.resultTool?.name === name) return "📡";
        if (indexed.imageTools.some((t) => t.name === name)) return "🖼️";
        if (indexed.videoTools.some((t) => t.name === name)) return "🎬";
        return "❓";
      };
      const lines = tools.map((t, i) => {
        const desc = (t.description || "").replace(/\s+/g, " ").slice(0, 80);
        return `${classify(t.name)} ${i + 1}. <code>${htmlEscape(t.name)}</code>${desc ? `\n   ${htmlEscape(desc)}` : ""}`;
      });
      let text = `🔍 <b>${htmlEscape(tag)} 工具列表</b> (${tools.length}):\n\n${lines.join("\n")}`;
      if (text.length > 3800) text = text.slice(0, 3800) + "…";
      await this.editMessage(msg, text);
      return;
    }

    if (action === "help" || action === "h") {
      await this.editMessage(
        msg,
        `<b>MCP 用法:</b>\n\n` +
          `<code>${prefixes[0]}ai mcp add tag url key</code> - 添加服务器\n` +
          `<code>${prefixes[0]}ai mcp del tag</code> - 删除\n` +
          `<code>${prefixes[0]}ai mcp on|off</code> - 总开关\n` +
          `<code>${prefixes[0]}ai mcp tools tag</code> - 查看工具列表 (标注归类)\n\n` +
          `一台服务器可同时提供生图/生视频/结果查询工具。\n` +
          `开启后 .ai image 遍历全部已添加服务器; ` +
          `.ai 对话中模型可自动调用生图工具 (生视频仅限 .ai video 命令); ` +
          `生成类工具返回任务 id 时自动轮询 result 工具直到产出媒体`,
      );
      return;
    }

    throw new UserError(
      `未知操作 ${htmlEscape(action)}\n使用 ${prefixes[0]}ai mcp help 查看帮助`,
    );
  }
}

class MediaOpFeature extends BaseFeatureHandler {
  readonly name = "生成结果操作";
  readonly command = ""; // 通过 v/r/m 别名在 cmdHandlers 中路由
  readonly description = "回复生成结果进行变体/重生成/追加";

  private aiService: AIService;
  private messageUtils: MessageUtils;
  private operationStore: OperationStore;

  constructor(
    aiService: AIService,
    configManagerPromise: Promise<ConfigManager>,
    httpClient: HttpClient,
    operationStore: OperationStore,
  ) {
    super(configManagerPromise);
    this.aiService = aiService;
    this.messageUtils = new MessageUtils(configManagerPromise, httpClient);
    this.operationStore = operationStore;
  }

  private async rerunAsImage(
    msg: Api.Message,
    prompt: string,
  ): Promise<void> {
    const token = this.aiService.createAbortToken();
    await sendProcessing(msg, "image");
    try {
      const result = await this.aiService.generateImage(prompt, token);
      if (result.images.length === 0) throw new Error("AI 回复为空");
      await sendAndRecordMedia(this.messageUtils, this.operationStore, msg, {
        kind: "image",
        media: result.images,
        prompt,
        token,
        poweredByTag: result.providerTag,
        result,
      });
    } finally {
      this.aiService.releaseToken(token);
    }
  }

  private async rerunAsVideo(
    msg: Api.Message,
    prompt: string,
  ): Promise<void> {
    const token = this.aiService.createAbortToken();
    await sendProcessing(msg, "video");
    try {
      const result = await this.aiService.generateVideo(prompt, [], "auto", token);
      if (result.videos.length === 0) throw new Error("AI 回复为空");
      await sendAndRecordMedia(this.messageUtils, this.operationStore, msg, {
        kind: "video",
        media: result.videos,
        prompt,
        token,
        poweredByTag: result.providerTag,
        result,
      });
    } finally {
      this.aiService.releaseToken(token);
    }
  }

  async handle(
    msg: Api.Message,
    action: string,
    args: string[],
    prefixes: string[],
  ): Promise<void> {
    const replyMsg = await safeGetReplyMessage(msg);
    requireUser(!!replyMsg, "请回复一条生成结果消息");

    const op = this.operationStore.get(Number(replyMsg.id));
    if (!op) {
      throw new UserError(
        "回复的消息不是本插件生成的结果,或操作记录已过期 (6 小时)",
      );
    }

    if (action === "v") {
      // 变体: 原提示词 + 变体指令
      const extra = args.join(" ").trim();
      const prompt = extra
        ? `${op.prompt}\n\n变化要求: ${extra}`
        : `${op.prompt}\n\n生成一个新的变体,与之前不同`;
      if (op.kind === "image") await this.rerunAsImage(msg, prompt);
      else await this.rerunAsVideo(msg, prompt);
      await deleteMessageOrGroup(msg);
      return;
    }

    if (action === "r") {
      // 重生成: 原样重跑
      if (op.kind === "image") await this.rerunAsImage(msg, op.prompt);
      else await this.rerunAsVideo(msg, op.prompt);
      await deleteMessageOrGroup(msg);
      return;
    }

    if (action === "m") {
      // 追加: 在原提示词基础上追加新要求 (仅图片)
      requireUser(op.kind === "image", "视频暂不支持追加操作");
      const extra = args.join(" ").trim();
      requireUser(!!extra, "需要附加提示词,如 .ai m 换成夜景");
      const prompt = `${op.prompt}\n\n修改要求: ${extra}`;
      await this.rerunAsImage(msg, prompt);
      await deleteMessageOrGroup(msg);
      return;
    }

    throw new UserError(
      `未知操作 ${action}\n可用: ${prefixes[0]}ai v [变化描述] | ${prefixes[0]}ai r | ${prefixes[0]}ai m <修改要求>`,
    );
  }

  async execute(): Promise<void> {
    // 不直接注册为子命令,由 AIPlugin.cmdHandlers 路由 v/r/m
  }
}

class AIPlugin extends Plugin {
  name = "ai";

  private cleanedUp = false;

  private aiService: AIService;
  private httpClient: HttpClient;
  private mcpClient: McpClient;
  private featureRegistry: FeatureRegistry;
  private questionFeature: QuestionFeature;
  private mediaOpFeature: MediaOpFeature;
  private configManagerPromise: Promise<ConfigManager>;
  private operationStore = new OperationStore();

  constructor() {
    super();
    this.configManagerPromise = ConfigManager.getInstance();
    this.httpClient = new HttpClient(this.configManagerPromise);
    this.mcpClient = new McpClient(this.httpClient);
    this.aiService = new AIService(
      this.configManagerPromise,
      this.httpClient,
      this.mcpClient,
    );
    this.featureRegistry = new FeatureRegistry();
    this.questionFeature = new QuestionFeature(
      this.aiService,
      this.configManagerPromise,
      this.httpClient,
    );
    this.mediaOpFeature = new MediaOpFeature(
      this.aiService,
      this.configManagerPromise,
      this.httpClient,
      this.operationStore,
    );
    this.registerFeatures();
  }

  private getMainPrefix(): string {
    const prefixes = getPrefixes();
    return prefixes[0] || "";
  }

  private registerFeatures(): void {
    this.featureRegistry.register(new ConfigFeature(this.configManagerPromise));
    this.featureRegistry.register(new ModelFeature(this.configManagerPromise));
    this.featureRegistry.register(new PromptFeature(this.configManagerPromise));
    this.featureRegistry.register(new McpFeature(this.configManagerPromise, this.mcpClient));
    this.featureRegistry.register(
      new CollapseFeature(this.configManagerPromise),
    );
    this.featureRegistry.register(
      new TelegraphFeature(this.configManagerPromise),
    );
    this.featureRegistry.register(
      new TimeoutFeature(this.configManagerPromise),
    );
    this.featureRegistry.register(
      new SearchFeature(
        this.aiService,
        this.configManagerPromise,
        this.httpClient,
      ),
    );
    this.featureRegistry.register(
      new ImageFeature(
        this.aiService,
        this.configManagerPromise,
        this.httpClient,
        this.operationStore,
      ),
    );
    this.featureRegistry.register(
      new VideoFeature(
        this.aiService,
        this.configManagerPromise,
        this.httpClient,
        this.operationStore,
      ),
    );
  }

  description = async (): Promise<string> => {
    const mainPrefix = this.getMainPrefix();
    const p = mainPrefix;
    const config = (await this.configManagerPromise).getConfig();

    const baseDescription = `<b>🤖 智能 AI 助手</b>

💬 <code>${p}ai &lt;问题&gt;</code> - 提问 (可回复消息/图片作上下文)
🔎 <code>${p}ai search &lt;问题&gt;</code> - 联网搜索
🖼️ 生图 → <code>${p}ai image help</code>
🎬 生视频 → <code>${p}ai video help</code>
🔁 回复生成结果: <code>${p}ai v [描述]</code> 变体 | <code>${p}ai r</code> 重生成 | <code>${p}ai m &lt;要求&gt;</code> 修改
🔌 MCP 服务器 → <code>${p}ai mcp help</code>
⚙️ API 配置 → <code>${p}ai config help</code>
🧠 模型设置 → <code>${p}ai model help</code>
✍️ 系统提示词 → <code>${p}ai prompt help</code>
📰 Telegraph → <code>${p}ai telegraph help</code>
🧩 <code>${p}ai collapse on|off</code> - 消息折叠
⏱️ <code>${p}ai timeout 秒</code> - 请求超时 (10-600)

📌 多数设置命令不带参数可查询当前状态; 各模块详细用法见对应 help`;
    if (!config.collapse) return baseDescription;
    return `<blockquote expandable>${baseDescription}</blockquote>`;
  };

  cmdHandlers: Record<
    string,
    (msg: Api.Message, trigger?: Api.Message) => Promise<void>
  > = {
    ai: async (msg: Api.Message, trigger?: Api.Message) => {
      try {
        const prefixes = getPrefixes();
        const args = getMessageText(msg).trim().split(/\s+/).slice(1);

        if (args.length === 0) {
          await this.questionFeature.askFromReply(msg);
          return;
        }

        const sub = args[0].toLowerCase();
        if (sub === "help" || sub === "?") {
          const description = await this.description();
          await MessageSender.sendOrEdit(trigger || msg, description, {
            parseMode: "html",
          });
          return;
        }
        // 回复式操作: 回复生成结果发 v / r / m
        if (sub === "v" || sub === "r" || sub === "m") {
          await this.mediaOpFeature.handle(msg, sub, args.slice(1), prefixes);
          return;
        }
        const handler = this.featureRegistry.getHandler(sub);

        if (handler) await handler.execute(msg, args, prefixes);
        else await this.questionFeature.execute(msg, args, prefixes);
      } catch (error: any) {
        await sendErrorMessage(msg, error, trigger);
      }
    },
  };

  async cleanup(): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    this.cleanedUp = true;

    this.questionFeature.cancelCurrentOperation();
    await this.aiService.destroy();
    this.httpClient.destroy();
    const configManager = await this.configManagerPromise;
    await configManager.destroy();
  }

  // Panel Settings Adapter
  panelAdapter: PanelSettingsAdapter = {
    id: "ai",
    title: "ai",
    description: "AI 对话配置：提供商、超时、折叠",
    category: "插件配置",
    icon: "🧠",
    getSchema: (): PanelSettingField[] => [
      {
        key: "currentChatTag",
        label: "当前聊天Tag",
        type: "string",
        description: "聊天服务的提供商标签"
      },
      {
        key: "currentChatModel",
        label: "当前聊天模型",
        type: "string",
        description: "聊天使用的模型名称"
      },
      {
        key: "currentSearchTag",
        label: "当前搜索Tag",
        type: "string",
        description: "搜索服务的提供商标签"
      },
      {
        key: "currentSearchModel",
        label: "当前搜索模型",
        type: "string",
        description: "搜索使用的模型名称"
      },
      {
        key: "currentImageTag",
        label: "当前图片Tag",
        type: "string",
        description: "图片生成服务的提供商标签"
      },
      {
        key: "currentImageModel",
        label: "当前图片模型",
        type: "string",
        description: "图片生成使用的模型名称"
      },
      {
        key: "currentVideoTag",
        label: "当前视频Tag",
        type: "string",
        description: "视频生成服务的提供商标签"
      },
      {
        key: "currentVideoModel",
        label: "当前视频模型",
        type: "string",
        description: "视频生成使用的模型名称"
      },
      {
        key: "imagePreview",
        label: "图片预览",
        type: "boolean",
        description: "是否在聊天中显示图片预览"
      },
      {
        key: "videoPreview",
        label: "视频预览",
        type: "boolean",
        description: "是否在聊天中显示视频预览"
      },
      {
        key: "videoAudio",
        label: "视频音频",
        type: "boolean",
        description: "是否保留视频的音频轨道"
      },
      {
        key: "videoDuration",
        label: "视频时长 (秒)",
        type: "number",
        min: 5,
        max: 20,
        default: 5,
        description: "生成视频的时长"
      },
      {
        key: "prompt",
        label: "系统提示词",
        type: "textarea",
        description: "AI 对话的系统提示词"
      },
      {
        key: "collapse",
        label: "折叠输出",
        type: "boolean",
        description: "启用后输出内容折叠显示"
      },
      {
        key: "timeout",
        label: "超时 (秒)",
        type: "number",
        min: 10,
        max: 600,
        default: 30,
        description: "AI 请求超时时间 (生图/生视频不受此限制)"
      },
      {
        key: "telegraphToken",
        label: "Telegraph Token",
        type: "password",
        secret: true,
        description: "Telegraph 访问令牌，用于创建长文页面"
      },
      {
        key: "telegraph.enabled",
        label: "Telegraph 发布",
        type: "boolean",
        description: "超过长度时自动发布到 Telegraph"
      },
      {
        key: "telegraph.limit",
        label: "Telegraph 长度限制",
        type: "number",
        min: 1000,
        max: 50000,
        default: 10000,
        description: "超过此字符数自动发布到 Telegraph"
      },
    ],
    getValues: async (): Promise<Record<string, unknown>> => {
      const configManager = await this.configManagerPromise;
      return configManager.getConfig() as unknown as Record<string, unknown>;
    },
    setValues: async (patch: Record<string, unknown>): Promise<void> => {
      const configManager = await this.configManagerPromise;
      await configManager.updateConfig((cfg) => {
        for (const [key, value] of Object.entries(patch)) {
          if (key.includes(".")) {
            const [parent, child] = key.split(".");
            if (cfg && typeof cfg === "object") {
              (cfg as any)[parent] = (cfg as any)[parent] || {};
              (cfg as any)[parent][child] = value;
            }
          } else {
            (cfg as any)[key] = value;
          }
        }
      });
    },
  };
}

export default new AIPlugin();
