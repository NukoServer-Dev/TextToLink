import { config as loadEnv } from "dotenv";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { RateLimiter } from "./rate-limit.js";
import { ShareStore } from "./store.js";

loadEnv({ quiet: true });

const config = loadConfig();
const store = new ShareStore(config.dbPath);

const createLimiter = new RateLimiter(
    "create",
    config.rateLimit.windowMs,
    config.rateLimit.createMax,
    config.rateLimit.maxEntries,
);
const readLimiter = new RateLimiter(
    "read",
    config.rateLimit.windowMs,
    config.rateLimit.readMax,
    config.rateLimit.maxEntries,
);

const app = createApp({ config, store, createLimiter, readLimiter });
const server = app.listen(config.port, config.host, () => {
    logger.info("server started", {
        port: config.port,
        host: config.host,
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
    });
});

const cleanupTimer = setInterval(() => {
    try {
        const removed = store.cleanup();
        const buckets = createLimiter.cleanup() + readLimiter.cleanup();
        if (removed > 0 || buckets > 0) {
            logger.info("cleanup finished", { expiredShares: removed, rateBuckets: buckets });
        }
    } catch (error) {
        logger.error("cleanup failed", { error: error instanceof Error ? error.message : String(error) });
    }
}, config.cleanupIntervalMs);
cleanupTimer.unref();

let shuttingDown = false;

function shutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });

    clearInterval(cleanupTimer);
    server.close((error) => {
        if (error) logger.error("error while closing server", { error: error.message });
        try {
            store.close();
        } catch (closeError) {
            logger.error("error while closing database", {
                error: closeError instanceof Error ? closeError.message : String(closeError),
            });
        }
        logger.info("shutdown complete");
        process.exit(error ? 1 : 0);
    });
    server.closeIdleConnections();

    const forceExitTimer = setTimeout(() => {
        logger.error("forced shutdown after timeout");
        process.exit(1);
    }, 10_000);
    forceExitTimer.unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (error) => {
    logger.error("uncaught exception", { error: error.message, stack: error.stack });
    shutdown("uncaughtException");
});
process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection", { reason: reason instanceof Error ? reason.message : String(reason) });
    shutdown("unhandledRejection");
});
