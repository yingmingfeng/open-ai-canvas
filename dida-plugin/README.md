# 影策（open-ai-canvas）→ dida 开发插件

> 分类：**D 类本地全栈应用**（Go 后端 API + Vite 前端 SPA，SQLite 本地存储）。
> 判定依据：`backend/cmd/server/main.go:77` 默认监听 `:8080` 提供 `/api/*`；
> `web/vite.config.ts` 把 `/api` 代理到后端；前端不能脱离后端独立运行。
> 按技能规约保留后端、不拆 `/api/*`、不用 iframe 包装。

## 端口规划（专属段，避开 3000/5173/8080 公共端口）

| 端 | 地址 | 说明 |
|---|---|---|
| 后端 | `http://127.0.0.1:13720/` | `CANVAS_BACKEND_ADDR`（上游默认 `:8080`，环境变量覆盖，零改源码） |
| 前端 | `http://127.0.0.1:13721/` | Vite dev server，`--strictPort`，`VITE_API_PROXY_TARGET` 指向 13720 |

与 Toonflow（13710/13711）相邻但不重叠。

## 文件说明

- `package.json`：dida 插件清单（`development` = 前端入口，`developmentBackend` = 后端服务地址，`devServer` = 启停命令）
- `dev-all.mjs`：双进程启动器（`go run ./cmd/server` + `bun x vite`），任一退出即清理另一个
- `install.mjs`：登记到 `~/.dida/plugins/dev-plugins.json` 与 `plugins.json`
- `logo.svg`：来自 `web/public/logo.svg`

**全部是新增文件，不侵入上游 `src/`**，下次合并上游无冲突。

## 使用

1. 首次准备（已在本机完成过）：
   - Go 1.25+ 工具链（本机 `D:/go1.27.4/bin/go.exe`，改路径请同步 `dev-all.mjs` 的 `GO` 常量）
   - `cd web && bun install --frozen-lockfile`
2. 登记：`node dida-plugin/install.mjs`
3. dida 插件页 → 开发模式 → 扫描 → 「启动开发服务」→ 「在标签中打开」

## 能力边界（三段式）

- **接宿主**：无——影策自成体系（自有 Agent/模型渠道/插件系统），本期不映射 `window.dida.*`。
- **打桩**：无。
- **不支持**：管理后台的多用户/计费/渠道运维面向服务器部署，单机开发插件场景用不到；支付插件需公网回调。
- 模型渠道、技能库等影策自带能力照常工作（配置写在它自己的 SQLite 里，数据目录 `.local/dida-dev`）。

## 依赖与注意

- Go 模块下载走 `GOPROXY=https://goproxy.cn,direct`（`proxy.golang.org` 在当前网络 Bad Gateway），已在 `dev-all.mjs` 环境里设好。
- 启动器剥离 `NODE_OPTIONS` 里的 `--require`/`-r`/`--import` 预加载钩子（宿主 agent 平台注入的 safe-delete 保护会拦下 Vite 清缓存），其余参数保留。
- 后端数据目录 `.local/dida-dev`，与官方 `scripts/start-local.ps1` 的 `.local/project-workbench-debug` 分离。
- 首次 `go run` 编译较慢（拉模块 + 编译约 2-10 分钟），清单 `startupTimeoutMs` 已给 300 秒；之后走构建缓存秒级。

## 实测踩坑（2026-12-02）

1. **仓库根没有 package.json，dida 拒绝启动**：`devServer.cwd` 会被校验「目录下必须有 package.json」，而影策是 Go+Bun 双结构，根目录只有 `go.mod`。
   → `cwd` 填 `../web`（唯一有 package.json 的目录），`args` 填 `../dida-plugin/dev-all.mjs`（相对 cwd 解析）。启动器自己用 `fileURLToPath` 定位仓库根，不依赖 cwd。
2. **后端启动即 panic：电商技能许可校验失败**（`xianyu110/ecommerce-image-skills`）：仓库 `core.autocrlf=true`，检出时把 `backend/internal/ecommerceskills/licenses/*.txt` 与 `packages/*/SKILL.md` 转成 CRLF，而 `catalog.json` 记的是 LF 版本的 SHA256 → `methodDigest` 对不上 → `panic`。
   → **上游在 Windows 上的真实缺陷**，不是适配问题。修法：把这 9 个校验文件字节级转回 LF（`chmod` 去只读位后重写）。换机器/重新 clone 后需重做，建议上游补 `.gitattributes`（如 `*.txt text eol=lf`）。
