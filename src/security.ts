import { createHash } from "node:crypto";
import type { Request } from "express";

/** IP を平文で保存せず、プライバシーに配慮した識別子に変換する */
export function hashIp(ip: string, salt: string): string {
    return createHash("sha256").update(salt).update(ip).digest("hex");
}
