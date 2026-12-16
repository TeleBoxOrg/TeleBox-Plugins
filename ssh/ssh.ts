import { Plugin , type PanelSettingsAdapter, type PanelSettingField } from "@utils/pluginBase";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInAssets, createDirectoryInTemp, resolvePluginAssetFile } from "@utils/pathHelpers";
import { Api } from "teleproto";
import { CustomFile } from "teleproto/client/uploads.js";
import { openStore } from "@utils/lowdbStore";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as net from "net";
import { execFile } from "child_process";
import { promisify } from "util";
import { ZipArchive } from "archiver";
import dayjs from "dayjs";

import { htmlEscape } from "@utils/htmlEscape";

const execFileAsync = promisify(execFile);
const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

async function runWithInput(command: string, args: string[], input: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile(command, args);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code ?? "unknown"}`));
    });
    child.stdin?.end(input);
  });
}

async function saveIptablesRules(): Promise<void> {
  try {
    const { stdout } = await execFileAsync("iptables-save", []);
    fs.mkdirSync("/etc/iptables", { recursive: true });
    fs.writeFileSync("/etc/iptables/rules.v4", stdout, "utf8");
    return;
  } catch (error) {
    try {
      await execFileAsync("service", ["iptables", "save"]);
      return;
    } catch {
      throw error;
    }
  }
}

async function isSshServiceActive(): Promise<boolean> {
  for (const serviceName of ["sshd", "ssh"]) {
    try {
      await execFileAsync("systemctl", ["is-active", "--quiet", serviceName]);
      return true;
    } catch { }
  }
  try {
    await execFileAsync("pgrep", ["sshd"]);
    return true;
  } catch {
    return false;
  }
}

// HTML转义函数
// 验证路径安全性
function validatePath(pathStr: string): boolean {
  if (!pathStr || typeof pathStr !== "string") return false;
  // 检查危险字符
  const dangerousChars = /[;&|`$(){}[\]<>'"\\]/;
  if (dangerousChars.test(pathStr)) return false;
  // 检查路径遍历
  if (pathStr.includes("../") || pathStr.includes("..\\")) return false;
  return true;
}

// 端口验证函数
const validatePort = (port: string): number | null => {
  const portNum = parseInt(port, 10);
  if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }
  return portNum;
};

// 检查端口是否被占用
async function checkPortInUse(port: number): Promise<{ inUse: boolean; processInfo?: string }> {
  const parseListeners = async (
    command: string,
    args: string[],
  ): Promise<{ inUse: boolean; processInfo?: string }> => {
    const { stdout } = await execFileAsync(command, args);
    const portPattern = new RegExp(`:${port}(?:\\s|$)`);
    const lines = stdout.split("\n").filter((line) => portPattern.test(line));
    if (lines.length === 0) return { inUse: false };

    const processInfos = await Promise.all(lines.map(async (line) => {
      const parts = line.trim().split(/\s+/);
      const protocol = parts[0] || "tcp";
      const address = parts.find((part) => portPattern.test(part)) || `:${port}`;
      const pid = line.match(/pid=(\d+)/)?.[1] || line.match(/\s(\d+)\/\S+/)?.[1];
      let processName = "未知进程";
      if (pid) {
        try {
          const { stdout: nameOutput } = await execFileAsync("ps", ["-p", pid, "-o", "comm="]);
          processName = nameOutput.trim() || processName;
        } catch { }
      }
      return `${protocol} ${address} (${processName})`;
    }));
    return { inUse: true, processInfo: processInfos.join(", ") };
  };

  try {
    return await parseListeners("netstat", ["-tlnp"]);
  } catch {
    try {
      return await parseListeners("ss", ["-tlnp"]);
    } catch {
      return await new Promise((resolve) => {
        const socket = net.createConnection({ host: "127.0.0.1", port });
        const finish = (inUse: boolean) => {
          socket.destroy();
          resolve({
            inUse,
            ...(inUse ? { processInfo: "端口被占用 (无法获取进程信息)" } : {}),
          });
        };
        socket.setTimeout(2000, () => finish(false));
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
      });
    }
  }
};

// 密码复杂度验证
const validatePassword = (password: string): boolean => {
  return password.length >= 8;
};

const SSH_DIR = "/root/.ssh";
const AUTHORIZED_KEYS = `${SSH_DIR}/authorized_keys`;
const SSHD_CONFIG = "/etc/ssh/sshd_config";

// on/off 参数统一解析，返回 true=开 false=关 null=无效
function parseOnOff(mode: string | undefined): boolean | null {
  if (mode === "on" || mode === "enable" || mode === "yes") return true;
  if (mode === "off" || mode === "disable" || mode === "no") return false;
  return null;
}

function readAuthorizedKeyLines(): string[] {
  if (!fs.existsSync(AUTHORIZED_KEYS)) return [];
  return fs.readFileSync(AUTHORIZED_KEYS, "utf8").split("\n")
    .map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

function ensureSshPerms(): void {
  fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(SSH_DIR, 0o700);
  if (fs.existsSync(AUTHORIZED_KEYS)) fs.chmodSync(AUTHORIZED_KEYS, 0o600);
}

function backupWithTimestamp(file: string): string {
  const ts = dayjs().format("YYYYMMDD_HHmmss");
  try { fs.copyFileSync(file, `${file}.backup.${ts}`); } catch { }
  return ts;
}

// 私钥存档目录：gen 生成的密钥对存这里，keys export 才能导出私钥/ppk
function keyArchiveDir(): string {
  const dir = createDirectoryInAssets("ssh/keys");
  try { fs.chmodSync(dir, 0o700); } catch { }
  return dir;
}

function sanitizeKeyName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "_") || "key";
}

// 存档一对密钥：<备注>.key 私钥(600) + <备注>.pub 公钥
function archiveKeyPair(comment: string, privateKey: string, publicKey: string): void {
  const dir = keyArchiveDir();
  const base = sanitizeKeyName(comment);
  fs.writeFileSync(path.join(dir, `${base}.key`), privateKey, { mode: 0o600 });
  fs.chmodSync(path.join(dir, `${base}.key`), 0o600);
  fs.writeFileSync(path.join(dir, `${base}.pub`), publicKey.trim() + "\n", { mode: 0o644 });
}

// 按公钥数据字段找存档私钥，找不到返回 null（旧密钥/hatch 等无存档）
function findArchivedPrivate(pubData: string): { comment: string; privatePath: string } | null {
  const dir = keyArchiveDir();
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".pub")) continue;
    const parts = fs.readFileSync(path.join(dir, file), "utf8").trim().split(/\s+/);
    if (parts[1] === pubData) {
      const privatePath = path.join(dir, file.replace(/\.pub$/, ".key"));
      if (fs.existsSync(privatePath)) return { comment: file.replace(/\.pub$/, ""), privatePath };
    }
  }
  return null;
}

// 私钥转 PuTTY ppk（FinalShell 兼容），puttygen 缺失时尝试安装
async function convertToPpk(privatePath: string, ppkPath: string): Promise<boolean> {
  try {
    try { await execFileAsync("puttygen", ["--version"]); }
    catch {
      await execFileAsync("apt-get", ["update"]);
      await execFileAsync("apt-get", ["install", "-y", "putty-tools"]);
    }
    await execFileAsync("puttygen", [privatePath, "-o", ppkPath]);
    return fs.existsSync(ppkPath);
  } catch (error: any) {
    console.log(`[ssh] PPK转换失败: ${error.message}`);
    return false;
  }
}

