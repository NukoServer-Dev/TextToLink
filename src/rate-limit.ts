interface RateBucket {
    count: number;
    resetAt: number;
}

export interface RateLimitResult {
    allowed: boolean;
    remaining: number;
    retryAfterSeconds: number;
}

/**
 * プロセス内でのシンプルな固定ウィンドウレート制限。
 * 複数インスタンス構成では Redis 等の共有ストアに置き換えること。
 */
export class RateLimiter {
    private readonly buckets = new Map<string, RateBucket>();

    constructor(
        private readonly name: string,
        private readonly windowMs: number,
        private readonly max: number,
        private readonly maxEntries: number,
    ) {}

    check(key: string, now: number = Date.now()): RateLimitResult {
        const cacheKey = `${this.name}:${key}`;
        let bucket = this.buckets.get(cacheKey);

        if (bucket === undefined || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + this.windowMs };
            this.buckets.set(cacheKey, bucket);
            if (this.buckets.size > this.maxEntries) this.evictExpired(now);
        }

        if (bucket.count >= this.max) {
            return {
                allowed: false,
                remaining: 0,
                retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
            };
        }

        bucket.count += 1;
        return { allowed: true, remaining: this.max - bucket.count, retryAfterSeconds: 0 };
    }

    cleanup(now: number = Date.now()): number {
        return this.evictExpired(now);
    }

    clear(): void {
        this.buckets.clear();
    }

    private evictExpired(now: number): number {
        let removed = 0;
        for (const [key, bucket] of this.buckets) {
            if (bucket.resetAt <= now) {
                this.buckets.delete(key);
                removed += 1;
            }
        }

        // 攻撃などでエントリが溢れた場合は、古いものから破棄してメモリ使用量を抑える
        while (this.buckets.size > this.maxEntries) {
            const oldest = this.buckets.keys().next();
            if (oldest.done === true) break;
            this.buckets.delete(oldest.value);
            removed += 1;
        }

        return removed;
    }
}
