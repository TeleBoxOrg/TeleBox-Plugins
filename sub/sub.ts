import { openStore } from "@utils/lowdbStore";
import { Plugin, type PanelSettingsAdapter, type PanelSettingField } from "@utils/pluginBase";
import { getGlobalClient } from "@utils/runtimeManager";
import { getPrefixes } from "@utils/pluginManager";
import { createDirectoryInTemp, createDirectoryInAssets } from "@utils/pathHelpers";
import { Api } from "teleproto";
import { CustomFile } from "teleproto/client/uploads.js";
import { exec } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import crypto from "crypto";
import { safeGetReplyMessage } from "@utils/safeGetMessages";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

const COMPOSE_DIR = "/root/sub-store";
const DATA_DIR = "/root/sub-store-data";
const COMPOSE_FILE = path.join(COMPOSE_DIR, "docker-compose.yml");
const SECRET_FILE = path.join(COMPOSE_DIR, ".secret");

// 执行命令，统一以 Error 抛出，调用方 error.message 始终可用
function sh(cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(cmd, { shell: "/bin/bash", timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim() || err.message));
      else resolve(stdout);
    });
  });
}

async function getPublicIp(): Promise<string> {
  const ip = await sh("curl -s --max-time 5 ifconfig.me").catch(() => "未知");
  return ip.trim() || "未知";
}

function readSecret(): string {
  if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, "utf8").trim();
  // 旧部署没有 .secret，从 compose 里解析
  if (fs.existsSync(COMPOSE_FILE)) {
    const m = fs.readFileSync(COMPOSE_FILE, "utf8").match(/SUB_STORE_FRONTEND_BACKEND_PATH=\/([A-Za-z0-9]+)/);
    if (m) return m[1];
  }
  return "";
}

const NODE_DIR = "/root/sub-store-node";
const NODE_SERVICE = "/etc/systemd/system/sub-store-node.service";

// 下载官方单文件后端 + 前端（sub-store-org/Sub-Store 与 Sub-Store-Front-End 的 release）
async function downloadNodeBundle(): Promise<void> {
  fs.mkdirSync(NODE_DIR, { recursive: true });
  await sh(
    `curl -fsSL --max-time 120 https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store.bundle.js -o ${NODE_DIR}/sub-store.bundle.js`
  );
  await sh(
    `curl -fsSL --max-time 120 https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip -o ${NODE_DIR}/dist.zip && cd ${NODE_DIR} && rm -rf dist && unzip -oq dist.zip && rm -f dist.zip`
  );
}

async function panelText(): Promise<string> {
  const ip = await getPublicIp();
  return `🌐 面板: http://${ip}:3001\n🔗 后端: http://${ip}:3001/${readSecret()}`;
}

// 当前运行模式：node（systemd 直跑）/ docker（容器）/ none（都没跑）
async function getRunMode(): Promise<"node" | "docker" | "none"> {
  const nodeActive = await sh("systemctl is-active sub-store-node 2>/dev/null || true")
    .then((o) => o.trim() === "active", () => false);
  if (nodeActive) return "node";
  const names = await sh("docker ps --format '{{.Names}}' 2>/dev/null || true").catch(() => "");
  if (names.split("\n").map((x) => x.trim()).includes("sub-store")) return "docker";
  return "none";
}

// 检查Docker完整性
async function checkDockerIntegrity(): Promise<{ valid: boolean; error?: string }> {
  try {
    await sh("which docker");
  } catch {
    return { valid: false, error: "Docker未安装" };
  }
  try {
    await sh("systemctl is-active docker");
    await sh("docker info");
  } catch (error: any) {
    if (String(error.message).includes("Cannot connect to the Docker daemon")) {
      return { valid: false, error: "Docker服务未运行" };
    }
    return { valid: false, error: "Docker配置异常" };
  }
  return { valid: true };
}

// 获取Sub-Store版本（只读日志，不重启容器）
async function getSubStoreVersion(): Promise<string> {
  try {
    const mode = await getRunMode();
    if (mode === "none") return "未运行";
    const logOutput = mode === "docker"
      ? await sh("docker logs sub-store 2>&1 | grep 'Sub-Store -- v' | head -1 || true")
      : await sh("journalctl -u sub-store-node --no-pager -n 200 2>/dev/null | grep 'Sub-Store -- v' | tail -1 || true");
    const versionMatch = logOutput.match(/Sub-Store -- (v[\d.]+)/);
    return versionMatch ? versionMatch[1] : "未知版本";
  } catch {
    return "获取失败";
  }
}