// iptables 开/关端口（TCP+UDP）并尝试持久化
async function setFirewallPort(port: number, open: boolean): Promise<void> {
  for (const protocol of ["tcp", "udp"]) {
    if (open) {
      await execFileAsync("iptables", ["-I", "INPUT", "-p", protocol, "--dport", String(port), "-j", "ACCEPT"]);
    } else {
      try { await execFileAsync("iptables", ["-D", "INPUT", "-p", protocol, "--dport", String(port), "-j", "ACCEPT"]); } catch { }
      await execFileAsync("iptables", ["-A", "INPUT", "-p", protocol, "--dport", String(port), "-j", "DROP"]);
    }
  }
  try { await saveIptablesRules(); } catch { console.log("[ssh] 无法持久化iptables规则"); }
}

// 配置键定义
const CONFIG_KEYS = {
  TARGET_CHAT: "ssh_target_chat",
  SSH_PORT: "ssh_ssh_port",
  PASSWORD_AUTH: "ssh_password_auth",
  PUBKEY_AUTH: "ssh_pubkey_auth"
};

// 默认配置
const DEFAULT_CONFIG: Record<string, string> = {
  [CONFIG_KEYS.TARGET_CHAT]: "me",
  [CONFIG_KEYS.SSH_PORT]: "22",
  [CONFIG_KEYS.PASSWORD_AUTH]: "no",
  [CONFIG_KEYS.PUBKEY_AUTH]: "yes"
};

// 配置管理器
class ConfigManager {
  private static db: any = null;
  private static initPromise: Promise<void> | null = null;

  static cleanup(): void {
    this.db = null;
    this.initPromise = null;
  }

  private static init(): Promise<void> {
    if (this.db) return Promise.resolve();
    // 单例 Promise 防并发重复初始化，失败后清掉以便下次重试
    this.initPromise ??= (async () => {
      const configPath = resolvePluginAssetFile({
        plugin: "ssh",
        fileName: "ssh_config.json",
        legacyDirs: ["sshkey"],
        legacyFiles: [{ dir: "sshkey", fileName: "sshkey_config.json" }],
      });
      this.db = await openStore<Record<string, any>>(configPath, { ...DEFAULT_CONFIG });
    })().catch((error) => {
      this.initPromise = null;
      console.error("[ssh] 初始化配置失败:", error);
    });
    return this.initPromise;
  }

  static async get(key: string, defaultValue?: string): Promise<string> {
    await this.init();
    if (!this.db) return defaultValue || DEFAULT_CONFIG[key] || "";
    return this.db.data[key] ?? defaultValue ?? DEFAULT_CONFIG[key] ?? "";
  }

  static async set(key: string, value: string): Promise<boolean> {
    return this.setMany({ [key]: value });
  }

  static async getAll(): Promise<Record<string, unknown>> {
    await this.init();
    return { ...DEFAULT_CONFIG, ...(this.db?.data ?? {}) };
  }

  static async setMany(patch: Record<string, unknown>): Promise<boolean> {
    await this.init();
    if (!this.db) return false;
    try {
      Object.assign(this.db.data, patch);
      await this.db.write();
      return true;
    } catch (error) {
      console.error("[ssh] 设置配置失败:", error);
      return false;
    }
  }
}

// 帮助文本
// SSH服务重启通用函数
const restartSSHService = async (): Promise<{ success: boolean; command?: string }> => {
  const commands: Array<{ file: string; args: string[]; label: string }> = [
    { file: "systemctl", args: ["restart", "sshd"], label: "systemctl restart sshd" },
    { file: "systemctl", args: ["restart", "ssh"], label: "systemctl restart ssh" },
    { file: "service", args: ["sshd", "restart"], label: "service sshd restart" },
    { file: "service", args: ["ssh", "restart"], label: "service ssh restart" },
    { file: "/etc/init.d/ssh", args: ["restart"], label: "/etc/init.d/ssh restart" },
  ];

  for (const command of commands) {
    try {
      await execFileAsync(command.file, command.args);
      return { success: true, command: command.label };
    } catch { }
  }
  return { success: false };
};

// SSH配置修改通用函数
// 一次改多项 sshd 配置：只备份/写文件/校验一次，校验失败整体回滚
const modifySSHConfigs = async (
  entries: Array<[string, string]>,
  backup: boolean = true
): Promise<string> => {
  const timestamp = dayjs().format("YYYYMMDD_HHmmss");
  if (backup) fs.copyFileSync(SSHD_CONFIG, `${SSHD_CONFIG}.backup.${timestamp}`);
  const original = fs.readFileSync(SSHD_CONFIG, "utf8");
  let lines = original.split(/\r?\n/);
  for (const [key, value] of entries) {
    const keyPattern = new RegExp(`^\\s*#?\\s*${key}\\s+.*$`, "i");
    let replaced = false;
    lines = lines.map((line) => {
      if (!replaced && keyPattern.test(line)) { replaced = true; return `${key} ${value}`; }
      return line;
    });
    if (!replaced) lines.push(`${key} ${value}`);
  }
  fs.writeFileSync(SSHD_CONFIG, `${lines.join("\n").replace(/\n+$/, "")}\n`, "utf8");
  try {
    await execFileAsync("sshd", ["-t"]);
  } catch (error) {
    fs.writeFileSync(SSHD_CONFIG, original, "utf8");
    throw error;
  }
  return timestamp;
};

const modifySSHConfig = (key: string, value: string, backup: boolean = true) =>
  modifySSHConfigs([[key, value]], backup);

// 改配置 + 重启 sshd 的统一流程，返回备份时间戳
const applySSHConfigAndRestart = async (entries: Array<[string, string]>): Promise<string> => {
  const timestamp = await modifySSHConfigs(entries);
  const restartResult = await restartSSHService();
  if (!restartResult.success) throw new Error("无法重启SSH服务");
  return timestamp;
};

const help_text = `🔐 <b>SSH管理插件</b>

<b>密钥管理：</b>
• <code>${mainPrefix}ssh gen</code> - 生成新密钥并追加到现有密钥
• <code>${mainPrefix}ssh gen replace</code> - 生成新密钥并替换所有旧密钥
• <code>${mainPrefix}ssh keys</code> - 查看当前授权的所有密钥
• <code>${mainPrefix}ssh keys clear</code> - 清空所有授权密钥
• <code>${mainPrefix}ssh keys export</code> - 导出密钥三件套（公钥/私钥/ppk，甲骨文格式）

<b>服务器配置：</b>
• <code>${mainPrefix}ssh passwd &lt;新密码&gt;</code> - 修改root密码
• <code>${mainPrefix}ssh port &lt;端口号&gt;</code> - 修改SSH端口
• <code>${mainPrefix}ssh pwauth on</code> - 开启密码登录
• <code>${mainPrefix}ssh pwauth off</code> - 关闭密码登录
• <code>${mainPrefix}ssh keyauth on</code> - 开启密钥登录
• <code>${mainPrefix}ssh keyauth off</code> - 关闭密钥登录
• <code>${mainPrefix}ssh rootlogin on</code> - 允许root登录
• <code>${mainPrefix}ssh rootlogin off</code> - 禁止root登录
• <code>${mainPrefix}ssh rootlogin keyonly</code> - root仅密钥登录
• <code>${mainPrefix}ssh open &lt;端口&gt;</code> - 开放防火墙端口
• <code>${mainPrefix}ssh close &lt;端口&gt;</code> - 关闭防火墙端口
• <code>${mainPrefix}ssh restart</code> - 重启SSH服务

<b>管理命令：</b>
• <code>${mainPrefix}ssh set @username</code> - 设置发送到指定用户
• <code>${mainPrefix}ssh set me</code> - 重置为默认发送到收藏夹
• <code>${mainPrefix}ssh info</code> - 查看SSH状态和配置
• <code>${mainPrefix}ssh help</code> - 查看帮助`;

