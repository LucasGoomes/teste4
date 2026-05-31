export class HttpTimeoutError extends Error {
    url;
    timeoutMs;
    constructor({ url, timeoutMs }) {
        super(`request timed out after ${timeoutMs}ms`);
        this.name = "HttpTimeoutError";
        this.url = url;
        this.timeoutMs = timeoutMs;
    }
}
export class HttpNetworkError extends Error {
    url;
    constructor({ url, message }) {
        super(message);
        this.name = "HttpNetworkError";
        this.url = url;
    }
}
export class HttpResponseTooLargeError extends Error {
    url;
    status;
    maxBytes;
    declaredBytes;
    constructor({ url, status, maxBytes, declaredBytes }) {
        super(declaredBytes === undefined
            ? `response exceeded ${maxBytes} bytes`
            : `response content-length ${declaredBytes} exceeds ${maxBytes} bytes`);
        this.name = "HttpResponseTooLargeError";
        this.url = url;
        this.status = status;
        this.maxBytes = maxBytes;
        if (declaredBytes !== undefined)
            this.declaredBytes = declaredBytes;
    }
}
export function normalizeTimeoutMs(timeoutMs, fallbackMs) {
    const rawTimeout = Number(timeoutMs);
    return Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : fallbackMs);
}
export function normalizeMaxBytes(maxBytes, fallbackBytes) {
    const raw = Number(maxBytes);
    return Math.max(0, Math.floor(Number.isFinite(raw) ? raw : fallbackBytes));
}
function declaredContentLengthBytes(headers) {
    const raw = headers.get("content-length")?.trim();
    if (!raw)
        return null;
    const declared = Number(raw);
    return Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
}
async function readResponseTextWithLimit(args) {
    const declaredBytes = declaredContentLengthBytes(args.res.headers);
    if (declaredBytes !== null && declaredBytes > args.maxBytes) {
        await args.res.body?.cancel().catch(() => undefined);
        throw new HttpResponseTooLargeError({
            url: args.url,
            status: args.res.status,
            maxBytes: args.maxBytes,
            declaredBytes,
        });
    }
    if (!args.res.body) {
        const text = await args.res.text();
        if (new TextEncoder().encode(text).byteLength > args.maxBytes) {
            throw new HttpResponseTooLargeError({ url: args.url, status: args.res.status, maxBytes: args.maxBytes });
        }
        return text;
    }
    const reader = args.res.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            total += value.byteLength;
            if (total > args.maxBytes) {
                await reader.cancel(`response exceeded ${args.maxBytes} bytes`);
                throw new HttpResponseTooLargeError({ url: args.url, status: args.res.status, maxBytes: args.maxBytes });
            }
            text += decoder.decode(value, { stream: true });
        }
    }
    finally {
        reader.releaseLock();
    }
    text += decoder.decode();
    return text;
}
/**
 * Race a promise against a timeout. Falls back to 30 s for non-finite
 * timeoutMs values; enforces a minimum of 1 ms. The internal timer is
 * unref'd so it never keeps the process alive on its own.
 */
export async function withTimeout(promise, timeoutMs, label) {
    const effectiveTimeout = normalizeTimeoutMs(timeoutMs, 30_000);
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: timed out after ${effectiveTimeout}ms`)), effectiveTimeout);
        if (typeof timer?.unref === "function")
            timer.unref();
    });
    try {
        return await Promise.race([promise, timeout]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export async function fetchWithTimeout({ url, method = "GET", headers = {}, body, timeoutMs = 15_000, }) {
    const controller = new AbortController();
    const effectiveTimeout = normalizeTimeoutMs(timeoutMs, 15_000);
    const timeout = setTimeout(() => controller.abort(), effectiveTimeout);
    try {
        return await fetch(String(url), {
            method,
            headers,
            ...(body === undefined ? {} : { body }),
            signal: controller.signal,
        });
    }
    catch (e) {
        if (e && typeof e === "object" && "name" in e && e.name === "AbortError") {
            throw new HttpTimeoutError({ url: String(url), timeoutMs: effectiveTimeout });
        }
        const msg = e instanceof Error ? e.message : String(e);
        throw new HttpNetworkError({ url: String(url), message: msg || "network error" });
    }
    finally {
        clearTimeout(timeout);
    }
}
export async function fetchJson({ url, method = "POST", headers = {}, body, timeoutMs = 15_000, maxResponseBytes, }) {
    const controller = new AbortController();
    const effectiveTimeout = normalizeTimeoutMs(timeoutMs, 15_000);
    const effectiveMaxResponseBytes = normalizeMaxBytes(maxResponseBytes, 1_000_000);
    const timeout = setTimeout(() => controller.abort(), effectiveTimeout);
    const requestUrl = String(url);
    try {
        const res = await fetch(requestUrl, {
            method,
            headers,
            ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
            signal: controller.signal,
        });
        const text = await readResponseTextWithLimit({ res, url: requestUrl, maxBytes: effectiveMaxResponseBytes });
        let json = null;
        try {
            json = text ? JSON.parse(text) : null;
        }
        catch {
            json = null;
        }
        return { ok: res.ok, status: res.status, json, text };
    }
    catch (e) {
        if (e && typeof e === "object" && "name" in e && e.name === "AbortError") {
            throw new HttpTimeoutError({ url: requestUrl, timeoutMs: effectiveTimeout });
        }
        if (e instanceof HttpResponseTooLargeError)
            throw e;
        const msg = e instanceof Error ? e.message : String(e);
        throw new HttpNetworkError({ url: requestUrl, message: msg || "network error" });
    }
    finally {
        clearTimeout(timeout);
    }
}
//# sourceMappingURL=http.mjs.map