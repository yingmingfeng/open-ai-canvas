package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"yingce/backend/internal/database"
	"yingce/backend/internal/handler"
	"yingce/backend/internal/logging"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
	"yingce/backend/internal/updaterclient"

	"github.com/gin-gonic/gin"
)

func main() {
	logConfig, err := logging.ConfigFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	logging.Setup(logConfig)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		// 不能用 log.Fatal：logging.Setup 把标准库 log 的级别降到 WARN，而
		// log.Fatal 内部走的是 Info 级 Print —— 启动失败会被直接过滤掉，进程
		// 静默 exit 1（宿主侧只能看到「后端已退出（code=1）」、日志空白）。
		slog.Error("backend exited with error", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	dataDir := env("CANVAS_BACKEND_DATA_DIR", "data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return err
	}
	db, err := database.Open(database.Config{
		Driver:  env("CANVAS_DATABASE_DRIVER", "sqlite"),
		DSN:     os.Getenv("DATABASE_URL"),
		DataDir: dataDir,
	})
	if err != nil {
		return err
	}
	if err := database.ConfigurePool(db); err != nil {
		return err
	}
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	defer sqlDB.Close()
	autoMigrate, err := envBool("CANVAS_AUTO_MIGRATE", true)
	if err != nil {
		return err
	}
	if autoMigrate {
		err = database.MigrateSchema(db)
	} else {
		err = database.RequireSchemaVersion(db)
	}
	if err != nil {
		return err
	}

	repo := repository.New(db)
	addr := env("CANVAS_BACKEND_ADDR", ":8080")
	svc := service.New(repo, dataDir)
	if updaterToken := strings.TrimSpace(os.Getenv("CANVAS_UPDATER_TOKEN")); updaterToken != "" {
		svc.ConfigureUpdateManager(updaterclient.New(env("CANVAS_UPDATER_SOCKET", "/run/open-ai-canvas-updater/updater.sock"), updaterToken))
	}
	defer svc.Close()
	if err := svc.ValidateRuntime(); err != nil {
		return err
	}
	if err := svc.EnsureSystemChannelModels(); err != nil {
		return err
	}
	if err := svc.EnsureDefaultUserGroup(); err != nil {
		return err
	}
	if err := svc.EnsureDefaultPromptTemplates(); err != nil {
		return err
	}
	if _, err := svc.EnsureBundledEcommerceKnowledge(); err != nil {
		return err
	}
	if err := svc.EnsureBuiltinProjectWorkflowTemplate(); err != nil {
		return err
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		return err
	}
	if err := svc.EnsureSkillPackages(); err != nil {
		return err
	}
	if err := svc.EnsureBuiltinTools(); err != nil {
		return err
	}
	if err := ensureBuiltinWorkbenchCatalog(svc); err != nil {
		return err
	}
	// Initialize the shipped domains and industry dictionary before accepting
	// requests so a failed upgrade cannot serve an incomplete knowledge catalog.
	if report, err := svc.EnsureBuiltinEcommerceKnowledge(); err != nil {
		return fmt.Errorf("initialize builtin ecommerce knowledge: %w", err)
	} else {
		slog.Info("builtin ecommerce knowledge ready", "shipped", report.Shipped, "inserted", len(report.Inserted), "updated", len(report.Updated), "unchanged", report.Unchanged, "preservedLocal", len(report.PreservedLocal))
	}
	if report, err := svc.EnsureIndustryTaxonomyKnowledge(); err != nil {
		return fmt.Errorf("initialize industry taxonomy knowledge: %w", err)
	} else {
		slog.Info("industry taxonomy ready", "shipped", report.Shipped, "inserted", report.Inserted, "installed", report.AlreadyInstalled)
	}
	if summary, err := svc.MigrateLegacyStorage(); err != nil {
		slog.Warn("storage migration skipped after error", "error", err)
	} else if summary.Backup != "" {
		slog.Info("storage migration completed", "tasks", summary.Tasks, "assets", summary.Assets, "projects", summary.Projects, "backup", summary.Backup)
	}
	r := gin.New()
	// 访问日志：成功的查询类请求只在 debug 级别输出，避免轮询和列表查询把日志打爆。
	r.Use(logging.AccessLog(redactCanvasSharePath), logging.Recovery())
	r.Use(handler.RequestCorrelationMiddleware())
	corsMiddleware, err := cors()
	if err != nil {
		return err
	}
	r.Use(corsMiddleware)
	handler.ConfigureRuntime(svc)
	api := r.Group("/api")
	status := newSystemStatus(db, svc)
	registerSystemStatusRoutes(api, status)
	handler.RegisterOAuthCallbackRoutes(r, svc)
	handler.RegisterCanvasAPI(api, svc)
	proxyNoRoute := handler.SystemProxyNoRouteHandler(svc)
	// dida 插件版：后端同源托管前端静态产物。独立部署（web dev server 分开跑）
	// 时 CANVAS_WEB_ROOT 不设，行为与上游完全一致。
	// 生产插件包里前端在 <packageRoot>/web，由清单 backend.env 传入。
	if webRoot := strings.TrimSpace(os.Getenv("CANVAS_WEB_ROOT")); webRoot != "" {
		r.NoRoute(staticFallback(webRoot, proxyNoRoute))
	} else {
		r.NoRoute(proxyNoRoute)
	}

	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	workerTimeout, err := envDuration("CANVAS_SHUTDOWN_TIMEOUT", 10*time.Minute)
	if err != nil {
		_ = listener.Close()
		return err
	}
	httpServer := &http.Server{Handler: r, ReadHeaderTimeout: 10 * time.Second}
	svc.StartWorker()
	// 启动后回填存量视频的播放副本转码（幂等，无待处理项即退出）。
	go svc.BackfillPlaybackTranscodes()
	// 启动后为本地存储中尺寸未知的存量视频补探测宽高（有界、幂等；对象存储视频在短剧投送时按需修复）。
	go svc.BackfillVideoResourceDimensions(ctx)
	status.markStarted()
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpServer.Serve(listener) }()
	slog.Info("backend listening", "addr", addr)

	var serveFailure error
	select {
	case <-ctx.Done():
	case err := <-serveErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveFailure = fmt.Errorf("HTTP 服务异常退出：%w", err)
		}
	}

	status.beginDrain()
	var shutdownFailures []error
	if serveFailure != nil {
		shutdownFailures = append(shutdownFailures, serveFailure)
	}
	httpShutdownCtx, httpShutdownCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer httpShutdownCancel()
	if err := httpServer.Shutdown(httpShutdownCtx); err != nil {
		_ = httpServer.Close()
		shutdownFailures = append(shutdownFailures, fmt.Errorf("关闭 HTTP 服务：%w", err))
	}
	workerCtx, workerCancel := context.WithTimeout(context.Background(), workerTimeout)
	defer workerCancel()
	if err := svc.StopWorker(workerCtx); err != nil {
		shutdownFailures = append(shutdownFailures, fmt.Errorf("等待后台任务退出：%w", err))
	}
	if err := errors.Join(shutdownFailures...); err != nil {
		return err
	}
	slog.Info("backend stopped gracefully")
	return nil
}