class SSHPlugin extends Plugin {
  cleanup(): void {
    ConfigManager.cleanup();
  }

  async setup(): Promise<void> {
    // Re-initialize ConfigManager after cleanup/reload
    await ConfigManager.get(CONFIG_KEYS.TARGET_CHAT);
  }

  description: string = `SSH管理和服务器配置\n\n${help_text}`;

  cmdHandlers = {
    ssh: async (msg: Api.Message) => {
      await this.handleSSH(msg);
    }
  };

  // 主命令处理器
  private async handleSSH(msg: Api.Message): Promise<void> {
    const client = await getGlobalClient();
    if (!client) {
      await msg.edit({ text: "❌ 客户端未初始化", parseMode: "html" });
      return;
    }

    // 检查执行权限 - 只能在收藏夹或指定会话执行
    const isPrivate = msg.isPrivate;
    const chatId = msg.chatId?.toString();
    const userId = msg.senderId?.toString();
    const targetChat = await ConfigManager.get(CONFIG_KEYS.TARGET_CHAT);
    
    // 检查是否在允许的位置执行
    let canExecute = false;
    
    if (isPrivate && chatId === userId) {
      // 收藏夹
      canExecute = true;
    } else if (targetChat !== "me" && chatId === targetChat) {
      // 指定的目标会话
      canExecute = true;
    }
    
    if (!canExecute) {
      await msg.edit({
        text: "🔒 <b>权限限制</b>\n\n此SSH管理插件只能在以下位置执行：\n• 收藏夹\n• 已设置的目标会话\n\n💡 当前目标: <code>" + htmlEscape(targetChat === "me" ? "收藏夹" : targetChat) + "</code>\n⚠️ 请在允许的位置使用此插件",
        parseMode: "html"
      });
      return;
    }

    const lines = msg.text?.trim()?.split(/\r?\n/g) || [];
    const parts = lines?.[0]?.split(/\s+/) || [];
    const [, ...args] = parts;
    const sub = (args[0] || "").toLowerCase();

    try {
      if (!sub) {
        // 无参数时显示帮助
        await msg.edit({ text: help_text, parseMode: "html" });
        return;
      }

      if (sub === "help" || sub === "h") {
        await msg.edit({ text: help_text, parseMode: "html" });
        return;
      }

      switch (sub) {
        case "gen":
          // gen 默认追加，gen replace 替换全部（gen add 兼容旧写法）
          const genMode = args[1]?.toLowerCase();
          if (genMode === "replace") {
            await this.generateSSHKeys(msg, client, "replace");
          } else if (!genMode || genMode === "add") {
            await this.generateSSHKeys(msg, client, "add");
          } else {
            await msg.edit({
              text: `❌ <b>无效的生成模式</b>\n\n用法:\n• <code>${mainPrefix}ssh gen</code> - 生成新密钥并追加\n• <code>${mainPrefix}ssh gen replace</code> - 生成新密钥并替换所有旧密钥`,
              parseMode: "html"
            });
          }
          break;

        case "keys":
          const keysAction = args[1]?.toLowerCase();
          if (keysAction === "clear") {
            await this.clearAuthorizedKeys(msg);
          } else if (keysAction === "export") {
            await this.exportAuthorizedKeys(msg);
          } else {
            await this.listAuthorizedKeys(msg);
          }
          break;

        case "passwd":
        case "password":
          await this.changePassword(msg, args.slice(1));
          break;

        case "port":
          await this.changeSSHPort(msg, args[1]);
          break;

        case "pwauth":
          await this.togglePasswordAuth(msg, args[1]);
          break;

        case "keyauth":
          await this.toggleKeyAuth(msg, args[1]);
          break;

        case "rootlogin":
          await this.toggleRootLogin(msg, args[1]);
          break;

        case "open":
          await this.openPort(msg, args[1]);
          break;

        case "close":
          await this.closePort(msg, args[1]);
          break;

        case "set":
          await this.setTarget(msg, args.slice(1).join(" "));
          break;

        case "info":
          await this.showInfo(msg);
          break;

        case "restart":
          await this.restartSSH(msg);
          break;

        default:
          await msg.edit({
            text: `❓ 未知子命令，使用 <code>${mainPrefix}ssh help</code> 查看说明`,
            parseMode: "html"
          });
      }
    } catch (error: any) {
      console.error("[ssh] 执行失败:", error);
      await msg.edit({
        text: `❌ <b>执行失败:</b> ${htmlEscape(error.message || "未知错误")}`,
        parseMode: "html"
      });
    }
  }

  // 解析密钥包发送目标，找不到时回退收藏夹
  private async resolveTargetPeer(client: any, msg?: Api.Message): Promise<{ peer: any; targetChat: string }> {
    const targetChat = await ConfigManager.get(CONFIG_KEYS.TARGET_CHAT);
    if (targetChat === "me") return { peer: "me", targetChat };
    try {
      return { peer: await client.getEntity(targetChat), targetChat };
    } catch {
      if (msg) await msg.reply({ message: `⚠️ 无法找到指定会话 ${targetChat}，已发送到收藏夹`, parseMode: "html" });
      return { peer: "me", targetChat };
    }
  }

