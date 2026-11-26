type LogLevel = "info" | "warn" | "error";

function write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    const entry = {
        time: new Date().toISOString(),
        level,
        message,
        ...(meta ?? {}),
    };
    const line = JSON.stringify(entry);
    if (level === "error") {
        process.stderr.write(`${line}\n`);
    } else {
        process.stdout.write(`${line}\n`);
    }
}

export const logger = {
    info(message: string, meta?: Record<string, unknown>): void {
        write("info", message, meta);
    },
    warn(message: string, meta?: Record<string, unknown>): void {
        write("warn", message, meta);
    },
    error(message: string, meta?: Record<string, unknown>): void {
        write("error", message, meta);
    },
};