func ensureBuiltinWorkbenchCatalog(svc *service.Service) error {
	return svc.EnsureBuiltinWorkbenchCatalog()
}

func redactCanvasSharePath(path string) string {
	const prefix = "/api/public/canvas-shares/"
	if !strings.HasPrefix(path, prefix) {
		return path
	}
	remainder := strings.TrimPrefix(path, prefix)
	if index := strings.IndexByte(remainder, '/'); index >= 0 {
		return prefix + ":token" + remainder[index:]
	}
	return prefix + ":token"
}

func env(key string, fallback string) string {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	return value
}

func envBool(key string, fallback bool) (bool, error) {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback, nil
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("%s 必须是 true 或 false", key)
	}
	return parsed, nil
}

func envDuration(key string, fallback time.Duration) (time.Duration, error) {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback, nil
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed <= 0 {
		return 0, fmt.Errorf("%s 必须是正数时长，例如 10m", key)
	}
	return parsed, nil
}

const corsAllowedHeaders = "Accept, Content-Type, Authorization, X-Requested-With, X-Canvas-Scene, X-Idempotency-Key, X-Canvas-Expected-User, X-Canvas-Trace-ID, X-Canvas-Upstream-URL, X-Canvas-Upstream-Format, X-Canvas-Upstream-Base-URL"

const corsAllowedMethods = "GET, POST, PUT, PATCH, DELETE, OPTIONS"

type corsPolicy struct {
	origins  map[string]struct{}
	allowAny bool
}

func cors() (gin.HandlerFunc, error) {
	policy, err := parseCORSPolicy(os.Getenv("CANVAS_CORS_ORIGINS"))
	if err != nil {
		return nil, err
	}
	return func(c *gin.Context) {
		if isPublicCacheableResourceCORSRequest(c) {
			// 匿名只读媒体签名接口不依赖 Cookie 鉴权；固定输出 ACAO:* 并省略 Vary: Origin，
			// 使普通标签加载与带 Origin 的 fetch 共享同一份边缘缓存副本。
			c.Header("Access-Control-Allow-Origin", "*")
		} else {
			origin := strings.TrimSpace(c.GetHeader("Origin"))
			if origin != "" && !allowedOriginWithPolicy(c, origin, policy) {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "data": nil, "msg": "不允许的跨域来源"})
				return
			}
			if origin != "" {
				c.Header("Access-Control-Allow-Origin", origin)
				c.Header("Access-Control-Allow-Credentials", "true")
				c.Header("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
			}
		}
		c.Header("Access-Control-Allow-Headers", corsAllowedHeaders)
		c.Header("Access-Control-Expose-Headers", "X-Request-ID, X-Canvas-Trace-ID, X-Diagnostic-Bundle-ID, X-Diagnostic-Schema-Version")
		c.Header("Access-Control-Allow-Methods", corsAllowedMethods)
		c.Header("Access-Control-Max-Age", "86400")
		if c.Request.Method == "OPTIONS" {
			c.AbortWithStatus(204)
			return
		}
		c.Next()
	}, nil
}

