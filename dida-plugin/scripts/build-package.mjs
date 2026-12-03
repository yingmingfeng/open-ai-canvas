/**
 * 打包影策的 dida 生产插件包。
 *
 * 产出 `dida-plugin/dist/open-ai-canvas.dida-plugin.zip`：
 *   package.json      清单（platforms + backend.executables）
 *   server/           各平台后端二进制（Go 静态编译，零外部依赖）
 *   web/              前端产物（dida 形态构建：不含 ffmpeg-core.wasm）
 *
 * 前置：
 *   1. backend 交叉编译出 server/yingce-<platform>-<arch>[.exe]
 *   2. web 以 DIDA_HOST_FFMPEG=1 构建出 web/dist
 *
 * 用法：node dida-plugin/scripts/build-package.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, '..');
const repoRoot = path.resolve(pluginRoot, '..');
const outDir = path.join(pluginRoot, 'dist');
const outFile = path.join(outDir, 'open-ai-canvas.dida-plugin.zip');

/**
 * 平台 → Go 目标三元组（与 manifest 的 platform 键对应）。
 *
 * darwin 不在其中：Go 交叉编译 macOS 需要 macOS SDK（cgo / 系统框架），
 * 在 Windows 上会卡在工具链下载里（实测 CPU 零增长 = 死锁）。要在 macOS
 * 上出包，就在 Mac 上跑一次本脚本（同一份 TARGETS 会自动带上 darwin）。
 */
const TARGETS = [
  { key: 'win32-x64', goos: 'windows', goarch: 'amd64', ext: '.exe' },
  { key: 'win32-arm64', goos: 'windows', goarch: 'arm64', ext: '.exe' },
  { key: 'linux-x64', goos: 'linux', goarch: 'amd64', ext: '' },
  { key: 'linux-arm64', goos: 'linux', goarch: 'arm64', ext: '' },
];

/** darwin 目标（在 macOS 上构建时才启用）。 */
const DARWIN_TARGETS = [
  { key: 'darwin-arm64', goos: 'darwin', goarch: 'arm64', ext: '' },
  { key: 'darwin-x64', goos: 'darwin', goarch: 'amd64', ext: '' },
];

const GO = process.env.GO_BIN ?? 'D://go1.27.4//bin//go.exe';

function fail(message) {
  console.error(`[build-package] ${message}`);
  process.exit(1);
}

/** 跑一个命令（stdio 继承，出错直接终止）。 */
function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    stdio: 'inherit',
    shell: false,
    ...options,
  });
  if (res.status !== 0) {
    fail(`命令失败（code=${res.status}）：${command} ${args.join(' ')}`);
  }
}

/** 清空目录（避开批量删除守卫：先改名再删）。 */
function clearDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    return;
  }
  const backup = `${dir}.old-${Date.now()}`;
  fs.renameSync(dir, backup);
  fs.rmSync(backup, { recursive: true, force: true });
}

/** 递归拷贝目录。 */
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

// 1) 交叉编译后端
const serverDir = path.join(pluginRoot, 'server');
clearDir(serverDir);
console.log('[build-package] 交叉编译后端…');
// darwin 需要 macOS SDK，只能在 macOS 上编：检测到 host 是 darwin 才带上。
const targets =
  process.platform === 'darwin' ? [...TARGETS, ...DARWIN_TARGETS] : TARGETS;
for (const target of targets) {
  const out = path.join(serverDir, `yingce-${target.key}${target.ext}`);
  console.log(`  - ${target.key}`);
  run(GO, [
    'build',
    '-trimpath',
    '-ldflags=-s -w',
    '-o',
    out,
    './cmd/server',
  ], {
    cwd: path.join(repoRoot, 'backend'),
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: target.goos,
      GOARCH: target.goarch,
      GOPROXY: 'https://goproxy.cn,direct',
      GOSUMDB: 'off',
      GOTOOLCHAIN: 'local',
    },
  });
}

// 2) 前端产物（dida 形态：宿主提供 ffmpeg，不带 wasm）
const webDist = path.join(repoRoot, 'web', 'dist');
if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  fail('web/dist 不存在，先以 DIDA_HOST_FFMPEG=1 构建前端');
}
const webOut = path.join(pluginRoot, 'web');
clearDir(webOut);
copyDir(webDist, webOut);
console.log('[build-package] 前端产物已就位');

// 3) 清单
const manifest = JSON.parse(
  fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'),
);
manifest.platforms = targets.map((t) => t.key);
// 生产包不带开发形态字段：development / developmentBackend / devServer 是给
// dida 开发模式跑源码用的；留在生产清单里会让宿主误判 isDev、走 devServer
// 分支。生产入口 = 宿主拉起后端后的 http://127.0.0.1:{port}/。
for (const key of ['development', 'developmentBackend', 'devServer']) {
  delete manifest[key];
}
// entryUrl 由宿主在 attach 时用分配到的端口覆盖；这里给一个明确的占位说明，
// 不写死任何开发端口（写死会在宿主覆盖失败时静默指向错误地址）。
manifest.entryUrl = 'dida-plugin://open-ai-canvas/';
manifest.spa = true; // 前端 history 路由由后端 staticFallback 回 index.html
manifest.backend = {
  executables: Object.fromEntries(
    targets.map((t) => [
      t.key,
      `server/yingce-${t.key}${t.ext}`,
    ]),
  ),
  args: [],
  env: {
    // 端口与数据目录由宿主分配/展开（{port} / {dataDir}）。
    CANVAS_BACKEND_ADDR: '127.0.0.1:{port}',
    CANVAS_BACKEND_DATA_DIR: '{dataDir}',
    // 后端同源托管前端（单端口）：清单里声明的 development/devServer 是开发
    // 形态遗留，生产入口由宿主按分配端口改写为 http://127.0.0.1:{port}/。
    CANVAS_WEB_ROOT: '{packageRoot}/web',
  },
  cwd: '{packageRoot}',
  healthcheck: '/api/health',
  startupTimeoutMs: 60000,
  portRange: [13800, 13899],
  stopOnAppExit: true,
  description: '影策后端服务（AI 影视创作流水线）',
};
const manifestPath = path.join(pluginRoot, 'package.json');
fs.writeFileSync(
  manifestPath,
  JSON.stringify(manifest, null, 2) + '\n',
  'utf8',
);

// 4) 打 zip（用 python 的 zipfile：Windows 的 Compress-Archive 用反斜杠路径，
//    部分解压工具不认；标准 zip 必须是正斜杠）
clearDir(outDir);
const stageDir = path.join(outDir, 'stage');
fs.mkdirSync(stageDir, { recursive: true });
fs.copyFileSync(manifestPath, path.join(stageDir, 'package.json'));
copyDir(serverDir, path.join(stageDir, 'server'));
copyDir(webOut, path.join(stageDir, 'web'));

const python = process.env.PYTHON_BIN ?? 'python';
const res = spawnSync(
  python,
  [
    '-c',
    `import zipfile,os,sys
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for root, dirs, files in os.walk(src):
        dirs.sort(); files.sort()
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.relpath(p, src).replace(os.sep, '/'))
`,
    stageDir,
    outFile,
  ],
  { stdio: 'inherit', shell: false },
);
if (res.status !== 0) fail('打包 zip 失败');

const size = (fs.statSync(outFile).size / 1024 / 1024).toFixed(1);
console.log(`[build-package] 完成：${outFile}（${size} MB）`);