// 获取远程最新版本
async function getRemoteVersion(): Promise<string> {
  try {
    const response = await sh(
      "curl -s --max-time 10 https://api.github.com/repos/sub-store-org/Sub-Store/releases/latest"
    );
    return JSON.parse(response).tag_name || "获取失败";
  } catch {
    return "获取失败";
  }
}

function hasUpdate(local: string, remote: string): boolean {
  if (!/^v[\d.]+$/.test(local) || !/^v[\d.]+$/.test(remote)) return false;
  const parse = (v: string) => v.slice(1).split(".").map((n) => parseInt(n) || 0);
  const a = parse(local);
  const b = parse(remote);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((b[i] || 0) !== (a[i] || 0)) return (b[i] || 0) > (a[i] || 0);
  }
  return false;
}

// 发送文件到收藏夹，成功返回文件大小，失败返回 null
async function sendToSaved(filePath: string, fileName: string, caption: string): Promise<number | null> {
  const client = await getGlobalClient();
  const me = await client?.getMe();
  if (!client || !me) return null;
  const size = fs.statSync(filePath).size;
  await client.sendFile(me.id, { file: new CustomFile(fileName, size, filePath), caption });
  return size;
}


const AUTOUPDATE_SCRIPT = "/usr/local/bin/sub-store-autoupdate.sh";
const AUTOUPDATE_SERVICE = "/etc/systemd/system/sub-store-autoupdate.service";
const AUTOUPDATE_TIMER = "/etc/systemd/system/sub-store-autoupdate.timer";

function autoupdateStateFile(): string {
  return path.join(createDirectoryInAssets("sub"), "autoupdate.json");
}

function readAutoupdateState(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(autoupdateStateFile(), "utf8"));
  } catch {
    return {};
  }
}