  // 生成SSH密钥
  private async generateSSHKeys(msg: Api.Message, client: any, mode: "add" | "replace" = "add"): Promise<void> {
    await msg.edit({ text: "🔄 正在生成SSH密钥对...", parseMode: "html" });

    const timestamp = dayjs().format("YYYYMMDD_HHmmss");
    const workDir = path.join(createDirectoryInTemp("sshkey"), `keys_${timestamp}`);
    const keyName = `ssh_key_${timestamp}`;

    try {
      // 创建工作目录
      fs.mkdirSync(workDir, { recursive: true });

      // 生成RSA密钥对 - 使用验证过的路径
      if (!validatePath(keyName)) {
        throw new Error("密钥名称包含非法字符");
      }
      const keyPath = path.join(workDir, keyName);
      await execFileAsync("ssh-keygen", [
        "-t", "rsa", "-b", "4096", "-f", keyPath, "-N", "", "-C", `generated_${timestamp}`,
      ]);

      // 读取密钥文件
      const privateKey = fs.readFileSync(keyPath, "utf-8");
      const publicKey = fs.readFileSync(`${keyPath}.pub`, "utf-8").trim();

      // 验证公钥格式
      const keyParts = publicKey.split(/\s+/);
      if (keyParts.length < 2 || !keyParts[0].startsWith('ssh-')) {
        throw new Error("生成的公钥格式无效");
      }

      // 存档私钥，keys export 导出三件套靠它
      archiveKeyPair(`generated_${timestamp}`, privateKey, publicKey);

      // 甲骨文官方命名：ssh-key-日期.key / .key.pub / .ppk
      const oracleBase = `ssh-key-${dayjs().format("YYYY-MM-DD")}`;
      fs.copyFileSync(keyPath, path.join(workDir, `${oracleBase}.key`));
      fs.copyFileSync(`${keyPath}.pub`, path.join(workDir, `${oracleBase}.key.pub`));
      const ppkOk = await convertToPpk(keyPath, path.join(workDir, `${oracleBase}.ppk`));
      const ppkKey = ppkOk ? "ppk" : "";

      // 获取服务器信息
      const hostname = os.hostname();
      let ipAddress = "未知";
      try {
        ipAddress = (await execFileAsync("curl", ["-fsS", "--max-time", "5", "ifconfig.me"])).stdout.trim() || "未知";
      } catch { }
      const sshPort = await ConfigManager.get(CONFIG_KEYS.SSH_PORT, "22");

      // 创建信息文件
      const infoText = `SSH密钥信息\n==================\n生成时间: ${dayjs().format("YYYY-MM-DD HH:mm:ss")}\n服务器: ${hostname}\nIP地址: ${ipAddress}\nSSH端口: ${sshPort}\n\n文件说明\n==================\n- ${oracleBase}.key: RSA私钥 (OpenSSH格式)\n- ${oracleBase}.key.pub: RSA公钥\n${ppkKey ? `- ${oracleBase}.ppk: RSA私钥 (PuTTY/FinalShell格式)\n` : ""}\n使用方法\n==================\n1. 保存私钥文件到本地\n2. 设置私钥文件权限: chmod 600 ${oracleBase}.key\n3. 使用SSH连接:\n   ssh -i ${oracleBase}.key root@${ipAddress} -p ${sshPort}\n${ppkKey ? `\n使用PuTTY/WinSCP:\n   使用 ${oracleBase}.ppk 文件作为私钥（FinalShell/PuTTY）\n` : ""}\n公钥内容\n==================\n${publicKey}`;

      fs.writeFileSync(path.join(workDir, "key_info.txt"), infoText);

      // 创建压缩包
      const archivePath = path.join(workDir, "ssh_keys_package.zip");
      await this.createArchive(workDir, archivePath, [
        `${oracleBase}.key`,
        `${oracleBase}.key.pub`,
        ppkKey ? `${oracleBase}.ppk` : null,
        "key_info.txt"
      ].filter(Boolean) as string[]);

      const isFirstTime = !fs.existsSync(AUTHORIZED_KEYS) ||
        fs.readFileSync(AUTHORIZED_KEYS, "utf-8").trim() === "";

      if (isFirstTime) {
        await msg.edit({ text: "🔄 首次生成密钥，正在设置SSH环境...", parseMode: "html" });
        ensureSshPerms();
        fs.writeFileSync(AUTHORIZED_KEYS, publicKey + "\n");
        fs.chownSync(SSH_DIR, 0, 0);
        fs.chownSync(AUTHORIZED_KEYS, 0, 0);
      } else if (mode === "replace") {
        backupWithTimestamp(AUTHORIZED_KEYS);
        await msg.edit({ text: "🔄 正在替换密钥...", parseMode: "html" });
        fs.writeFileSync(AUTHORIZED_KEYS, publicKey + "\n");
      } else if (readAuthorizedKeyLines().some((l) => l.split(/\s+/)[1] === keyParts[1])) {
        await msg.edit({ text: "⚠️ 密钥已存在，跳过添加...", parseMode: "html" });
      } else {
        fs.appendFileSync(AUTHORIZED_KEYS, publicKey + "\n");
      }
      ensureSshPerms();

      if (isFirstTime) {
        await msg.edit({ text: "🔄 首次设置，正在优化SSH配置...", parseMode: "html" });
        try {
          await modifySSHConfigs([["PubkeyAuthentication", "yes"], ["AuthorizedKeysFile", AUTHORIZED_KEYS]], false);
        } catch (configError) {
          console.log("[ssh] SSH配置优化失败，但密钥已正确设置:", configError);
        }
      }

      const { peer, targetChat } = await this.resolveTargetPeer(client, msg);

      // 发送文件
      await client.sendFile(peer, {
        file: new CustomFile(
          "ssh_keys_package.zip",
          fs.statSync(archivePath).size,
          "",
          fs.readFileSync(archivePath)
        ),
        caption: `🔐 <b>SSH密钥包</b> - ${hostname} - ${timestamp}\n\n<b>包含文件：</b>\n• RSA私钥 (OpenSSH格式)\n• RSA公钥\n${ppkKey ? "• RSA私钥 (PPK格式)\n" : ""}• 使用说明\n\n⚠️ <b>请妥善保管私钥文件</b>`,
        parseMode: "html"
      });

      const modeText = mode === "replace" ? "已替换所有旧密钥" : "已追加到现有密钥";
      
      // 验证密钥是否正确添加
      const keyCount = readAuthorizedKeyLines().length;

      // 生成状态消息
      let setupMessage = "";
      if (isFirstTime) {
        setupMessage = "\n\n🎉 <b>首次SSH设置完成:</b>\n• SSH目录权限: 700 (drwx------)\n• 密钥文件权限: 600 (-rw-------)\n• SSH配置已优化";
      }
      
      await msg.edit({
        text: `✅ <b>SSH密钥生成成功</b>\n\n📁 密钥包已发送到: ${targetChat === "me" ? "收藏夹" : htmlEscape(targetChat)}\n🔑 公钥${modeText}\n📊 当前共有 ${keyCount} 个授权密钥\n\n<b>服务器信息：</b>\n🖥️ 主机: ${htmlEscape(hostname)}\n🌐 IP: ${htmlEscape(ipAddress)}\n🔌 端口: ${htmlEscape(sshPort)}\n\n<b>连接命令：</b>\n<code>ssh -i ${htmlEscape(oracleBase)}.key root@${htmlEscape(ipAddress)} -p ${htmlEscape(sshPort)}</code>${setupMessage}\n\n💡 <b>提示：</b>\n• 请下载并保存私钥文件\n• 本地设置权限: <code>chmod 600 ${htmlEscape(oracleBase)}.key</code>\n• 使用 <code>${htmlEscape(mainPrefix)}ssh keys</code> 查看所有密钥`,
        parseMode: "html"
      });

    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  // 查看授权密钥列表
  private async listAuthorizedKeys(msg: Api.Message): Promise<void> {
    await msg.edit({ text: "🔄 正在查看授权密钥...", parseMode: "html" });

    try {
      const authorizedKeysPath = "/root/.ssh/authorized_keys";
      
      // 检查文件是否存在
      if (!fs.existsSync(authorizedKeysPath)) {
        await msg.edit({
          text: "❌ <b>未找到授权密钥文件</b>\n\n文件路径: <code>/root/.ssh/authorized_keys</code>\n状态: 不存在",
          parseMode: "html"
        });
        return;
      }

      // 读取并解析密钥
      const lines = readAuthorizedKeyLines();
      
      if (lines.length === 0) {
        await msg.edit({
          text: "📋 <b>授权密钥列表</b>\n\n当前没有任何授权密钥",
          parseMode: "html"
        });
        return;
      }

      let keyList = "📋 <b>授权密钥列表</b>\n\n";
      keyList += `📊 <b>总计:</b> ${lines.length} 个密钥\n\n`;
      
      lines.forEach((line, index) => {
        const trimmedLine = line.trim();
        let keyType = '未知类型';
        let keyData = '';
        let comment = '无备注';
        
        // SSH密钥格式: <type> <base64-key> [comment]
        // 支持的类型: ssh-rsa, ssh-dss, ecdsa-sha2-nistp256, ssh-ed25519等
        const sshKeyTypes = ['ssh-rsa', 'ssh-dss', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-ed25519'];
        
        // 尝试解析标准格式
        const parts = trimmedLine.split(/\s+/);
        
        if (parts.length >= 2) {
          // 检查第一部分是否是有效的密钥类型
          if (sshKeyTypes.includes(parts[0])) {
            keyType = parts[0];
            keyData = parts[1];
            comment = parts.slice(2).join(' ') || '无备注';
          } else {
            // 可能是格式错误的密钥，尝试识别
            // 如果第一部分看起来像base64编码
            if (/^[A-Za-z0-9+/=]+$/.test(parts[0]) && parts[0].length > 50) {
              keyType = '⚠️ 格式错误';
              keyData = parts[0];
              comment = parts.slice(1).join(' ') || '无备注';
            } else {
              // 完全无法识别的格式
              keyType = '❌ 无效格式';
              keyData = trimmedLine.substring(0, 50);
              comment = '解析失败';
            }
          }
        } else if (parts.length === 1) {
          // 只有一个部分，可能是裸密钥
          keyType = '⚠️ 缺少类型';
          keyData = parts[0];
          comment = '无备注';
        }
        
        // 生成密钥预览
        let keyPreview = '无效密钥';
        if (keyData && keyData.length > 20) {
          keyPreview = `${keyData.substring(0, 20)}...${keyData.substring(keyData.length - 10)}`;
        }
        
        keyList += `🔑 <b>密钥 ${index + 1}:</b>\n`;
        keyList += `   类型: <code>${htmlEscape(keyType)}</code>\n`;
        keyList += `   备注: <code>${htmlEscape(comment)}</code>\n`;
        keyList += `   预览: <code>${htmlEscape(keyPreview)}</code>\n`;
        
        // 如果密钥格式有问题，添加警告
        if (keyType.includes('⚠️') || keyType.includes('❌')) {
          keyList += `   <i>⚠️ 此密钥可能无法正常使用</i>\n`;
        }
        
        keyList += `\n`;
      });
      
      keyList += `💡 <b>提示:</b>\n`;
      keyList += `• 使用 <code>${mainPrefix}ssh keys clear</code> 清空所有密钥\n`;
      keyList += `• 使用 <code>${mainPrefix}ssh gen replace</code> 重新生成并替换所有密钥`;

      await msg.edit({
        text: keyList,
        parseMode: "html"
      });
      
    } catch (error: any) {
      throw new Error(`查看授权密钥失败: ${error.message}`);
    }
  }

  // 清空授权密钥
  private async clearAuthorizedKeys(msg: Api.Message): Promise<void> {
    await msg.edit({ text: "⚠️ 正在清空所有授权密钥...", parseMode: "html" });

    try {
      const authorizedKeysPath = AUTHORIZED_KEYS;
      const timestamp = backupWithTimestamp(authorizedKeysPath);
      ensureSshPerms();
      fs.writeFileSync(authorizedKeysPath, "", { mode: 0o600 });
      ensureSshPerms();

      await msg.edit({
        text: `✅ <b>授权密钥已清空</b>\n\n🗂️ 备份文件: <code>${authorizedKeysPath}.backup.${timestamp}</code>\n\n⚠️ <b>警告:</b> 所有SSH密钥登录已失效，请确保有其他方式访问服务器`,
        parseMode: "html"
      });
      
    } catch (error: any) {
      throw new Error(`清空授权密钥失败: ${error.message}`);
    }
  }

  // 导出密钥三件套（甲骨文格式）：.key 私钥 + .key.pub 公钥 + .ppk FinalShell兼容
  private async exportAuthorizedKeys(msg: Api.Message): Promise<void> {
    await msg.edit({ text: "🔄 正在导出密钥...", parseMode: "html" });

    let workDir = "";
    try {
      const lines = readAuthorizedKeyLines();
      if (lines.length === 0) {
        await msg.edit({
          text: "📋 <b>授权密钥为空</b>\n\n当前没有任何授权密钥可导出",
          parseMode: "html"
        });
        return;
      }

      // 按公钥匹配私钥存档；无存档的（旧密钥等）无法导出私钥
      const archived: Array<{ line: string; comment: string; privatePath: string }> = [];
      const missing: string[] = [];
      for (const line of lines) {
        const parts = line.split(/\s+/);
        const found = parts[1] ? findArchivedPrivate(parts[1]) : null;
        if (found) archived.push({ line, ...found });
        else missing.push(parts.slice(2).join(" ") || parts[0] || "未知");
      }

      if (archived.length === 0) {
        await msg.edit({
          text: `⚠️ <b>没有可导出的私钥</b>\n\n当前 ${lines.length} 个授权密钥均无私钥存档（${missing.map(htmlEscape).join("、")}），只能看到公钥，无法导出私钥和 ppk。\n\n💡 用 <code>${mainPrefix}ssh gen</code> 生成新密钥对后，私钥会自动存档，再用 <code>${mainPrefix}ssh keys export</code> 即可导出三件套。`,
          parseMode: "html"
        });
        return;
      }

      const hostname = os.hostname();
      const dateStr = dayjs().format("YYYY-MM-DD");
      const timestamp = dayjs().format("YYYYMMDD_HHmmss");
      workDir = path.join(createDirectoryInTemp("ssh_export"), `keys_${timestamp}`);
      fs.mkdirSync(workDir, { recursive: true });

      const files: string[] = [];
      const fileList: string[] = [];
      for (let i = 0; i < archived.length; i++) {
        const base = archived.length === 1 ? `ssh-key-${dateStr}` : `ssh-key-${dateStr}-${i + 1}`;
        fs.copyFileSync(archived[i].privatePath, path.join(workDir, `${base}.key`));
        fs.chmodSync(path.join(workDir, `${base}.key`), 0o600);
        fs.writeFileSync(path.join(workDir, `${base}.key.pub`), archived[i].line + "\n");
        files.push(`${base}.key`, `${base}.key.pub`);
        fileList.push(`${base}.key（私钥）`, `${base}.key.pub（公钥）`);
        if (await convertToPpk(archived[i].privatePath, path.join(workDir, `${base}.ppk`))) {
          files.push(`${base}.ppk`);
          fileList.push(`${base}.ppk（FinalShell/PuTTY）`);
        }
      }

      // 使用说明，和 gen 包里的 key_info.txt 同格式
      let ipAddress = "未知";
      try {
        ipAddress = (await execFileAsync("curl", ["-fsS", "--max-time", "5", "ifconfig.me"])).stdout.trim() || "未知";
      } catch { }
      const sshPort = await ConfigManager.get(CONFIG_KEYS.SSH_PORT, "22");
      const firstBase = archived.length === 1 ? `ssh-key-${dateStr}` : `ssh-key-${dateStr}-1`;
      const infoText = `SSH密钥信息\n==================\n导出时间: ${dayjs().format("YYYY-MM-DD HH:mm:ss")}\n服务器: ${hostname}\nIP地址: ${ipAddress}\nSSH端口: ${sshPort}\n\n文件说明\n==================\n${fileList.map((f) => `- ${f}`).join("\n")}\n- key_info.txt: 使用说明\n\n使用方法\n==================\n1. 保存私钥文件到本地\n2. 设置私钥文件权限: chmod 600 ${firstBase}.key\n3. 使用SSH连接:\n   ssh -i ${firstBase}.key root@${ipAddress} -p ${sshPort}\n\n使用FinalShell/PuTTY:\n   使用 .ppk 文件作为私钥导入\n\n公钥内容\n==================\n${archived.map((a) => a.line).join("\n")}`;
      fs.writeFileSync(path.join(workDir, "key_info.txt"), infoText);
      files.push("key_info.txt");
      fileList.push("key_info.txt（使用说明）");

      const archiveName = "ssh_keys_package.zip";
      const archivePath = path.join(workDir, archiveName);
      await this.createArchive(workDir, archivePath, files);

      const client = await getGlobalClient();
      if (!client) {
        await msg.edit({ text: "✅ <b>密钥导出完成</b>\n\n文件已生成，但无法发送，请检查客户端连接", parseMode: "html" });
        return;
      }
      const { peer, targetChat } = await this.resolveTargetPeer(client);
      const missingText = missing.length ? `\n⚠️ 无私钥存档未导出：${missing.map(htmlEscape).join("、")}` : "";
      await client.sendFile(peer, {
        file: new CustomFile(archiveName, fs.statSync(archivePath).size, "", fs.readFileSync(archivePath)),
        caption: `🔐 <b>SSH密钥包</b>\n\n🖥️ 服务器: ${htmlEscape(hostname)}\n📅 导出时间: ${dayjs().format("YYYY-MM-DD HH:mm:ss")}\n\n📁 <b>包含文件:</b>\n${fileList.map((f) => `• ${htmlEscape(f)}`).join("\n")}${missingText}\n\n⚠️ <b>安全提示:</b> 私钥请妥善保管，不要外传`,
        parseMode: "html"
      });

      await msg.edit({
        text: `✅ <b>密钥导出成功</b>\n\n📁 文件已发送到: ${targetChat === "me" ? "收藏夹" : htmlEscape(targetChat)}\n🔑 导出 ${archived.length} 对密钥三件套${missingText}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`导出密钥失败: ${error.message}`);
    } finally {
      if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  // 修改root密码
  private async changePassword(msg: Api.Message, args: string[]): Promise<void> {
    const newPassword = args.join(" ").trim();
    
    if (!newPassword) {
      await msg.edit({
        text: `❌ <b>请提供新密码</b>\n\n示例: <code>${mainPrefix}ssh passwd 新密码123</code>`,
        parseMode: "html"
      });
      return;
    }

    // 验证密码复杂度
    if (!validatePassword(newPassword)) {
      await msg.edit({
        text: `❌ <b>密码不符合要求</b>\n\n密码长度至少8位`,
        parseMode: "html"
      });
      return;
    }

    await msg.edit({ text: "🔄 正在修改root密码...", parseMode: "html" });

    try {
      await runWithInput("chpasswd", [], `root:${newPassword}\n`);

      // 不显示明文密码
      await msg.edit({
        text: `✅ <b>root密码修改成功</b>\n\n⚠️ 请妥善保管新密码`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`修改密码失败: ${error.message}`);
    }
  }

  // 修改SSH端口
  private async changeSSHPort(msg: Api.Message, portStr: string): Promise<void> {
    const port = validatePort(portStr);
    
    if (!port) {
      await msg.edit({
        text: `❌ <b>无效的端口号</b>\n\n端口范围: 1-65535\n示例: <code>${mainPrefix}ssh port 2222</code>`,
        parseMode: "html"
      });
      return;
    }

    await msg.edit({ text: `🔄 正在检查端口 ${port} 是否可用...`, parseMode: "html" });

    try {
      // 获取当前SSH端口，用于后续关闭旧端口防火墙
      const currentPort = await ConfigManager.get(CONFIG_KEYS.SSH_PORT, "22");
      
      // 检查端口冲突（跳过当前SSH端口检查）
      if (String(port) !== currentPort) {
        const portCheck = await checkPortInUse(port);
        if (portCheck.inUse) {
          await msg.edit({
            text: `❌ <b>端口冲突检测失败</b>\n\n端口 <code>${port}</code> 已被占用\n进程信息: <code>${htmlEscape(portCheck.processInfo || '未知')}</code>\n\n💡 <b>建议:</b>\n• 选择其他端口号\n• 停止占用该端口的服务\n• 使用 <code>netstat -tlnp | grep :${port}</code> 查看详情`,
            parseMode: "html"
          });
          return;
        }
      }
      
      await msg.edit({ text: `🔄 端口 ${port} 可用，正在修改SSH配置...`, parseMode: "html" });
      
      // 使用通用函数修改SSH配置
      const timestamp = await modifySSHConfig("Port", String(port));
      
      await msg.edit({ text: `🔄 SSH配置已更新，正在开放防火墙端口 ${port}...`, parseMode: "html" });
      
      try { await setFirewallPort(port, true); }
      catch (firewallError: any) { console.warn("[ssh] 防火墙端口开放失败:", firewallError.message); }

      await msg.edit({ text: `🔄 防火墙已配置，正在重启SSH服务...`, parseMode: "html" });
      
      // 重启SSH服务使配置生效
      const restartResult = await restartSSHService();
      if (!restartResult.success) {
        throw new Error("无法重启SSH服务");
      }
      
      // 保存配置到插件数据库
      await ConfigManager.set(CONFIG_KEYS.SSH_PORT, String(port));

      // 提供关闭旧端口的提示
      let oldPortWarning = "";
      if (currentPort !== "22" && currentPort !== String(port)) {
        oldPortWarning = `\n\n💡 <b>提示:</b> 旧端口 ${htmlEscape(currentPort)} 的防火墙规则仍然开放\n如需关闭请执行: <code>${mainPrefix}ssh close ${htmlEscape(currentPort)}</code>`;
      }

      await msg.edit({
        text: `✅ <b>SSH端口修改成功</b>\n\n🔧 新端口: <code>${port}</code>\n🛡️ 防火墙: 已自动开放 TCP/UDP ${port}\n📄 备份文件: /etc/ssh/sshd_config.backup.${htmlEscape(timestamp)}${oldPortWarning}\n\n⚠️ <b>重要:</b> 请用新端口测试连接后再断开当前会话`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`修改SSH端口失败: ${error.message}`);
    }
  }

  // 开关密码登录
  private async togglePasswordAuth(msg: Api.Message, mode: string): Promise<void> {
    const enable = parseOnOff(mode);
    if (enable === null) {
      await msg.edit({
        text: `❌ <b>无效的参数</b>\n\n使用: <code>${mainPrefix}ssh pwauth on/off</code>`,
        parseMode: "html"
      });
      return;
    }

    const action = enable ? "开启" : "关闭";
    await msg.edit({ text: `🔄 正在${action}密码登录...`, parseMode: "html" });

    try {
      const authValue = enable ? "yes" : "no";
      const timestamp = await applySSHConfigAndRestart([
        ["PasswordAuthentication", authValue],
        ["ChallengeResponseAuthentication", "no"],
        ["UsePAM", enable ? "yes" : "no"],
      ]);

      // 保存配置到插件数据库
      await ConfigManager.set(CONFIG_KEYS.PASSWORD_AUTH, authValue);

      await msg.edit({
        text: `✅ <b>密码登录已${action}</b>\n\n当前状态: ${enable ? "✅ 已开启" : "❌ 已关闭"}\n备份文件: /etc/ssh/sshd_config.backup.${timestamp}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`${action}密码登录失败: ${error.message}`);
    }
  }

  // 开关密钥登录
  private async toggleKeyAuth(msg: Api.Message, mode: string): Promise<void> {
    const enable = parseOnOff(mode);
    if (enable === null) {
      await msg.edit({
        text: `❌ <b>无效的参数</b>\n\n使用: <code>${mainPrefix}ssh keyauth on/off</code>`,
        parseMode: "html"
      });
      return;
    }

    const action = enable ? "开启" : "关闭";
    await msg.edit({ text: `🔄 正在${action}密钥登录...`, parseMode: "html" });

    try {
      const authValue = enable ? "yes" : "no";
      const timestamp = await applySSHConfigAndRestart(
        enable ? [["PubkeyAuthentication", authValue], ["AuthorizedKeysFile", AUTHORIZED_KEYS]]
               : [["PubkeyAuthentication", authValue]],
      );

      // 保存配置到插件数据库
      await ConfigManager.set(CONFIG_KEYS.PUBKEY_AUTH, authValue);

      let warningText = "";
      if (!enable) {
        warningText = "\n\n⚠️ <b>警告</b>: 关闭密钥登录可能会造成无法使用SSH密钥连接";
      }

      await msg.edit({
        text: `✅ <b>密钥登录已${action}</b>\n\n当前状态: ${enable ? "✅ 已开启" : "❌ 已关闭"}\n备份文件: /etc/ssh/sshd_config.backup.${timestamp}${warningText}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`${action}密钥登录失败: ${error.message}`);
    }
  }

  // 开关Root登录
  private async toggleRootLogin(msg: Api.Message, mode: string): Promise<void> {
    const onOff = parseOnOff(mode);
    const enable = onOff === true;
    const disable = onOff === false;
    const keyOnly = mode === "keyonly" || mode === "key-only" || mode === "keys";
    if (onOff === null && !keyOnly) {
      await msg.edit({
        text: `❌ <b>无效的参数</b>\n\n用法:\n• <code>${mainPrefix}ssh rootlogin on</code> - 允许所有root登录方式\n• <code>${mainPrefix}ssh rootlogin off</code> - 完全禁止root登录\n• <code>${mainPrefix}ssh rootlogin keyonly</code> - 仅允许密钥登录root`,
        parseMode: "html"
      });
      return;
    }

    let action: string;
    let authValue: string;
    
    if (enable) {
      action = "开启所有Root登录方式";
      authValue = "yes";
    } else if (keyOnly) {
      action = "设置Root仅密钥登录";
      authValue = "prohibit-password";
    } else {
      action = "完全禁止Root登录";
      authValue = "no";
    }

    await msg.edit({ text: `🔄 正在${action}...`, parseMode: "html" });

    try {
      // 检查当前是否有其他登录方式
      if (disable) {
        // 完全禁用root登录前检查是否有其他用户
        try {
          const { stdout: users } = await execFileAsync("getent", ["passwd"]);
          const userList = users.trim().split("\n")
            .map((line) => line.split(":"))
            .filter((fields) => Number(fields[2]) >= 1000 && Number(fields[2]) !== 65534)
            .slice(0, 5)
            .map((fields) => fields[0]);
          
          if (userList.length === 0) {
            await msg.edit({
              text: `❌ <b>检测到没有普通用户账户</b>\n\n完全禁用root登录可能导致系统无法访问。\n\n<b>建议:</b>\n• 使用 <code>${mainPrefix}ssh rootlogin keyonly</code> 仅允许密钥登录\n• 或先手动创建普通用户账户再禁用root\n\n如需继续强制禁用，请再次执行命令。`,
              parseMode: "html"
            });
            return;
          }
        } catch {
          // 检查失败时给出警告
          await msg.edit({
            text: `⚠️ <b>无法检测用户账户</b>\n\n建议使用 <code>${mainPrefix}ssh rootlogin keyonly</code> 而不是完全禁用\n\n如需继续禁用root登录:\n<code>${mainPrefix}ssh rootlogin off</code>`,
            parseMode: "html"
          });
          return;
        }
      }
      
      const timestamp = await applySSHConfigAndRestart([["PermitRootLogin", authValue]]);
      
      let statusText: string;
      let securityTip: string;
      
      if (enable) {
        statusText = "✅ 允许所有登录方式";
        securityTip = "⚠️ <b>安全提示:</b> 已开启所有root登录方式，建议使用强密码";
      } else if (keyOnly) {
        statusText = "🔐 仅允许密钥登录";
        securityTip = "🛡️ <b>安全提示:</b> Root密码登录已禁用，仅允许SSH密钥登录";
      } else {
        statusText = "❌ 完全禁止登录";
        securityTip = "🛡️ <b>安全提示:</b> Root登录已完全禁用，请确保有其他用户账户可用";
      }
      
      await msg.edit({
        text: `✅ <b>Root登录配置已更新</b>\n\n状态: ${statusText}\n配置值: <code>PermitRootLogin ${authValue}</code>\n备份文件: /etc/ssh/sshd_config.backup.${timestamp}\n\n${securityTip}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`配置Root登录失败: ${error.message}`);
    }
  }

  // 重启SSH服务
  private async restartSSH(msg: Api.Message): Promise<void> {
    await msg.edit({ text: "🔄 正在重启SSH服务...", parseMode: "html" });

    try {
      // 使用通用函数重启SSH服务
      const restartResult = await restartSSHService();
      
      if (!restartResult.success) {
        throw new Error("无法重启SSH服务，请检查系统类型");
      }

      // 验证SSH服务状态
      const sshStatus = await isSshServiceActive() ? "✅ 运行中" : "❌ 未运行";

      await msg.edit({
        text: `✅ <b>SSH服务重启成功</b>\n\n重启命令: <code>${htmlEscape(restartResult.command || "未知")}</code>\n服务状态: ${sshStatus}\n\n💡 建议重启后验证SSH连接`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`重启SSH服务失败: ${error.message}`);
    }
  }

  // 开放防火墙端口
  private async openPort(msg: Api.Message, portStr: string): Promise<void> {
    const port = validatePort(portStr);
    
    if (!port) {
      await msg.edit({
        text: `❌ <b>无效的端口号</b>\n\n端口范围: 1-65535\n示例: <code>${mainPrefix}ssh open 80</code>`,
        parseMode: "html"
      });
      return;
    }

    await msg.edit({ text: `🔄 正在开放端口 ${port}...`, parseMode: "html" });

    try {
      await setFirewallPort(port, true);

      await msg.edit({
        text: `✅ <b>端口 ${port} 已开放</b>\n\n协议: TCP/UDP\n\n💡 提示: 规则已添加到iptables，重启后可能需要重新设置`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`开放端口失败: ${error.message}`);
    }
  }

  // 关闭防火墙端口
  private async closePort(msg: Api.Message, portStr: string): Promise<void> {
    const port = validatePort(portStr);
    
    if (!port) {
      await msg.edit({
        text: `❌ <b>无效的端口号</b>\n\n端口范围: 1-65535\n示例: <code>${mainPrefix}ssh close 80</code>`,
        parseMode: "html"
      });
      return;
    }

    await msg.edit({ text: `🔄 正在关闭端口 ${port}...`, parseMode: "html" });

    try {
      await setFirewallPort(port, false);

      await msg.edit({
        text: `✅ <b>端口 ${port} 已关闭</b>\n\n协议: TCP/UDP\n\n💡 提示: 规则已添加到iptables，重启后可能需要重新设置`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`关闭端口失败: ${error.message}`);
    }
  }

  // 设置接收目标
  private async setTarget(msg: Api.Message, target: string): Promise<void> {
    if (!target) {
      await msg.edit({
        text: `❌ <b>请提供目标</b>\n\n示例:\n<code>${mainPrefix}ssh set me</code> - 重置为默认发送到收藏夹\n<code>${mainPrefix}ssh set @username</code> - 设置发送到指定用户\n<code>${mainPrefix}ssh set -1001234567890</code> - 设置发送到指定群组/频道`,
        parseMode: "html"
      });
      return;
    }

      await msg.edit({ text: `🔄 正在设置接收目标为: ${htmlEscape(target)}...`, parseMode: "html" });

    try {
      // 验证目标是否有效
      if (target !== "me") {
        const client = await getGlobalClient();
        if (client) {
          try {
            await client.getEntity(target);
          } catch {
            await msg.edit({
              text: `⚠️ <b>无法验证目标有效性</b>\n\n目标 <code>${htmlEscape(target)}</code> 可能无效，但配置已保存。\n\n发送时如果失败将自动使用收藏夹。`,
              parseMode: "html"
            });
            await ConfigManager.set(CONFIG_KEYS.TARGET_CHAT, target);
            return;
          }
        }
      }

      // 保存配置
      await ConfigManager.set(CONFIG_KEYS.TARGET_CHAT, target);

      await msg.edit({
        text: `✅ <b>接收目标已设置</b>\n\n目标: <code>${htmlEscape(target)}</code>\n\n${target === "me" ? "密钥将发送到收藏夹" : "密钥将发送到指定会话"}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`设置目标失败: ${error.message}`);
    }
  }

  // 显示配置信息
  private async showInfo(msg: Api.Message): Promise<void> {
    await msg.edit({ text: "🔄 正在获取SSH状态信息...", parseMode: "html" });

    try {
      // 获取插件配置
      const targetChat = await ConfigManager.get(CONFIG_KEYS.TARGET_CHAT);
      // 获取当前SSH服务状态
      const sshStatus = await isSshServiceActive() ? "✅ 运行中" : "❌ 未运行";

      // 从sshd_config读取实际配置
      let actualPasswordAuth = "未知";
      let rootLogin = "未知";
      let actualPubkeyAuth = "未知";
      let actualPort = "未知";
      
      try {
        const configContent = fs.readFileSync(SSHD_CONFIG, "utf8");
        
        // 检查密码认证
        const passwordAuthMatch = configContent.match(/^\s*PasswordAuthentication\s+(yes|no)/mi);
        actualPasswordAuth = passwordAuthMatch ? 
          (passwordAuthMatch[1].toLowerCase() === "yes" ? "✅ 已开启" : "❌ 已关闭") : "🟡 默认(通常开启)";
        
        // 检查Root登录
        const rootLoginMatch = configContent.match(/^\s*PermitRootLogin\s+(yes|no|prohibit-password|forced-commands-only)/mi);
        if (rootLoginMatch) {
          const value = rootLoginMatch[1].toLowerCase();
          switch (value) {
            case "yes":
              rootLogin = "✅ 允许(全权限)";
              break;
            case "no":
              rootLogin = "❌ 禁止";
              break;
            case "prohibit-password":
              rootLogin = "🔑 仅密钥";
              break;
            case "forced-commands-only":
              rootLogin = "⚠️ 仅命令";
              break;
          }
        } else {
          rootLogin = "🟡 默认(通常允许)";
        }
        
        // 检查密钥认证
        const pubkeyAuthMatch = configContent.match(/^\s*PubkeyAuthentication\s+(yes|no)/mi);
        actualPubkeyAuth = pubkeyAuthMatch ? 
          (pubkeyAuthMatch[1].toLowerCase() === "yes" ? "✅ 已开启" : "❌ 已关闭") : "🟡 默认(通常开启)";
        
        // 检查端口
        const portMatch = configContent.match(/^\s*Port\s+(\d+)/mi);
        actualPort = portMatch ? portMatch[1] : "22(默认)";
        
      } catch (error) {
        console.log("[ssh] 无法读取sshd_config:", error);
      }

      const keyCount = readAuthorizedKeyLines().length;

      // 获取防火墙规则数量
      let iptablesInfo = "";
      try {
        const result = await execFileAsync("iptables", ["-L", "INPUT", "-n"]);
        const ruleCount = Math.max(0, result.stdout.trim().split("\n").length - 2);
        iptablesInfo = `\n防火墙规则: ${ruleCount > 0 ? ruleCount + " 条" : "无限制"}`;
      } catch {
        iptablesInfo = "";
      }

      // 获取系统信息
      let systemInfo = "";
      try {
        const hostname = os.hostname();
        let uptime = "未知";
        try {
          uptime = (await execFileAsync("uptime", ["-p"])).stdout.trim() || "未知";
        } catch { }
        systemInfo = `\n\n<b>系统信息：</b>\n主机名: <code>${htmlEscape(hostname)}</code>\n运行时间: ${htmlEscape(uptime)}`;
      } catch {
        systemInfo = "";
      }

      await msg.edit({
        text: `📊 <b>SSH状态信息</b>\n\n<b>SSH服务状态：</b>\n服务状态: ${sshStatus}\n端口: <code>${htmlEscape(actualPort)}</code>\n\n<b>认证配置：</b>\n密码登录: ${actualPasswordAuth}\nRoot登录: ${rootLogin}\n密钥登录: ${actualPubkeyAuth}\n已授权密钥: ${keyCount} 个${iptablesInfo}\n\n<b>插件配置：</b>\n接收目标: <code>${htmlEscape(targetChat)}</code>\n${targetChat === "me" ? "(发送到收藏夹)" : "(发送到指定会话)"}\n\n<b>相关文件：</b>\n• SSH配置: /etc/ssh/sshd_config\n• 授权密钥: /root/.ssh/authorized_keys${systemInfo}`,
        parseMode: "html"
      });
    } catch (error: any) {
      throw new Error(`获取SSH状态信息失败: ${error.message}`);
    }
  }

  // 创建压缩包
  private async createArchive(sourceDir: string, outputPath: string, files: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const output = fs.createWriteStream(outputPath);
      const archive = new ZipArchive( {
        zlib: { level: 9 } // 最高压缩级别
      });

      output.on('error', reject);
      output.on('close', () => {
        console.log(`[ssh] 压缩包创建成功: ${archive.pointer()} bytes`);
        resolve();
      });

      archive.on('error', (err: Error) => {
        reject(err);
      });

      archive.pipe(output);

      // 添加文件到压缩包
      for (const file of files) {
        const filePath = path.join(sourceDir, file);
        if (fs.existsSync(filePath)) {
          archive.file(filePath, { name: file });
        }
      }

      archive.finalize();
    });
  }


  // Panel Settings Adapter
  panelAdapter: PanelSettingsAdapter = {
    id: "ssh",
    title: "ssh",
    description: "SSH 服务配置",
    category: "插件配置",
    icon: "🔐",
    getSchema: (): PanelSettingField[] => [
      {
            "key": "ssh_target_chat",
            "label": "目标聊天",
            "type": "string",
            "default": "me",
            "description": "SSH 连接的目标聊天 ID，me=私聊"
      },
      {
            "key": "ssh_ssh_port",
            "label": "SSH 端口",
            "type": "number",
            "min": 1,
            "max": 65535,
            "default": 22,
            "description": "SSH 连接端口号"
      },
      {
            "key": "ssh_password_auth",
            "label": "密码认证",
            "type": "select",
            "options": [
                  {
                        "value": "yes",
                        "label": "开启"
                  },
                  {
                        "value": "no",
                        "label": "关闭"
                  }
            ],
            "description": "是否允许密码认证"
      },
      {
            "key": "ssh_pubkey_auth",
            "label": "公钥认证",
            "type": "select",
            "options": [
                  {
                        "value": "yes",
                        "label": "开启"
                  },
                  {
                        "value": "no",
                        "label": "关闭"
                  }
            ],
            "description": "是否允许公钥认证"
      }
],
    getValues: async (): Promise<Record<string, unknown>> => ConfigManager.getAll(),
    setValues: async (patch: Record<string, unknown>): Promise<void> => { await ConfigManager.setMany(patch); },
  };
}

export default new SSHPlugin();