func isPublicCacheableResourceCORSRequest(c *gin.Context) bool {
	if !strings.HasPrefix(c.Request.URL.Path, "/api/public/resources/") {
		return false
	}
	switch c.Request.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	default:
		return false
	}
}

func allowedOrigin(c *gin.Context, origin string) bool {
	policy, err := parseCORSPolicy(os.Getenv("CANVAS_CORS_ORIGINS"))
	if err != nil {
		return false
	}
	return allowedOriginWithPolicy(c, origin, policy)
}

func parseCORSPolicy(raw string) (corsPolicy, error) {
	policy := corsPolicy{origins: make(map[string]struct{})}
	for _, value := range strings.Split(raw, ",") {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if value == "*" {
			policy.allowAny = true
			continue
		}
		normalized, err := normalizeCORSOrigin(value)
		if err != nil {
			return corsPolicy{}, fmt.Errorf("CANVAS_CORS_ORIGINS contains invalid origin %q: %w", value, err)
		}
		policy.origins[normalized] = struct{}{}
	}
	return policy, nil
}

func normalizeCORSOrigin(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", fmt.Errorf("origin is empty")
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || parsed.User != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", fmt.Errorf("origin must be an http or https origin")
	}
	if parsed.Path != "" && parsed.Path != "/" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("origin must not contain a path, query, or fragment")
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host), nil
}

func allowedOriginWithPolicy(c *gin.Context, origin string, policy corsPolicy) bool {
	normalizedOrigin, err := normalizeCORSOrigin(origin)
	if err != nil {
		return false
	}
	parsed, err := url.Parse(normalizedOrigin)
	if err != nil {
		return false
	}
	requestHost := c.Request.Host
	if forwardedHost := strings.TrimSpace(c.GetHeader("X-Forwarded-Host")); forwardedHost != "" {
		requestHost = strings.TrimSpace(strings.Split(forwardedHost, ",")[0])
	}
	if strings.EqualFold(parsed.Host, strings.TrimSpace(requestHost)) {
		return true
	}
	if policy.allowAny {
		return true
	}
	if _, ok := policy.origins[normalizedOrigin]; ok {
		return true
	}
	if len(policy.origins) > 0 {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	return (host == "localhost" || host == "127.0.0.1" || host == "::1") && (parsed.Scheme == "http" || parsed.Scheme == "https")
}

// staticFallback 在 dida 插件形态下由后端同源托管前端静态产物：
//   - 真实存在的文件（assets/*.js、图片等）直接由 http.FileServer 提供；
//   - 前端路由（history 模式的 SPA 路径）回退到 index.html；
//   - /api/* 仍交给上游的 SystemProxyNoRouteHandler（短渠道代理），不受影响。
//
// 为什么要同源：插件标签只加载一个 loopback 地址（宿主分配的端口），前端的
// `/api/*` 相对请求必须打到同一个端口的 Go 后端；前端单独另起一个 dev server
// 就回到了「两个端口」的开发形态，无法作为单端口的生产包分发。
func staticFallback(webRoot string, proxy gin.HandlerFunc) gin.HandlerFunc {
	root := filepath.Clean(webRoot)
	fileServer := http.FileServer(http.Dir(root))
	return func(c *gin.Context) {
		p := c.Request.URL.Path
		// API 路径（含短渠道代理 /api/<channel>/<path>）始终走原逻辑。
		if strings.HasPrefix(p, "/api/") {
			proxy(c)
			return
		}
		// 防目录穿越：清理后的路径必须仍在 root 内，且不是以 /.. 开头。
		rel := strings.TrimPrefix(filepath.Clean(p), string(filepath.Separator))
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			c.Status(http.StatusNotFound)
			return
		}
		full := filepath.Join(root, rel)
		if info, err := os.Stat(full); err == nil && !info.IsDir() {
			// 文件存在：让 FileServer 按原路径提供（它会自己再拼一次 root）。
			c.Request.URL.Path = p
			fileServer.ServeHTTP(c.Writer, c.Request)
			return
		}
		// SPA fallback：前端路由 / 首页都回 index.html。
		indexPath := filepath.Join(root, "index.html")
		if info, err := os.Stat(indexPath); err == nil && !info.IsDir() {
			http.ServeFile(c.Writer, c.Request, indexPath)
			return
		}
		proxy(c)
	}
}
