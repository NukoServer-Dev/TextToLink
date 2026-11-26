"use strict";

const byId = (id) => document.getElementById(id);

const state = {
    maxLength: 2000,
    countdownTimer: null,
};

const expiryLabels = {
    1: "1時間",
    3: "3時間",
    6: "6時間",
    12: "12時間",
    24: "24時間（1日）",
    48: "48時間（2日）",
    72: "72時間（3日）",
    168: "7日間",
    720: "30日間",
};

function fetchWithTimeout(url, options = {}, timeoutMs = 10_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function errorMessage(response, fallback) {
    try {
        const data = await response.json();
        if (data && typeof data.error === "string" && data.error !== "") return data.error;
    } catch {
        // JSON でない場合は既定のメッセージを使う
    }
    if (response.status === 429) return "アクセスが集中しています。しばらくしてからお試しください。";
    if (response.status >= 500) return "サーバーエラーが発生しました。しばらくしてからお試しください。";
    return fallback;
}

function formatDateTime(milliseconds) {
    const date = new Date(milliseconds);
    if (Number.isNaN(date.getTime())) return "不明";
    return new Intl.DateTimeFormat("ja-JP", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).format(date);
}

function formatDuration(milliseconds) {
    const total = Math.max(0, Math.floor(milliseconds / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;

    if (days > 0) return `${days}日 ${hours}時間`;
    if (hours > 0) return `${hours}時間 ${minutes}分 ${seconds}秒`;
    if (minutes > 0) return `${minutes}分 ${seconds}秒`;
    return `${seconds}秒`;
}

function startCountdown(expiresAt) {
    if (state.countdownTimer !== null) clearInterval(state.countdownTimer);
    const label = byId("countdown");

    const update = () => {
        const remaining = expiresAt - Date.now();
        if (remaining <= 0) {
            label.textContent = "有効期限が切れました";
            clearInterval(state.countdownTimer);
            state.countdownTimer = null;
            return;
        }
        label.textContent = `残り ${formatDuration(remaining)}`;
    };

    update();
    state.countdownTimer = setInterval(update, 1000);
}

function showMode(mode) {
    const isView = mode === "view";
    byId("create-view").hidden = isView;
    byId("view-view").hidden = !isView;
    document.title = isView ? "共有されたテキスト | TextToLink" : "TextToLink | 期限付きテキスト共有";
}

function showFormError(message) {
    const element = byId("form-error");
    element.textContent = message;
    element.hidden = false;
}

function showViewError(message) {
    byId("view-info").hidden = true;
    byId("view-error-message").textContent = message;
    byId("view-error").hidden = false;
    showMode("view");
}

function updateCounter() {
    const count = Array.from(byId("text").value).length;
    const counter = byId("counter");
    counter.textContent = `${count} / ${state.maxLength}`;
    counter.classList.toggle("over", count > state.maxLength);
}

async function loadConfig() {
    try {
        const response = await fetchWithTimeout("/api/config", {}, 5_000);
        if (!response.ok) return;
        const data = await response.json();

        if (Number.isInteger(data.maxTextLength) && data.maxTextLength > 0) {
            state.maxLength = data.maxTextLength;
            byId("text").maxLength = data.maxTextLength;
            updateCounter();
        }

        if (Array.isArray(data.expiryHours) && data.expiryHours.length > 0) {
            const select = byId("expiry");
            const options = data.expiryHours.map((hours) => {
                const option = document.createElement("option");
                option.value = String(hours);
                option.textContent = expiryLabels[hours] ?? `${hours}時間`;
                return option;
            });
            select.replaceChildren(...options);
            select.value = String(data.expiryHours.includes(24) ? 24 : data.expiryHours[0]);
        }
    } catch {
        // 設定取得に失敗しても画面の既定値で運用を続ける
    }
}

async function createLink(event) {
    event.preventDefault();
    byId("form-error").hidden = true;

    const text = byId("text").value;
    const length = Array.from(text).length;
    if (text.trim() === "") {
        showFormError("共有するテキストを入力してください。");
        return;
    }
    if (length > state.maxLength) {
        showFormError(`${state.maxLength}文字まで共有できます。`);
        return;
    }

    const button = byId("create-button");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = "作成中...";

    try {
        const response = await fetchWithTimeout("/api/create", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                text,
                expiryHours: Number(byId("expiry").value),
                oneTime: byId("one-time").checked,
            }),
        });

        if (!response.ok) {
            throw new Error(await errorMessage(response, "リンクを作成できませんでした。"));
        }

        const data = await response.json();
        if (typeof data.url !== "string" || typeof data.expiresAt !== "number") {
            throw new Error("作成結果が不正でした。もう一度お試しください。");
        }

        byId("share-url").value = data.url;
        const note = data.oneTime ? " このリンクは1回だけ閲覧できます。" : "";
        byId("result-meta").textContent = `${formatDateTime(data.expiresAt)} まで有効です。${note}`;
        byId("create-form").hidden = true;
        byId("result").hidden = false;
    } catch (error) {
        showFormError(error instanceof Error ? error.message : "エラーが発生しました。");
    } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
        button.textContent = "リンクを作成";
    }
}

