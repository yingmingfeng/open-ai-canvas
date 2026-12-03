/**
 * 打包影策的 dida 生产插件包——**按平台出单包**。
 *
 * 产出 `dida-plugin/dist/open-ai-canvas-<平台>.dida-plugin.zip`，例如：
 *   open-ai-canvas-win32-x64.dida-plugin.zip
 *     package.json          清单（platforms=[当前平台]，backend.executables 只含它）
 *     server/yingce-win32-x64.exe
 *     web/                  前端产物（跨平台共用，但每个包里各存一份）
 *     plugin-packages/      官方协议插件包（后端启动必需；已剔除支付插件）
 *
 * 为什么一个平台一个包：后端是 80~160MB 的 Go 二进制，四个平台塞进一个 zip
 * 会让每个用户都下载 4 份、其中 3 份永远用不上（原 1.9.0 包 ≈ 4 平台全量）。
 * 单包后体积降到 1/3 左右，且清单里的 platforms 与实际内容一致，宿主不会
 * 因为「清单说支持 4 个平台、包里只有 1 个」而误判可安装性。
 *
 * 前置：
 *   1. `web/dist` 已按 dida 形态构建（DIDA_HOST_FFMPEG=1，不带 ffmpeg-core.wasm）
 *   2. 本机有 Go 工具链（默认 D://go1.27.4//bin//go.exe，可用 GO_BIN 覆盖）
 *
 * 用法：
 *   node dida-plugin/scripts/build-package.mjs                # 只打当前平台（推荐）
 *   node dida-plugin/scripts/build-package.mjs --all          # 打全部可交叉编译的平台
 *   node dida-plugin/scripts/build-package.mjs --target=linux-x64
 *   node dida-plugin/scripts/build-package.mjs --no-smoke     # 跳过启动自检
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, '..');
const repoRoot = path.resolve(pluginRoot, '..');
const outDir = path.join(pluginRoot, 'dist');

/** 平台键 → Go 目标三元组（与 dida 清单的 platform 键一致）。 */
const PLATFORMS = {
  'win32-x64': { goos: 'windows', goarch: 'amd64', ext: '.exe' },
  'win32-arm64': { goos: 'windows', goarch: 'arm64', ext: '.exe' },
  'linux-x64': { goos: 'linux', goarch: 'amd64', ext: '' },
  'linux-arm64': { goos: 'linux', goarch: 'arm64', ext: '' },
  'darwin-arm64': { goos: 'darwin', goarch: 'arm64', ext: '' },
  'darwin-x64': { goos: 'darwin', goarch: 'amd64', ext: '' },
};

/**
 * 为什么默认只打本机平台，而不是四个平台一起：
 *
 * 后端用 `gorm.io/driver/sqlite`（底层 `mattn/go-sqlite3`），**必须 cgo**。
 * 交叉编译到别的 OS/架构需要目标平台的 C 工具链，本机只有 mingw64（Windows
 * amd64）——`CGO_ENABLED=0` 出来的后端启动即退出（SQLite 是 stub），
 * 装了也是白屏。所以：本机平台用 cgo 真编，跨平台明确拒绝，除非调用方
 * 显式 `--allow-cgo-less` 表示「我知道那个平台的包没有 SQLite」。
 */
const CROSS_TARGETS = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'];

const GO = process.env.GO_BIN ?? 'D://go1.27.4//bin//go.exe';

