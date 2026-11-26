import express, {
    type ErrorRequestHandler,
    type Express,
    type NextFunction,
    type Request,
    type Response,
} from "express";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";
import type { RateLimiter } from "./rate-limit.js";
import { hashIp } from "./security.js";
import { TOKEN_PATTERN, type ShareStore } from "./store.js";

export interface AppDependencies {
    config: AppConfig;
    store: ShareStore;
    createLimiter: RateLimiter;
    readLimiter: RateLimiter;
}

const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join("; ");

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clientIpKey(req: Request, config: AppConfig): string {
    return hashIp(req.ip ?? "unknown", config.ipHashSalt);
}

function safeHost(req: Request, fallback: string): string {
    const host = req.get("host");
    if (host === undefined || host.length > 253 || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) return fallback;
    return host;
}

function shareUrl(req: Request, config: AppConfig, token: string): string {
    const origin = config.baseUrl ?? `${req.protocol}://${safeHost(req, `localhost:${config.port}`)}`;
    return `${origin}/share?k=${encodeURIComponent(token)}`;
}

function remainingSeconds(expiresAt: number): number {
    return Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
}

function applyRateHeaders(res: Response, limiter: string, allowed: boolean, remaining: number, retryAfter: number): void {
    res.setHeader("X-RateLimit-Limit", limiter);
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    if (!allowed && retryAfter > 0) res.setHeader("Retry-After", String(retryAfter));
}

export function createApp({ config, store, createLimiter, readLimiter }: AppDependencies): Express {
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", config.trustProxy);

    app.use((req, res, next) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
        res.setHeader("Content-Security-Policy", CSP);
        if (req.secure || config.forceHttps) {
            res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
        }
        next();
    });

    app.use((req, res, next) => {
        const startedAt = process.hrtime.bigint();
        res.on("finish", () => {
            if (!config.logRequests) return;
            const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
            // トークンやクエリ文字列はログに残さない
            const safePath = req.path.replace(/[A-Za-z0-9_-]{22}/g, ":token");
            logger.info("request", {
                method: req.method,
                path: safePath,
                status: res.statusCode,
                durationMs: Number(durationMs.toFixed(1)),
                ipHash: clientIpKey(req, config).slice(0, 12),
            });
        });
        next();
    });

    app.use("/api", (_req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
    });
    app.use(express.json({ limit: config.bodyLimit, strict: true }));

    // 静的ファイルは public/ 配下のみ。ルート全体を公開しないこと。
    app.use(
        express.static(config.publicDir, {
            index: false,
            dotfiles: "ignore",
            // ETag による再検証は有効にしつつ、デプロイ直後の古い JS 参照を防ぐ
            maxAge: 0,
            fallthrough: true,
            setHeaders(res, filePath) {
                if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-store");
            },
        }),
    );

    const serveIndex = (req: Request, res: Response, next: NextFunction): void => {
        res.setHeader("Cache-Control", "no-store");
        res.sendFile(path.join(config.publicDir, "index.html"), (error) => {
            if (error) next(error);
        });
    };

    app.get("/", serveIndex);
    app.get("/share", serveIndex);

    app.get("/api/config", (_req, res) => {
        res.json({
            maxTextLength: config.maxTextLength,
            expiryHours: config.expiryHours,
        });
    });

    app.get("/api/health", (_req, res) => {
        res.json({
            status: "ok",
            now: Date.now(),
            activeShares: store.countActive(),
        });
    });

    app.post("/api/create", (req, res) => {
        const ipKey = clientIpKey(req, config);
        const limit = createLimiter.check(ipKey);
        applyRateHeaders(res, String(config.rateLimit.createMax), limit.allowed, limit.remaining, limit.retryAfterSeconds);
        if (!limit.allowed) {
            res.status(429).json({ error: "作成回数の上限に達しました。しばらくしてからお試しください。" });
            return;
        }

        const body: unknown = req.body;
        if (!isRecord(body)) {
            res.status(400).json({ error: "JSON オブジェクトを送信してください。" });
            return;
        }

        const text = body.text;
        if (typeof text !== "string" || text.trim().length === 0) {
            res.status(400).json({ error: "共有するテキストを入力してください。" });
            return;
        }
        if (Array.from(text).length > config.maxTextLength) {
            res.status(400).json({ error: `${config.maxTextLength}文字まで共有できます。` });
            return;
        }

        const expiryHours = body.expiryHours;
        if (typeof expiryHours !== "number" || !config.expiryHours.includes(expiryHours)) {
            res.status(400).json({ error: "保存期間が不正です。" });
            return;
        }

        const oneTime = body.oneTime ?? false;
        if (typeof oneTime !== "boolean") {
            res.status(400).json({ error: "閲覧回数の指定が不正です。" });
            return;
        }

        const expiresAt = Date.now() + expiryHours * 3_600_000;
        try {
            const token = store.create({
                text,
                expiresAt,
                oneTime,
                creatorIpHash: ipKey,
            });
            res.status(201).json({
                url: shareUrl(req, config, token),
                token,
                expiresAt,
                expiresInSeconds: remainingSeconds(expiresAt),
                oneTime,
            });
        } catch (error) {
            logger.error("failed to create share", { error: error instanceof Error ? error.message : String(error) });
            res.status(500).json({ error: "リンクを作成できませんでした。しばらくしてからお試しください。" });
        }
    });

    app.get("/api/shares/:token", (req, res) => {
        const ipKey = clientIpKey(req, config);
        const limit = readLimiter.check(ipKey);
        applyRateHeaders(res, String(config.rateLimit.readMax), limit.allowed, limit.remaining, limit.retryAfterSeconds);
        if (!limit.allowed) {
            res.status(429).json({ error: "アクセスが集中しています。しばらくしてからお試しください。" });
            return;
        }

        const token = req.params.token;
        if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
            res.status(400).json({ error: "リンクが不正です。" });
            return;
        }

        try {
            const result = store.read(token);
            switch (result.kind) {
                case "ok": {
                    const expiresAt = result.share.expires_at;
                    res.json({
                        text: result.share.text,
                        expiresAt,
                        remainingSeconds: remainingSeconds(expiresAt),
                        oneTime: result.share.max_reads !== null,
                    });
                    return;
                }
                case "expired":
                case "consumed":
                    res.status(410).json({ error: "このリンクは既に無効です。" });
                    return;
                case "not_found":
                    res.status(404).json({ error: "共有が見つかりません。" });
                    return;
            }
        } catch (error) {
            logger.error("failed to read share", { error: error instanceof Error ? error.message : String(error) });
            res.status(500).json({ error: "テキストを読み込めませんでした。" });
        }
    });

    app.use((_req, res) => {
        res.status(404).json({ error: "見つかりません。" });
    });

    const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
        if (res.headersSent) return;

        const candidate = error as { status?: unknown; statusCode?: unknown; type?: unknown };
        const isPayloadTooLarge = candidate.status === 413 || candidate.statusCode === 413 || candidate.type === "entity.too.large";
        const isBadRequest = candidate.status === 400 || candidate.statusCode === 400 || error instanceof SyntaxError;
        const status = isPayloadTooLarge ? 413 : isBadRequest ? 400 : 500;

        if (status === 500) {
            logger.error("unhandled request error", {
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
            });
        }

        const message =
            status === 413
                ? "送信するデータが大きすぎます。"
                : status === 400
                  ? "リクエストの形式が不正です。"
                  : "サーバーエラーが発生しました。";
        res.status(status).json({ error: message });
    };
    app.use(errorHandler);

    return app;
}