// 更新脚本：比版本，已最新跳过；下载校验后才替换，重启失败回滚旧版
const AUTOUPDATE_SCRIPT_CONTENT = `#!/bin/bash
set -u
NODE_DIR=/root/sub-store-node
STATE_DIR=/root/telebox/assets/sub
STATE_FILE=\$STATE_DIR/autoupdate.json
mkdir -p "\$STATE_DIR"
now() { date '+%Y-%m-%d %H:%M:%S %z'; }
write_state() {
  python3 - "\$STATE_FILE" "\$(now)" "\$1" "\$2" "\$3" "\$4" <<'PYEOF'
import json, sys, os
path, ts, result, local, remote, msg = sys.argv[1:7]
data = {}
try:
    with open(path) as f:
        data = json.load(f)
except Exception:
    pass
data.update({"lastCheck": ts, "lastResult": result, "localVersion": local, "remoteVersion": remote, "message": msg})
if result == "updated":
    data["lastUpdate"] = ts
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
os.replace(tmp, path)
PYEOF
}
LOCAL=\$(journalctl -u sub-store-node --no-pager -n 500 2>/dev/null | grep -o 'Sub-Store -- v[0-9.]*' | tail -1 | sed 's/.* v//')
REMOTE=\$(curl -s --max-time 15 https://api.github.com/repos/sub-store-org/Sub-Store/releases/latest | python3 -c 'import json,sys; print(json.load(sys.stdin).get("tag_name",""))' 2>/dev/null)
if [ -z "\$REMOTE" ]; then
  write_state failed "\$LOCAL" "" "获取远程版本失败"
  echo "获取远程版本失败"
  exit 1
fi
NEWER=\$(python3 -c "
import sys
def parse(v):
    try:
        return tuple(int(x) for x in v.strip().lstrip('v').split('.'))
    except Exception:
        return ()
local, remote = parse(sys.argv[1]), parse(sys.argv[2])
print('yes' if remote and (not local or remote > local) else 'no')
" "\$LOCAL" "\$REMOTE")
if [ "\$NEWER" != "yes" ]; then
  write_state up-to-date "\$LOCAL" "\$REMOTE" "已是最新版本，跳过"
  echo "已是最新版本 v\$LOCAL，跳过"
  exit 0
fi
TMP=\$(mktemp -d)
trap 'rm -rf "\$TMP"' EXIT
if ! curl -fsSL --max-time 120 https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store.bundle.js -o "\$TMP/sub-store.bundle.js"; then
  write_state failed "\$LOCAL" "\$REMOTE" "下载后端失败，保留旧版"
  exit 1
fi
if ! curl -fsSL --max-time 120 https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip -o "\$TMP/dist.zip"; then
  write_state failed "\$LOCAL" "\$REMOTE" "下载前端失败，保留旧版"
  exit 1
fi
SIZE=\$(stat -c%s "\$TMP/sub-store.bundle.js" 2>/dev/null || echo 0)
if [ "\$SIZE" -lt 100000 ]; then
  write_state failed "\$LOCAL" "\$REMOTE" "后端文件异常，保留旧版"
  exit 1
fi
mkdir -p "\$TMP/dist"
if ! unzip -oq "\$TMP/dist.zip" -d "\$TMP/dist" || [ ! -f "\$TMP/dist/index.html" ]; then
  write_state failed "\$LOCAL" "\$REMOTE" "前端包异常，保留旧版"
  exit 1
fi
BACKUP=\$NODE_DIR/.backup-autoupdate
rm -rf "\$BACKUP"
mkdir -p "\$BACKUP"
cp -a "\$NODE_DIR/sub-store.bundle.js" "\$BACKUP/" 2>/dev/null || true
cp -a "\$NODE_DIR/dist" "\$BACKUP/" 2>/dev/null || true
cp "\$TMP/sub-store.bundle.js" "\$NODE_DIR/sub-store.bundle.js"
rm -rf "\$NODE_DIR/dist.new" "\$NODE_DIR/dist.old"
cp -a "\$TMP/dist" "\$NODE_DIR/dist.new"
[ -d "\$NODE_DIR/dist" ] && mv "\$NODE_DIR/dist" "\$NODE_DIR/dist.old"
mv "\$NODE_DIR/dist.new" "\$NODE_DIR/dist"
rm -rf "\$NODE_DIR/dist.old"
systemctl restart sub-store-node
OK=""
for i in 1 2 3 4 5 6; do
  sleep 2
  if systemctl is-active --quiet sub-store-node; then
    CODE=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3001/ || echo 000)
    if [ "\$CODE" = "200" ]; then OK=1; break; fi
  fi
done
if [ -z "\$OK" ]; then
  cp -a "\$BACKUP/sub-store.bundle.js" "\$NODE_DIR/sub-store.bundle.js" 2>/dev/null || true
  rm -rf "\$NODE_DIR/dist"
  cp -a "\$BACKUP/dist" "\$NODE_DIR/dist" 2>/dev/null || true
  systemctl restart sub-store-node
  write_state failed "\$LOCAL" "\$REMOTE" "新版启动失败，已回滚旧版"
  echo "新版启动失败，已回滚"
  exit 1
fi
write_state updated "\$LOCAL" "\$REMOTE" "已更新 v\$LOCAL -> v\$REMOTE"
echo "已更新 v\$LOCAL -> v\$REMOTE"
`;

async function installAutoupdate(): Promise<void> {
  fs.writeFileSync(AUTOUPDATE_SCRIPT, AUTOUPDATE_SCRIPT_CONTENT, { mode: 0o755 });
  fs.writeFileSync(
    AUTOUPDATE_SERVICE,
    `[Unit]\nDescription=Sub-Store auto update (Node)\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=oneshot\nExecStart=${AUTOUPDATE_SCRIPT}\n`
  );
  fs.writeFileSync(
    AUTOUPDATE_TIMER,
    `[Unit]\nDescription=Sub-Store daily auto update\n\n[Timer]\nOnCalendar=*-*-* 04:00:00\nRandomizedDelaySec=10min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`
  );
  await sh("systemctl daemon-reload && systemctl enable --now sub-store-autoupdate.timer");
}

async function autoupdateStatusText(): Promise<string> {
  const enabled = await sh("systemctl is-enabled sub-store-autoupdate.timer 2>/dev/null || true")
    .then((o) => o.trim() === "enabled", () => false);
  const next = enabled
    ? await sh("systemctl list-timers sub-store-autoupdate.timer --no-pager 2>/dev/null | sed -n '2p' | awk '{print $1, $2, $3}'").catch(() => "")
    : "";
  const st = readAutoupdateState();
  const lines = [
    "⏰ <b>Sub-Store 定时更新</b>",
    `状态: ${enabled ? "✅ 已开启（每天凌晨4点左右）" : "❌ 已关闭"}`,
  ];
  if (enabled && next.trim()) lines.push(`下次执行: ${next.trim()}`);
  lines.push(`上次检查: ${st.lastCheck || "暂无"}`);
  if (st.lastResult) {
    const label: Record<string, string> = { updated: "已更新", "up-to-date": "已是最新", failed: "失败（保留旧版）" };
    lines.push(`上次结果: ${label[st.lastResult] || st.lastResult}${st.message ? `（${st.message}）` : ""}`);
  }
  if (st.lastUpdate) lines.push(`上次更新: ${st.lastUpdate}`);
  if (st.localVersion || st.remoteVersion) lines.push(`版本: 本地 v${st.localVersion || "?"} / 远程 v${st.remoteVersion || "?"}`);
  return lines.join("\n");
}

