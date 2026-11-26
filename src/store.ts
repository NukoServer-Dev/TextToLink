import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** randomBytes(16).toString("base64url") の長さ。URL に安全な文字のみで構成される */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export interface ShareRow {
    token: string;
    text: string;
    expires_at: number;
    created_at: number;
    read_count: number;
    max_reads: number | null;
}

export interface CreateShareInput {
    text: string;
    expiresAt: number;
    oneTime: boolean;
    creatorIpHash: string;
}

export type ReadResult =
    | { kind: "ok"; share: ShareRow }
    | { kind: "expired" }
    | { kind: "consumed" }
    | { kind: "not_found" };

function isUniqueViolation(error: unknown): boolean {
    const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
    return code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

function toShareRow(value: unknown): ShareRow | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const row = value as Record<string, unknown>;
    if (
        typeof row.token !== "string" ||
        typeof row.text !== "string" ||
        typeof row.expires_at !== "number" ||
        typeof row.created_at !== "number" ||
        typeof row.read_count !== "number"
    ) {
        return undefined;
    }
    return {
        token: row.token,
        text: row.text,
        expires_at: row.expires_at,
        created_at: row.created_at,
        read_count: row.read_count,
        max_reads: typeof row.max_reads === "number" ? row.max_reads : null,
    };
}

/**
 * SQLite への永続化を担当する層。
 * 1 回限りの閲覧は BEGIN IMMEDIATE のトランザクションで原子的に処理する。
 */
export class ShareStore {
    private readonly db: DatabaseSync;
    private readonly insertStatement: ReturnType<DatabaseSync["prepare"]>;
    private readonly selectStatement: ReturnType<DatabaseSync["prepare"]>;
    private readonly deleteStatement: ReturnType<DatabaseSync["prepare"]>;
    private readonly markReadStatement: ReturnType<DatabaseSync["prepare"]>;
    private readonly deleteExpiredStatement: ReturnType<DatabaseSync["prepare"]>;
    private readonly countActiveStatement: ReturnType<DatabaseSync["prepare"]>;

    constructor(dbPath: string) {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        this.db = new DatabaseSync(dbPath);

        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            CREATE TABLE IF NOT EXISTS shares (
                token TEXT PRIMARY KEY NOT NULL,
                text TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                creator_ip_hash TEXT NOT NULL,
                read_count INTEGER NOT NULL DEFAULT 0,
                max_reads INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_shares_expires_at ON shares(expires_at);
        `);

        this.insertStatement = this.db.prepare(`
            INSERT INTO shares (token, text, expires_at, created_at, creator_ip_hash, max_reads)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        this.selectStatement = this.db.prepare(`
            SELECT token, text, expires_at, created_at, read_count, max_reads
            FROM shares WHERE token = ?
        `);
        this.deleteStatement = this.db.prepare("DELETE FROM shares WHERE token = ?");
        this.markReadStatement = this.db.prepare("UPDATE shares SET read_count = read_count + 1 WHERE token = ?");
        this.deleteExpiredStatement = this.db.prepare("DELETE FROM shares WHERE expires_at <= ?");
        this.countActiveStatement = this.db.prepare("SELECT COUNT(*) AS count FROM shares WHERE expires_at > ?");
    }

    /** 衝突しても作り直せるように、トークン生成は呼び出し側でリトライする */
    create(input: CreateShareInput): string {
        const now = Date.now();
        let lastError: unknown;

        for (let attempt = 0; attempt < 5; attempt += 1) {
            const token = randomBytes(16).toString("base64url");
            try {
                this.insertStatement.run(
                    token,
                    input.text,
                    input.expiresAt,
                    now,
                    input.creatorIpHash,
                    input.oneTime ? 1 : null,
                );
                return token;
            } catch (error) {
                if (!isUniqueViolation(error)) throw error;
                lastError = error;
            }
        }

        throw new Error("共有トークンを生成できませんでした", { cause: lastError });
    }

    read(token: string): ReadResult {
        const now = Date.now();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = toShareRow(this.selectStatement.get(token));
            if (row === undefined) {
                this.db.exec("ROLLBACK");
                return { kind: "not_found" };
            }

            if (row.expires_at <= now) {
                this.deleteStatement.run(token);
                this.db.exec("COMMIT");
                return { kind: "expired" };
            }

            if (row.max_reads !== null && row.read_count >= row.max_reads) {
                this.db.exec("COMMIT");
                return { kind: "consumed" };
            }

            if (row.max_reads !== null) {
                // 1 回限りの共有は閲覧と同時に削除する（コミット前に削除して競合を防ぐ）
                this.deleteStatement.run(token);
            } else {
                this.markReadStatement.run(token);
            }

            this.db.exec("COMMIT");
            return { kind: "ok", share: row };
        } catch (error) {
            try {
                this.db.exec("ROLLBACK");
            } catch {
                // 既にロールバック済み、または接続エラー。元の例外を優先する
            }
            throw error;
        }
    }

    /** 期限切れレコードを削除し、削除件数を返す */
    cleanup(now: number = Date.now()): number {
        const result = this.deleteExpiredStatement.run(now);
        return Number(result.changes);
    }

    countActive(now: number = Date.now()): number {
        const row = this.countActiveStatement.get(now) as { count?: unknown } | undefined;
        return typeof row?.count === "number" ? row.count : 0;
    }

    close(): void {
        this.db.close();
    }
}