async function copyToClipboard(value, button) {
    let copied = false;

    try {
        await navigator.clipboard.writeText(value);
        copied = true;
    } catch {
        // HTTP 環境や古いブラウザではフォールバックを試す
        const helper = document.createElement("textarea");
        helper.value = value;
        helper.setAttribute("readonly", "");
        helper.style.position = "fixed";
        helper.style.opacity = "0";
        document.body.appendChild(helper);
        helper.select();
        try {
            copied = document.execCommand("copy");
        } catch {
            copied = false;
        }
        helper.remove();
    }

    const original = button.textContent;
    button.textContent = copied ? "コピーしました" : "コピーできませんでした";
    setTimeout(() => {
        button.textContent = original;
    }, 1800);
}

async function loadShare(token) {
    try {
        const response = await fetchWithTimeout(`/api/shares/${encodeURIComponent(token)}`);

        if (!response.ok) {
            const message =
                response.status === 410
                    ? "このリンクは期限切れか、すでに閲覧されています。"
                    : response.status === 404
                      ? "共有が見つかりません。URL が正しいか確認してください。"
                      : await errorMessage(response, "テキストを読み込めませんでした。");
            showViewError(message);
            return;
        }

        const data = await response.json();
        if (typeof data.text !== "string" || typeof data.expiresAt !== "number") {
            showViewError("共有データの形式が不正です。");
            return;
        }

        byId("shared-text").textContent = data.text;
        const expiresAtElement = byId("expires-at");
        expiresAtElement.textContent = formatDateTime(data.expiresAt);
        expiresAtElement.dateTime = new Date(data.expiresAt).toISOString();
        byId("one-time-note").hidden = data.oneTime !== true;
        showMode("view");
        startCountdown(data.expiresAt);
    } catch (error) {
        const message =
            error instanceof Error && error.name === "AbortError"
                ? "読み込みがタイムアウトしました。もう一度お試しください。"
                : "テキストを読み込めませんでした。";
        showViewError(message);
    }
}

function init() {
    byId("text").addEventListener("input", updateCounter);
    byId("create-form").addEventListener("submit", createLink);

    byId("reset-button").addEventListener("click", () => {
        byId("create-form").reset();
        byId("result").hidden = true;
        byId("create-form").hidden = false;
        byId("form-error").hidden = true;
        updateCounter();
        byId("text").focus();
    });

    document.querySelectorAll("[data-copy-target]").forEach((button) => {
        button.addEventListener("click", () => {
            const target = byId(button.dataset.copyTarget);
            if (target === null) return;
            const value = target instanceof HTMLInputElement ? target.value : target.textContent ?? "";
            copyToClipboard(value, button);
        });
    });

    const token = new URLSearchParams(window.location.search).get("k");
    if (token !== null && token !== "") {
        showMode("view");
        if (/^[A-Za-z0-9_-]{22}$/.test(token)) {
            loadShare(token);
        } else {
            showViewError("リンクが不正です。URL 全体が正しいか確認してください。");
        }
        return;
    }

    showMode("create");
    updateCounter();
    loadConfig();
}

document.addEventListener("DOMContentLoaded", init);
