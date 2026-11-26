import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { RateLimiter } from "../dist/rate-limit.js";
import { ShareStore } from "../dist/store.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "texttolink-test-"));
const dbPath = path.join(tempDir, "test.db");
const config = {
    ...loadConfig(),
    dbPath,
    port: 0,
    logRequests: false,
    rateLimit: { windowMs: 60_000, createMax: 100, readMax: 100, maxEntries: 1_000 },
};

let store;
let server;
let origin;
const createLimiter = new RateLimiter("create", 60_000, 100, 1_000);
const readLimiter = new RateLimiter("read", 60_000, 100, 1_000);

async function postShare(body) {
    return fetch(`${origin}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

before(async () => {
    store = new ShareStore(dbPath);
    const app = createApp({ config, store, createLimiter, readLimiter });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    server.closeAllConnections?.();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test("共有を作成して読み取れる", async () => {
    const response = await postShare({ text: "秘密のメモ\n二行目", expiryHours: 1 });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.match(created.url, /\/share\?k=[A-Za-z0-9_-]{22}$/);
    assert.equal(created.expiresAt > Date.now(), true);

    const read = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).text, "秘密のメモ\n二行目");
});

test("上限いっぱいの日本語テキストも受け付ける", async () => {
    const response = await postShare({ text: "あ".repeat(config.maxTextLength), expiryHours: 1 });
    assert.equal(response.status, 201);
});

test("不正な入力は拒否される", async () => {
    const empty = await postShare({ text: "   ", expiryHours: 1 });
    assert.equal(empty.status, 400);

    const tooLong = await postShare({ text: "a".repeat(config.maxTextLength + 1), expiryHours: 1 });
    assert.equal(tooLong.status, 400);

    const badExpiry = await postShare({ text: "hello", expiryHours: 99999 });
    assert.equal(badExpiry.status, 400);

    const badToken = await fetch(`${origin}/api/shares/invalid-token`);
    assert.equal(badToken.status, 400);
});

test("1回限りの共有は2回目で無効になる", async () => {
    const created = await (await postShare({ text: "ワンタイム", expiryHours: 1, oneTime: true })).json();
    const first = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).oneTime, true);

    const second = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(second.status, 404);
});

test("期限切れの共有は410を返し、読み取り時に削除される", async () => {
    const created = await (await postShare({ text: "期限切れ", expiryHours: 1 })).json();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE shares SET expires_at = ? WHERE token = ?").run(Date.now() - 1_000, created.token);
    db.close();

    const response = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(response.status, 410);

    const second = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(second.status, 404);
});

test("未読の期限切れ共有はクリーンアップで削除される", async () => {
    const created = await (await postShare({ text: "放置された共有", expiryHours: 1 })).json();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE shares SET expires_at = ? WHERE token = ?").run(Date.now() - 1_000, created.token);
    db.close();

    assert.equal(store.cleanup(), 1);
    const response = await fetch(`${origin}/api/shares/${created.token}`);
    assert.equal(response.status, 404);
});

test("HTMLとセキュリティヘッダーが返る", async () => {
    const [index, sharePage] = await Promise.all([fetch(origin), fetch(`${origin}/share?k=test`)]);
    assert.equal(index.status, 200);
    assert.equal(sharePage.status, 200);
    assert.equal(index.headers.get("cache-control"), "no-store");
    assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(await index.text(), /TextToLink/);
});

test("作成レート制限を超えると429になる", async (t) => {
    const rateDbPath = path.join(tempDir, "rate.db");
    const rateStore = new ShareStore(rateDbPath);
    const app = createApp({
        config: { ...config, dbPath: rateDbPath, rateLimit: { ...config.rateLimit, createMax: 1 } },
        store: rateStore,
        createLimiter: new RateLimiter("create", 60_000, 1, 1_000),
        readLimiter: new RateLimiter("read", 60_000, 100, 1_000),
    });
    const rateServer = app.listen(0, "127.0.0.1");
    await once(rateServer, "listening");
    const rateOrigin = `http://127.0.0.1:${rateServer.address().port}`;

    t.after(async () => {
        await new Promise((resolve) => rateServer.close(resolve));
        rateStore.close();
    });

    const first = await fetch(`${rateOrigin}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "one", expiryHours: 1 }),
    });
    assert.equal(first.status, 201);

    const second = await fetch(`${rateOrigin}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "two", expiryHours: 1 }),
    });
    assert.equal(second.status, 429);
    assert.equal(Number(second.headers.get("retry-after")) > 0, true);
});