const help = `🧩 <b>Sub-Store 管理</b>
• <code>${mainPrefix}sub up</code> - 安装
• <code>${mainPrefix}sub update</code> - 更新容器
• <code>${mainPrefix}sub info</code> - 综合信息查看
• <code>${mainPrefix}sub fix-docker</code> - 重装Docker
• <code>${mainPrefix}sub logs</code> - 导出今日日志文件
• <code>${mainPrefix}sub clean</code> - 卸载
• <code>${mainPrefix}sub backup</code> - 备份
• <code>${mainPrefix}sub restore</code> - 恢复（回复备份文件）
• <code>${mainPrefix}sub node-up</code> - 安装非Docker版（Node直跑，与Docker版共用数据）
• <code>${mainPrefix}sub node-update</code> - 更新非Docker版
• <code>${mainPrefix}sub node-clean</code> - 卸载非Docker版（保留数据）
• <code>${mainPrefix}sub autoupdate on</code> - 开启每天定时更新（凌晨4点，仅Node版）
• <code>${mainPrefix}sub autoupdate off</code> - 关闭每天定时更新
• <code>${mainPrefix}sub autoupdate</code> - 查看定时更新状态`;

class SubStorePlugin extends Plugin {
  description = "Sub-Store 管理\n\n" + help;

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    sub: async (msg) => {
      const parts = msg.text?.split(/\s+/) || [];
      const cmd = (parts[1] || "help").toLowerCase();

      if ((msg as any).isGroup || (msg as any).isChannel) {
        await msg.edit({ text: "❌ 为保护用户隐私，禁止在公共对话环境使用", parseMode: "html" });
        return;
      }
      if (os.platform() !== "linux" || !process.getuid || process.getuid() !== 0) {
        await msg.edit({ text: "❌ 需要Linux root权限" });
        return;
      }

      try {
        switch (cmd) {
          case "help":
            await msg.edit({ text: help, parseMode: "html" });
            break;

          case "up": {
            await msg.edit({ text: "🔍 检查Docker完整性..." });
            const dockerCheck = await checkDockerIntegrity();
            if (!dockerCheck.valid) {
              await msg.edit({
                text: `❌ Docker检查失败: ${dockerCheck.error}\n\n🔧 请先执行: <code>${mainPrefix}sub fix-docker</code>`,
                parseMode: "html",
              });
              return;
            }
            const secret = crypto.randomBytes(16).toString("hex");
            try {
              await msg.edit({ text: "✅ Docker检查通过\n🛠 创建目录..." });
              fs.mkdirSync(COMPOSE_DIR, { recursive: true });
              fs.mkdirSync(DATA_DIR, { recursive: true });

              await msg.edit({ text: "✅ 目录创建完成\n🧹 清理旧容器..." });
              await sh("systemctl stop sub-store-node 2>/dev/null || true");
              await sh("docker rm -f sub-store 2>/dev/null || true");

              await msg.edit({ text: "✅ 旧容器已清理\n📝 生成配置..." });
              fs.writeFileSync(SECRET_FILE, secret + "\n", { mode: 0o600 });
              fs.writeFileSync(
                COMPOSE_FILE,
                `services:\n  sub-store:\n    image: xream/sub-store\n    container_name: sub-store\n    restart: always\n    environment:\n      - SUB_STORE_FRONTEND_BACKEND_PATH=/${secret}\n    ports: ["3001:3001"]\n    volumes: ["${DATA_DIR}:/opt/app/data"]`
              );

              await msg.edit({ text: "✅ 配置已生成\n🐳 拉取镜像..." });
              await sh(`cd ${COMPOSE_DIR} && docker compose pull`);

              await msg.edit({ text: "✅ 镜像拉取完成\n🚀 启动容器..." });
              await sh(`cd ${COMPOSE_DIR} && docker compose up -d`);

              await msg.edit({ text: `✅ 部署完成\n\n${await panelText()}` });
            } catch (error: any) {
              let errorMsg = `❌ 部署失败: ${error.message}\n\n`;
              if (
                error.message.includes("Cannot connect to the Docker daemon") ||
                error.message.includes("docker.service not found")
              ) {
                errorMsg += `🔧 Docker未正确安装，请执行: <code>${mainPrefix}sub fix-docker</code>\n\n`;
              }
              errorMsg += `💡 可执行 ${mainPrefix}sub info 查看系统状态`;
              await msg.edit({ text: errorMsg, parseMode: "html" });
            }
            break;
          }

          case "update": {
            if ((await getRunMode()) === "node") {
              await msg.edit({
                text: `ℹ️ 当前是 Node 直跑模式，请用 <code>${mainPrefix}sub node-update</code> 更新`,
                parseMode: "html",
              });
              break;
            }
            await msg.edit({ text: "🔄 更新Sub-Store容器中..." });
            try {
              const dockerCheck = await checkDockerIntegrity();
              if (!dockerCheck.valid) {
                await msg.edit({ text: `❌ Docker检查失败: ${dockerCheck.error}`, parseMode: "html" });
                return;
              }
              if (!fs.existsSync(COMPOSE_FILE)) {
                await msg.edit({ text: "❌ Sub-Store未部署，请先执行安装命令" });
                return;
              }
              await msg.edit({ text: "📥 拉取最新镜像..." });
              await sh(`cd ${COMPOSE_DIR} && docker compose pull sub-store`);

              await msg.edit({ text: "🚀 重建容器..." });
              await sh(`cd ${COMPOSE_DIR} && docker compose up -d --force-recreate sub-store`);

              await msg.edit({ text: "🧹 清理旧镜像..." });
              await sh("docker image prune -f");

              await msg.edit({ text: "🔍 获取版本信息..." });
              const [localVersion, remoteVersion, panel] = await Promise.all([
                getSubStoreVersion(),
                getRemoteVersion(),
                panelText(),
              ]);
              await msg.edit({
                text: `✅ 更新完成\n\n📦 本地版本: ${localVersion}\n🌍 远程版本: ${remoteVersion}\n${panel}`,
              });
            } catch (error: any) {
              await msg.edit({ text: `❌ 更新失败: ${error.message}` });
            }
            break;
          }

          case "info": {
            await msg.edit({ text: "🔍 获取综合信息中..." });
            let infoResult = "📊 <b>Sub-Store 综合信息</b>\n\n";
            infoResult += `🖥 系统: ${os.platform()}\n👤 UID: ${process.getuid ? process.getuid() : "未知"}\n\n`;

            const mode = await getRunMode();
            if (mode === "node") {
              const [localVersion, remoteVersion, panel] = await Promise.all([
                getSubStoreVersion(),
                getRemoteVersion(),
                panelText(),
              ]);
              infoResult += `🏠 <b>Sub-Store 状态</b>\n`;
              infoResult += `🚀 运行模式: Node 直跑\n`;
              infoResult += `✅ 服务状态: active（systemd sub-store-node）\n`;
              infoResult += `🏷️ 本地版本: ${localVersion}\n`;
              infoResult += `🌍 远程版本: ${remoteVersion}\n`;
              if (hasUpdate(localVersion, remoteVersion)) {
                infoResult += `🔄 <b>有可用更新！</b>\n💡 使用 <code>${mainPrefix}sub node-update</code> 更新到最新版本\n`;
              } else if (/^v[\d.]+$/.test(localVersion) && /^v[\d.]+$/.test(remoteVersion)) {
                infoResult += `✅ 已是最新版本\n`;
              }
              infoResult += `${panel}\n`;
            } else if (mode === "docker") {
              const dockerCheck = await checkDockerIntegrity();
              infoResult += dockerCheck.valid
                ? "✅ Docker已安装且运行正常\n"
                : `❌ ${dockerCheck.error}\n`;
              const containerStatus = await sh(
                "docker ps --format '{{.Names}} {{.Status}}' | grep sub-store || echo '未运行'"
              ).catch(() => "未运行");
              const [localVersion, remoteVersion, panel] = await Promise.all([
                getSubStoreVersion(),
                getRemoteVersion(),
                panelText(),
              ]);
              infoResult += `\n🏠 <b>Sub-Store 状态</b>\n`;
              infoResult += `🚀 运行模式: Docker\n`;
              infoResult += `📦 容器: ${containerStatus.trim()}\n`;
              infoResult += `🏷️ 本地版本: ${localVersion}\n`;
              infoResult += `🌍 远程版本: ${remoteVersion}\n`;
              if (hasUpdate(localVersion, remoteVersion)) {
                infoResult += `🔄 <b>有可用更新！</b>\n💡 使用 <code>${mainPrefix}sub update</code> 更新到最新版本\n`;
              } else if (/^v[\d.]+$/.test(localVersion) && /^v[\d.]+$/.test(remoteVersion)) {
                infoResult += `✅ 已是最新版本\n`;
              }
              infoResult += `${panel}\n`;
            } else if (fs.existsSync(SECRET_FILE) || fs.existsSync(NODE_SERVICE)) {
              infoResult += `🏠 <b>Sub-Store 状态</b>\n`;
              infoResult += `❌ 未运行\n`;
              infoResult += `💡 启动 Node 版: <code>${mainPrefix}sub node-up</code>\n`;
              infoResult += `💡 启动 Docker 版: <code>${mainPrefix}sub up</code>\n`;
            } else {
              infoResult += `❌ Sub-Store 未部署\n`;
              infoResult += `💡 安装 Node 版: <code>${mainPrefix}sub node-up</code>\n`;
              infoResult += `💡 安装 Docker 版: <code>${mainPrefix}sub up</code>\n`;
            }

            const netOk = await sh("curl -s --max-time 3 ifconfig.me").then(() => true, () => false);
            infoResult += netOk ? `\n✅ 网络连接正常` : `\n❌ 网络连接异常`;
            await msg.edit({ text: infoResult, parseMode: "html" });
            break;
          }

          case "fix-docker": {
            await msg.edit({ text: "🔧 重装Docker中..." });
            try {
              await msg.edit({ text: "🔧 清理旧Docker包..." });
              await sh("apt-get purge -y docker-cli docker-buildx-plugin docker-compose-plugin 2>/dev/null || true");
              await sh("apt-get autoremove -y");

              await msg.edit({ text: "📦 下载Docker安装脚本..." });
              await sh("curl -fsSL --max-time 60 https://get.docker.com -o /tmp/get-docker.sh");

              await msg.edit({ text: "⚙️ 安装Docker CE..." });
              await sh("bash /tmp/get-docker.sh");

              await msg.edit({ text: "🚀 启动Docker服务..." });
              await sh("systemctl enable docker && systemctl start docker && sleep 3");

              await msg.edit({ text: "✅ 验证Docker安装..." });
              const version = await sh("docker --version");
              await sh("docker info");
              await msg.edit({
                text: `✅ Docker重装完成\n\n${version.trim()}\n\n现在可以使用 ${mainPrefix}sub up 部署Sub-Store`,
              });
            } catch (error: any) {
              await msg.edit({
                text: `❌ Docker重装失败: ${error.message}\n\n请手动执行:\ncurl -fsSL https://get.docker.com | bash\nsystemctl start docker`,
              });
            }
            break;
          }

          case "logs": {
            await msg.edit({ text: "📋 生成今日日志文件..." });
            const tmpDir = createDirectoryInTemp("logs");
            try {
              const today = new Date().toISOString().split("T")[0];
              const mode = await getRunMode();
              const todayLogs = await sh(
                mode === "node"
                  ? `journalctl -u sub-store-node --since '${today} 00:00:00' --no-pager 2>&1 || echo '今日无日志'`
                  : mode === "docker"
                    ? `docker logs sub-store --since ${today}T00:00:00 2>&1 || echo '今日无日志'`
                    : "echo 'Sub-Store 未运行，无日志'"
              );
              const logFile = path.join(tmpDir, `sub-store-logs-${today}.txt`);
              fs.writeFileSync(logFile, `Sub-Store 日志 - ${today}\n${"=".repeat(50)}\n\n${todayLogs}`, "utf8");
              const size = await sendToSaved(logFile, `sub-store-logs-${today}.txt`, `📋 Sub-Store 今日日志 (${today})`);
              await msg.edit({
                text: size === null ? "❌ 无法发送文件到收藏夹" : `✅ 今日日志已发送至收藏夹\n文件大小: ${(size / 1024).toFixed(1)}KB`,
              });
            } catch (error: any) {
              await msg.edit({ text: `❌ 日志导出失败: ${error.message}` });
            } finally {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            }
            break;
          }

          case "clean":
            await msg.edit({ text: "🧹 卸载中..." });
            await sh("systemctl disable --now sub-store-node sub-store-autoupdate.timer 2>/dev/null || true");
            await sh("docker rm -f sub-store 2>/dev/null || true");
            fs.rmSync(COMPOSE_DIR, { recursive: true, force: true });
            fs.rmSync(DATA_DIR, { recursive: true, force: true });
            await msg.edit({ text: "✅ 已卸载" });
            break;

          case "backup": {
            await msg.edit({ text: "📦 备份中..." });
            const tmpDir = createDirectoryInTemp("backup");
            try {
              const backupFile = path.join(tmpDir, `backup_${Date.now()}.tgz`);
              await sh(`tar czf ${backupFile} -C /root sub-store-data`);
              const size = await sendToSaved(backupFile, "sub-store-backup.tgz", "Sub-Store 备份");
              await msg.edit({ text: size === null ? "❌ 无法发送文件到收藏夹" : "✅ 已备份至收藏夹" });
            } finally {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            }
            break;
          }

          case "restore": {
            const reply = await safeGetReplyMessage(msg);
            if (!reply || !reply.document) {
              await msg.edit({ text: "❌ 请回复备份文件" });
              return;
            }
            await msg.edit({ text: "♻️ 恢复中..." });
            const restoreFile = `/tmp/restore_${Date.now()}.tgz`;
            try {
              const buf = await (reply as any).downloadMedia();
              fs.writeFileSync(restoreFile, Buffer.from(buf));
              // 先校验压缩包，坏包不清空现有数据
              await sh(`tar tzf ${restoreFile} > /dev/null`);
              const mode = await getRunMode();
              if (mode === "node") await sh("systemctl stop sub-store-node");
              else await sh("docker stop sub-store 2>/dev/null || true");
              fs.rmSync(DATA_DIR, { recursive: true, force: true });
              await sh(`tar xzf ${restoreFile} -C /root`);
              if (mode === "node") await sh("systemctl start sub-store-node");
              else if (mode === "docker") await sh("docker start sub-store");
              await msg.edit({ text: "✅ 已恢复" });
            } finally {
              fs.rmSync(restoreFile, { force: true });
            }
            break;
          }

          case "node-up": {
            await msg.edit({ text: "🛠 安装非Docker版 Sub-Store..." });
            try {
              const nodeVer = await sh("node --version").catch(() => "");
              if (!nodeVer.trim()) {
                await msg.edit({ text: "❌ 未检测到 Node.js，请先安装 Node" });
                return;
              }
              let secret = readSecret();
              if (!secret) {
                secret = crypto.randomBytes(16).toString("hex");
                fs.mkdirSync(COMPOSE_DIR, { recursive: true });
                fs.writeFileSync(SECRET_FILE, secret + "\n", { mode: 0o600 });
              }
              fs.mkdirSync(DATA_DIR, { recursive: true });

              await msg.edit({ text: "📥 下载官方后端与前端..." });
              await downloadNodeBundle();

              await msg.edit({ text: "📝 生成 systemd 服务..." });
              const nodeBin = (await sh("which node")).trim();
              fs.writeFileSync(
                NODE_SERVICE,
                `[Unit]\nDescription=Sub-Store (Node)\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${NODE_DIR}\nEnvironment=SUB_STORE_BACKEND_API_HOST=127.0.0.1\nEnvironment=SUB_STORE_BACKEND_API_PORT=3000\nEnvironment=SUB_STORE_FRONTEND_HOST=0.0.0.0\nEnvironment=SUB_STORE_FRONTEND_PORT=3001\nEnvironment=SUB_STORE_FRONTEND_PATH=${NODE_DIR}/dist\nEnvironment=SUB_STORE_FRONTEND_BACKEND_PATH=/${secret}\nEnvironment=SUB_STORE_DATA_BASE_PATH=${DATA_DIR}\nExecStart=${nodeBin} ${NODE_DIR}/sub-store.bundle.js\nRestart=always\nRestartSec=3\n\n[Install]\nWantedBy=multi-user.target\n`
              );
              await sh("systemctl daemon-reload");

              await msg.edit({ text: "🛑 停止Docker版容器（避免端口冲突）..." });
              await sh("docker stop sub-store 2>/dev/null || true");

              await msg.edit({ text: "🚀 启动非Docker版..." });
              await sh("systemctl enable --now sub-store-node && sleep 3");
              await sh("systemctl is-active sub-store-node");
              await msg.edit({ text: `✅ 非Docker版部署完成\n\n${await panelText()}` });
            } catch (error: any) {
              await msg.edit({ text: `❌ 非Docker版部署失败: ${error.message}` });
            }
            break;
          }

          case "node-update": {
            await msg.edit({ text: "🔄 更新非Docker版..." });
            try {
              if (!fs.existsSync(NODE_SERVICE)) {
                await msg.edit({ text: "❌ 非Docker版未安装，请先执行 node-up" });
                return;
              }
              await msg.edit({ text: "📥 下载最新后端与前端..." });
              await downloadNodeBundle();
              await msg.edit({ text: "🚀 重启服务..." });
              await sh("systemctl restart sub-store-node && sleep 3 && systemctl is-active sub-store-node");
              const [localVersion, remoteVersion, panel] = await Promise.all([
                getSubStoreVersion(),
                getRemoteVersion(),
                panelText(),
              ]);
              await msg.edit({
                text: `✅ 非Docker版更新完成\n\n📦 本地版本: ${localVersion}\n🌍 远程版本: ${remoteVersion}\n${panel}`,
              });
            } catch (error: any) {
              await msg.edit({ text: `❌ 非Docker版更新失败: ${error.message}` });
            }
            break;
          }

          case "node-clean":
            await msg.edit({ text: "🧹 卸载非Docker版..." });
            await sh("systemctl disable --now sub-store-node sub-store-autoupdate.timer 2>/dev/null || true");
            fs.rmSync(NODE_SERVICE, { force: true });
            fs.rmSync(NODE_DIR, { recursive: true, force: true });
            await sh("systemctl daemon-reload");
            await msg.edit({ text: "✅ 非Docker版已卸载（数据保留，可用 up 切回Docker版）" });
            break;

          case "autoupdate": {
            const arg = (parts[2] || "").toLowerCase();
            if (arg === "on") {
              const mode = await getRunMode();
              if (mode !== "node") {
                await msg.edit({
                  text: `❌ 定时更新仅支持 Node 版，当前模式: ${mode === "docker" ? "Docker" : "未运行"}。请先执行 <code>${mainPrefix}sub node-up</code> 切到 Node 版`,
                  parseMode: "html",
                });
                return;
              }
              await installAutoupdate();
              await msg.edit({ text: `✅ 已开启每天定时更新\n\n${await autoupdateStatusText()}`, parseMode: "html" });
            } else if (arg === "off") {
              await sh("systemctl disable --now sub-store-autoupdate.timer 2>/dev/null || true");
              await msg.edit({ text: `✅ 已关闭每天定时更新\n\n${await autoupdateStatusText()}`, parseMode: "html" });
            } else {
              await msg.edit({ text: await autoupdateStatusText(), parseMode: "html" });
            }
            break;
          }

          default:
            await msg.edit({ text: help, parseMode: "html" });
        }
      } catch (error: any) {
        await msg.edit({ text: `❌ ${error.message || error}`.slice(0, 3500) });
      }
    },
  };

  // Panel Settings Adapter（单例，避免多实例竞态覆盖）
  private dbPromise: Promise<any> | null = null;
  private getDb(): Promise<any> {
    if (!this.dbPromise) {
      this.dbPromise = openStore<any>(
        path.join(createDirectoryInAssets("sub"), "config.json"),
        {} as any
      ).catch((e) => {
        this.dbPromise = null;
        throw e;
      });
    }
    return this.dbPromise;
  }

  panelAdapter: PanelSettingsAdapter = {
    id: "sub",
    title: "sub",
    description: "SubStore 订阅管理配置",
    category: "插件配置",
    icon: "📦",
    getSchema: (): PanelSettingField[] => [
      {
        key: "url",
        label: "面板地址",
        type: "string",
        description: "SubStore 面板地址，如 http://192.168.1.100:3001",
      },
      {
        key: "token",
        label: "Token",
        type: "password",
        secret: true,
        description: "SubStore API 访问令牌",
      },
    ],
    getValues: async (): Promise<Record<string, unknown>> => {
      const db = await this.getDb();
      return db.data as Record<string, unknown>;
    },
    setValues: async (patch: Record<string, unknown>): Promise<void> => {
      const db = await this.getDb();
      Object.assign(db.data, patch);
      await db.write();
    },
  };
}

export default new SubStorePlugin();
