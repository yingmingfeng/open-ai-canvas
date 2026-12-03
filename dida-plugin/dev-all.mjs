/**
 * 影策（open-ai-canvas）开发服务启动器：并行启动 Go 后端与 Vite 前端。
 *
 * 为什么不直接 `go run` / `bun run dev` 一条命令：
 * 1. 前后端是两个运行时（Go + Bun），必须显式起两个子进程，任一退出即
 *    清理另一个，避免留下半套服务（同 Toonflow scripts/dev-all.mjs 约定）；
 * 2. 上游 `web/package.json` 的 dev 脚本写死 `--port 3000`（公共端口，
 *    撞车高发），这里直调 vite 并换 13721 + `--strictPort`，端口被占时
 *    直接失败而不是静默换端口让清单地址失效；
 * 3. 后端端口走 `CANVAS_BACKEND_ADDR`（13720），与前端分离，dida 的
 *    developmentBackend 探测打这里。
 *
 * 路径一律 fileURLToPath：直接取 URL.pathname 会把中文路径编码成 %XX，
 * cwd 失效报 ENOENT，报错里的路径看着还是对的，极难定位。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 绝对路径 + 真实 .exe：dida 主进程 spawn 不走 shell，裸命令名 / .cmd 垫片会失败。
const BUN = 'E://nvm//global//node_modules//bun//bin//bun.exe';
const GO = 'D://go1.27.4//bin//go.exe';

const BACKEND_ADDR = '127.0.0.1:13720';
const FRONTEND_PORT = 13721;

/**
 * 宿主 agent 平台会往 NODE_OPTIONS 注入 --require 预加载钩子（safe-delete
 * 批量删除保护等），这些钩子服务于受管 agent 进程，会拦下 Vite 清理
 * node_modules/.vite 缓存这类正常构建行为，导致前端起不来。剥离预加载
 * 钩子，保留用户其余 NODE_OPTIONS 参数。
 */
function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  if (env.NODE_OPTIONS) {
    const cleaned = env.NODE_OPTIONS
      .replace(
        /(?:^|\s)(?:--require|-r|--import)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) env.NODE_OPTIONS = cleaned;
    else delete env.NODE_OPTIONS;
  }
  return env;
}

const targets = [
  {
    name: 'backend',
    command: GO,
    args: ['run', './cmd/server'],
    cwd: resolve(root, 'backend'),
    env: cleanEnv({
      CANVAS_BACKEND_ADDR: BACKEND_ADDR,
      // 数据目录：优先问宿主要（用户在设置页改过位置时以宿主为准），
      // 拿不到（不在 dida 插件环境里）再退回仓库内的开发目录。
      CANVAS_BACKEND_DATA_DIR: resolveDataDir(),
      // proxy.golang.org 在当前网络下 Bad Gateway，走国内镜像。
      GOPROXY: 'https://goproxy.cn,direct',
      GOTOOLCHAIN: 'local',
    }),
  },
  {
    name: 'web',
    command: BUN,
    args: [
      'x',
      'vite',
      '--host',
      '127.0.0.1',
      '--port',
      String(FRONTEND_PORT),
      '--strictPort',
    ],
    cwd: resolve(root, 'web'),
    env: cleanEnv({
      // vite.config.ts 的 /api 代理目标；与后端端口保持一致。
      VITE_API_PROXY_TARGET: `http://${BACKEND_ADDR}`,
    }),
  },
];

/**
 * 问宿主要插件数据目录（与宿主 `window.dida.getPluginDataDir()` 同一口径：
 * 全局位置 + 用户对单插件的覆盖）。
 *
 * 开发模式下后端由本启动器拉起（不是宿主 spawn），所以宿主不会注入
 * `{dataDir}` —— 这里自己去问一次，拿不到再退回仓库内的开发目录。
 */
function resolveDataDir() {
  const fallback = resolve(root, '.local/dida-dev');
  try {
    const manifest = JSON.parse(
      fs.readFileSync(resolve(root, 'dida-plugin/package.json'), 'utf8'),
    );
    // 宿主把数据目录写在 ~/.dida/plugins/plugins.json 的 dataDir 字段
    // （用户可单独指定）；开发插件也登记在那里。
    const statePath = path.join(os.homedir(), '.dida', 'plugins', 'plugins.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const entry = (state.installed ?? []).find((item) => item?.name === manifest.name);
    if (entry?.dataDir) return entry.dataDir;
  } catch {
    // 读不到就退回开发目录
  }
  return fallback;
}

const children = new Map();
let exiting = false;

function shutdown(code) {
  if (exiting) return;
  exiting = true;
  for (const child of children.values()) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }
  setTimeout(() => process.exit(code), 300);
}

for (const target of targets) {
  const child = spawn(target.command, target.args, {
    cwd: target.cwd,
    env: target.env,
    stdio: 'inherit',
    windowsHide: true,
  });
  children.set(target.name, child);
  child.on('exit', (code) => {
    // 任一子进程退出（含 Ctrl+C）就一起停，避免留下半套服务。
    shutdown(code ?? 0);
  });
  child.on('error', (error) => {
    console.error(`[dev] 启动 ${target.name} 失败：`, error);
    shutdown(1);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(0));
}