function fail(message) {
  console.error(`[build-package] ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`[build-package] ${message}`);
}

function hostPlatformKey() {
  return `${process.platform}-${process.arch}`;
}

/** 解析命令行：默认只打本机平台。 */
function resolveTargets(argv) {
  const flags = argv.slice(2);
  if (flags.includes('--all')) {
    return process.platform === 'darwin'
      ? [...CROSS_TARGETS, 'darwin-arm64', 'darwin-x64']
      : CROSS_TARGETS;
  }
  const picked = flags
    .filter((flag) => flag.startsWith('--target='))
    .map((flag) => flag.slice('--target='.length));
  if (picked.length) return picked;
  return [hostPlatformKey()];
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

/** 清空目录（先改名再删：直接递归删大目录容易撞上删除守卫 / 文件占用）。 */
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

/**
 * 拷官方协议插件包（`plugin-packages/*.yingce-plugin`）。
 *
 * 为什么必须带：后端启动时 `officialPluginPackageDir()` 找不到这个目录就直接
 * 返回错误 → 进程退出（宿主只看到「后端已退出（code=1）」）。它是模型渠道
 * 目录与各厂商协议实现的来源，不是可选项。
 *
 * 为什么只拷 `.yingce-plugin` 且跳过 `official-payment-*`：
 * - 同目录下的子目录是这些包的**打包源**，运行时用不到；
 * - 5 个 `official-payment-*` 占 85MB（整个目录 86MB），是给服务器部署用的
 *   支付回调插件，本地单机插件场景没有公网回调，装了也用不上。
 */
function copyOfficialPackages(from, to) {
  fs.mkdirSync(to, { recursive: true });
  let copied = 0;
  let skipped = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.yingce-plugin')) continue;
    if (lower.startsWith('official-payment-')) {
      skipped += 1;
      continue;
    }
    fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
    copied += 1;
  }
  return { copied, skipped };
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : fs.statSync(full).size;
  }
  return total;
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(0));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

async function probe(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    return { ok: response.status < 500, status: response.status, type: response.headers.get('content-type') ?? '', body: await response.text() };
  } catch {
    return null;
  }
}

/**
 * 启动自检：把**即将打进包里的那个二进制**真跑一遍。
 *
 * 为什么必须做：这个包的核心就是一个预编译二进制，而它最容易在构建环节坏掉
 * （编译被中断、工具链参数不对、拷贝过程截断）。坏掉的二进制在 Windows 上
 * 表现为「此应用无法在你的电脑上运行」/ Node 里 `spawn EFTYPE`，而打包脚本
 * 只检查「文件存在」是看不出来的——上一次就是这么把 157MB 的坏二进制发出去的。
 *
 * 判据：`/api/health` 返回 < 500，且 `CANVAS_WEB_ROOT` 生效时 `/` 返回 HTML
 * （证明同源托管前端这条链路也通了）。
 */