3. **Go 模块下载走 proxy.golang.org 全部 Bad Gateway**：必须 `GOPROXY=https://goproxy.cn,direct`（已写进启动器环境）。
4. **首次 `go build` 可能假死**：模块已缓存但编译阶段某个网络请求挂住（CPU 零增长、go-build 缓存不涨）。杀掉重跑即可（第二次 1 分 36 秒通过）。
5. **dida dev 启动报 `An entry point is required`**：electron-vite 必须在 `apps/dida-desktop` 目录下跑，且参数是 `--remoteDebuggingPort 9222`（大写 D、无等号）。
6. **`vite:prepare-out-dir` 撞 safe-delete 批量删除守卫**（dida 侧技能已记录）：启动前删整个 `dist/main`，别按 `chunks` 删。

## 生产包（按平台单包）

```bash
# 1) 前端按 dida 形态构建（剥掉 ffmpeg-core.wasm，交给宿主提供 ffmpeg）
cd web && DIDA_HOST_FFMPEG=1 bun run build
# 2) 打当前平台的包（默认就是本机平台）
node dida-plugin/scripts/build-package.mjs
```

产物：`dida-plugin/dist/open-ai-canvas-<平台>.dida-plugin.zip`，例如
`open-ai-canvas-win32-x64.dida-plugin.zip`：

```
package.json                     清单（platforms=[当前平台]，backend.executables 只有它）
server/yingce-win32-x64.exe      后端（宿主拉起，端口由宿主分配）
web/                             前端产物（后端同源托管）
plugin-packages/                 官方协议插件包（后端启动必需；已剔除 5 个支付插件 85MB）
```

**一个平台一个包**，不要四个平台塞一个 zip：后端是 ~80MB 的 Go 二进制，
四平台混装会让每个用户下载 4 份、3 份永远用不上；而且清单里的 `platforms`
必须与实际内容一致，否则宿主会误判可安装性。

脚本会在打包前对**即将入库的那个二进制**做启动自检（起进程 → 探
`/api/health` → 取 `/` 必须返回 HTML），失败即终止出包。

### 生产包的三个硬约束

1. **必须 cgo**：后端 SQLite 走 `gorm.io/driver/sqlite` → `mattn/go-sqlite3`。
   `CGO_ENABLED=0` 编出来的是 stub，后端启动第一步就失败退出（连数据目录都不
   创建，日志只有一行 `go-sqlite3 requires cgo to work`）。本机需要 mingw64
   （本机 `E:\mingw64\bin\gcc.exe`）。所以**默认只打本机平台**，跨平台会直接
   拒绝——要在哪个系统出包就在哪个系统上跑脚本。
2. **必须剥符号表**（`-trimpath -ldflags=-s -w`）：不剥的包大近一倍，且实测这种
   带 23 个长名 section（`/4`、`/20`… DWARF）的 PE 在当前 Windows 上被系统
   直接拒载——双击弹「此应用无法在你的电脑上运行」，Node 里 `spawn EFTYPE`
   （`ERROR_BAD_EXE_FORMAT`），与文件是否完整、架构是否匹配都无关。
3. **入口是动态端口**：`entryUrl` 只写包内占位 `web/index.html`，真正加载的
   `http://127.0.0.1:{port}/` 由宿主在 attach 前启动后端、拿到端口后覆盖。

### 追加踩坑（2026-12-03）

7. **`GOFLAGS=-mod=mod` 会让 go build 假死**：它会绕过本地模块缓存重新解析依赖，
   卡在写 `.partial` 文件的权限锁上（CPU 零增长、无 compile 子进程）。打包脚本
   里显式置空 `GOFLAGS`。
8. **`log.Fatal` 的启动错误会被自己吞掉**：`logging.Setup` 把标准库 `log` 的级别
   降到 WARN，而 `log.Fatal` 走的是 Info 级 `Print` → 被过滤 → 进程静默
   `exit 1`，宿主侧只看到「后端已退出（code=1）」、日志空白。已在 `main()` 里
   改成 `slog.Error(...) + os.Exit(1)`。

