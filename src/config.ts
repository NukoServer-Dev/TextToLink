import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** プロジェクトルート（src/ と dist/ のどちらから実行しても同じ場所になる） */
export const projectRoot = path.resolve(moduleDir, "..");
export const publicDir = path.join(projectRoot, "public");

export interface AppConfig {
    port: number;
    host: string;
    dbPath: string;
    publicDir: string;
    /** reverse proxy 配下で完全な URL を生成するためのベース URL。未設定ならリクエストから推定する */
    baseUrl: string | null;
    maxTextLength: number;
    expiryHours: readonly number[];
    bodyLimit: string;
    trustProxy: boolean | number;
    forceHttps: boolean;
    logRequests: boolean;
    rateLimit: {
        windowMs: number;
        createMax: number;
        readMax: number;
        maxEntries: number;
    };
    cleanupIntervalMs: number;
    /** IP アドレスを DB に平文で保存しないためのハッシュ用ソルト */
    ipHashSalt: string;
}

function env(name: string): string | undefined {
    const value = process.env[name];
    return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
    const raw = env(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`${name} は ${min}〜${max} の整数で指定してください ( received: ${raw} )`);
    }
    return parsed;
}

function boolEnv(name: string, fallback: boolean): boolean {
    const raw = env(name);
    if (raw === undefined) return fallback;
    const normalized = raw.toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    throw new Error(`${name} は true / false で指定してください ( received: ${raw} )`);
}

function proxyEnv(): boolean | number {
    const raw = env("TRUST_PROXY");
    if (raw === undefined) return false;
    if (["true", "false"].includes(raw.toLowerCase())) return raw.toLowerCase() === "true";
    return intEnv("TRUST_PROXY", 1, 0, 100);
}

function numbersEnv(name: string, fallback: readonly number[]): readonly number[] {
    const raw = env(name);
    if (raw === undefined) return fallback;
    const values = raw.split(",").map((part) => Number(part.trim()));
    if (values.length === 0 || values.some((value) => !Number.isInteger(value) || value < 1 || value > 24 * 30)) {
        throw new Error(`${name} は 1〜720 の整数をカンマ区切りで指定してください ( received: ${raw} )`);
    }
    const unique = [...new Set(values)].sort((a, b) => a - b);
    return unique.length > 0 ? unique : fallback;
}

function baseUrlEnv(): string | null {
    const raw = env("BASE_URL");
    if (raw === undefined) return null;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error("BASE_URL は http:// または https:// から始まる有効な URL で指定してください");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("BASE_URL は http / https のみ対応しています");
    }
    if (url.username !== "" || url.password !== "") {
        throw new Error("BASE_URL にユーザー情報を含めることはできません");
    }
    return url.toString().replace(/\/+$/, "");
}

export function loadConfig(): AppConfig {
    const dbPathRaw = env("DB_PATH") ?? "save/shares.db";
    const windowMs = intEnv("RATE_LIMIT_WINDOW_MS", 60_000, 1_000, 3_600_000);

    return {
        port: intEnv("PORT", 3000, 1, 65_535),
        host: env("HOST") ?? "0.0.0.0",
        dbPath: path.isAbsolute(dbPathRaw) ? dbPathRaw : path.resolve(projectRoot, dbPathRaw),
        publicDir,
        baseUrl: baseUrlEnv(),
        maxTextLength: intEnv("MAX_TEXT_LENGTH", 2000, 1, 100_000),
        expiryHours: numbersEnv("EXPIRY_HOURS", [1, 3, 6, 24, 72]),
        // UTF-8 では 1 コードポイント最大 4 バイト。JSON のオーバーヘッドも見込む
        bodyLimit: `${Math.ceil((intEnv("MAX_TEXT_LENGTH", 2000, 1, 100_000) * 4) / 1024) + 2}kb`,
        trustProxy: proxyEnv(),
        forceHttps: boolEnv("FORCE_HTTPS", false),
        logRequests: boolEnv("LOG_REQUESTS", true),
        rateLimit: {
            windowMs,
            createMax: intEnv("CREATE_RATE_LIMIT_MAX", 10, 1, 100_000),
            readMax: intEnv("READ_RATE_LIMIT_MAX", 60, 1, 100_000),
            maxEntries: intEnv("RATE_LIMIT_MAX_ENTRIES", 20_000, 100, 1_000_000),
        },
        cleanupIntervalMs: intEnv("CLEANUP_INTERVAL_MS", 300_000, 10_000, 86_400_000),
        ipHashSalt: env("IP_HASH_SALT") ?? randomBytes(32).toString("hex"),
    };
}