async function smokeTest(exePath, options) {
  const { webRoot, officialDir } = options;
  const port = await freePort();
  if (!port) fail('自检失败：拿不到空闲端口');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yingce-smoke-'));
  const child = spawn(exePath, [], {
    cwd: path.dirname(path.dirname(exePath)),
    env: {
      ...process.env,
      CANVAS_BACKEND_ADDR: `127.0.0.1:${port}`,
      CANVAS_BACKEND_DATA_DIR: dataDir,
      CANVAS_WEB_ROOT: webRoot,
      CANVAS_OFFICIAL_PLUGIN_DIR: officialDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => (logs += String(chunk)));
  child.stderr?.on('data', (chunk) => (logs += String(chunk)));
  let spawnError = null;
  child.once('error', (error) => {
    spawnError = error;
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  let health = null;
  try {
    while (Date.now() < deadline) {
      if (spawnError) break;
      if (child.exitCode !== null) break;
      health = await probe(`${base}/api/health`);
      if (health?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!health?.ok) {
      const reason = spawnError
        ? `进程无法启动（${spawnError.code ?? spawnError.message}）`
        : child.exitCode !== null
          ? `进程已退出（code=${child.exitCode}）`
          : '90s 内 /api/health 未就绪';
      fail(`自检失败：${reason}\n--- 后端输出 ---\n${logs.trim() || '(无输出)'}`);
    }
    const index = await probe(`${base}/`);
    if (!index?.ok || !index.type.includes('text/html')) {
      fail(
        `自检失败：静态托管未生效（GET / 返回 ${index ? `${index.status} ${index.type}` : '连不上'}）`,
      );
    }
    log(`  自检通过：/api/health ${health.status} · / ${index.status} ${index.type}`);
  } finally {
    killTree(child);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* 临时数据目录删不掉不影响出包 */
    }
  }
}

/** 清单：从开发清单派生生产清单，只写进 stage，不改源文件。 */
function buildManifest(devManifest, key, exeRel) {
  const manifest = structuredClone(devManifest);
  // 生产包不带开发形态字段：development / developmentBackend / devServer 是给
  // dida 开发模式跑源码用的；留在生产清单里会让宿主误判 isDev、走 devServer
  // 分支（表现为「装了生产包却去连 13721」）。
  for (const field of ['development', 'developmentBackend', 'devServer']) {
    delete manifest[field];
  }
  // 入口由宿主在 attach 时用分配到的端口覆盖为 http://127.0.0.1:{port}/；
  // 这里给包内静态路径占位（宿主只接受 http(s) 或包内相对路径，写死端口会在
  // 覆盖失败时静默指向错误地址）。
  manifest.entryUrl = 'web/index.html';
  manifest.spa = true; // history 路由由后端 staticFallback 回 index.html
  manifest.platforms = [key];
  manifest.backend = {
    executables: { [key]: exeRel },
    args: [],
    env: {
      // 端口与数据目录由宿主分配/展开（{port} / {dataDir}）。
      CANVAS_BACKEND_ADDR: '127.0.0.1:{port}',
      CANVAS_BACKEND_DATA_DIR: '{dataDir}',
      // 后端同源托管前端（单端口）：插件标签只加载宿主给的 loopback 地址，
      // 前端 `/api/*` 相对请求必须打到同一个端口的 Go 后端。
      CANVAS_WEB_ROOT: '{packageRoot}/web',
      // 官方协议插件包目录：后端启动时找不到就报错退出，必须随包带上。
      CANVAS_OFFICIAL_PLUGIN_DIR: '{packageRoot}/plugin-packages',
    },
    cwd: '{packageRoot}',
    healthcheck: '/api/health',
    startupTimeoutMs: 60000,
    portRange: [13800, 13899],
    stopOnAppExit: true,
    description: '影策后端服务（AI 影视创作流水线，同源托管前端）',
  };
  return manifest;
}

function makeZip(stageDir, outFile) {
  const python = process.env.PYTHON_BIN ?? 'python';
  // 用 python 的 zipfile：Windows 的 Compress-Archive 写反斜杠路径，部分解压
  // 工具不认；标准 zip 必须是正斜杠。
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
}

async function main() {
  const argv = process.argv;
  const flags = argv.slice(2);
  const smoke = !flags.includes('--no-smoke');
  const allowCgoLess = flags.includes('--allow-cgo-less');
  const targets = resolveTargets(argv);
  for (const key of targets) {
    if (!PLATFORMS[key]) fail(`未知平台：${key}（可选：${Object.keys(PLATFORMS).join('、')}）`);
  }

  // 1) 前端产物必须已就位
  const webDist = path.join(repoRoot, 'web', 'dist');
  if (!fs.existsSync(path.join(webDist, 'index.html'))) {
    fail('web/dist 不存在，先以 DIDA_HOST_FFMPEG=1 构建前端');
  }
  const wasm = path.join(webDist, 'assets', 'ffmpeg-core.wasm');
  if (fs.existsSync(wasm)) {
    log('警告：web/dist 里还有 ffmpeg-core.wasm（约 31MB），说明不是 dida 形态构建');
  }

  const devManifest = JSON.parse(
    fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'),
  );
  const serverDir = path.join(pluginRoot, 'server');
  fs.mkdirSync(serverDir, { recursive: true });

  const results = [];
  for (const key of targets) {
    const platform = PLATFORMS[key];
    const native = key === hostPlatformKey();
    if (!native && !allowCgoLess) {
      fail(
        `${key} 不是本机平台（${hostPlatformKey()}）：后端依赖 cgo（mattn/go-sqlite3），` +
          `交叉编译需要目标平台的 C 工具链。请在目标系统上跑本脚本；` +
          `确实要出一个「SQLite 不可用」的包时加 --allow-cgo-less。`,
      );
    }
    const exeName = `yingce-${key}${platform.ext}`;
    const exePath = path.join(serverDir, exeName);
    log(`[${key}] 编译后端…（cgo=${native ? 'on' : 'off'}）`);
    run(
      GO,
      [
        'build',
        // -s -w 剥符号表与 DWARF：不剥的包会大近一倍，且实测这种带 23 个
        // 长名 section 的 PE 在当前 Windows 上直接被系统拒载（ERROR_BAD_EXE_FORMAT）。
        '-trimpath',
        '-ldflags=-s -w',
        '-o',
        exePath,
        './cmd/server',
      ],
      {
        cwd: path.join(repoRoot, 'backend'),
        env: {
          ...process.env,
          // SQLite 走 mattn/go-sqlite3：CGO_ENABLED=0 编出来的是 stub，后端
          // 启动第一件事就失败退出（数据目录都不会创建）。
          CGO_ENABLED: native ? '1' : '0',
          GOOS: platform.goos,
          GOARCH: platform.goarch,
          GOPROXY: 'https://goproxy.cn,direct',
          GOSUMDB: 'off',
          GOTOOLCHAIN: 'local',
          // 不要设 GOFLAGS=-mod=mod：它会绕过本地模块缓存去重新解析依赖，
          // 曾导致编译卡在写 .partial 文件的权限锁上（CPU 零增长）。
          GOFLAGS: '',
        },
      },
    );
    const exeSize = fs.statSync(exePath).size;
    log(`[${key}] 后端 ${mb(exeSize)}`);

    // 2) 组装 stage（每个平台一个独立 stage，避免混进别的平台的二进制）
    const stageDir = path.join(outDir, `stage-${key}`);
    clearDir(stageDir);
    copyDir(webDist, path.join(stageDir, 'web'));
    fs.mkdirSync(path.join(stageDir, 'server'), { recursive: true });
    const exeRel = `server/${exeName}`;
    fs.copyFileSync(exePath, path.join(stageDir, exeRel));
    const official = copyOfficialPackages(
      path.join(repoRoot, 'plugin-packages'),
      path.join(stageDir, 'plugin-packages'),
    );
    log(
      `[${key}] 官方协议插件 ${official.copied} 个（跳过支付 ${official.skipped} 个）`,
    );
    const manifest = buildManifest(devManifest, key, exeRel);
    fs.writeFileSync(
      path.join(stageDir, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8',
    );

    // 3) 启动自检（用 stage 里那份二进制 + stage 里的 web，和真实运行一致）
    if (smoke) {
      log(`[${key}] 启动自检…`);
      await smokeTest(path.join(stageDir, exeRel), {
        webRoot: path.join(stageDir, 'web'),
        officialDir: path.join(stageDir, 'plugin-packages'),
      });
    }

    // 4) 打 zip
    const outFile = path.join(outDir, `open-ai-canvas-${key}.dida-plugin.zip`);
    makeZip(stageDir, outFile);
    const zipSize = fs.statSync(outFile).size;
    results.push({ key, exe: exeSize, zip: zipSize, file: path.basename(outFile) });
    log(`[${key}] 完成：${path.basename(outFile)}（${mb(zipSize)}）`);
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  log('汇总：');
  for (const item of results) {
    log(`  ${item.file}  后端 ${mb(item.exe)} · 包 ${mb(item.zip)}`);
  }
}

main().catch((error) => fail(error?.stack ?? String(error)));
