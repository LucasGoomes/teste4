export declare class HttpTimeoutError extends Error {
    url: string;
    timeoutMs: number;
    constructor({ url, timeoutMs }: {
        url: string;
        timeoutMs: number;
    });
}
export declare class HttpNetworkError extends Error {
    url: string;
    constructor({ url, message }: {
        url: string;
        message: string;
    });
}
export declare class HttpResponseTooLargeError extends Error {
    url: string;
    status: number;
    maxBytes: number;
    declaredBytes?: number;
    constructor({ url, status, maxBytes, declaredBytes }: {
        url: string;
        status: number;
        maxBytes: number;
        declaredBytes?: number;
    });
}
export declare function normalizeTimeoutMs(timeoutMs: number, fallbackMs: number): number;
export declare function normalizeMaxBytes(maxBytes: number | undefined, fallbackBytes: number): number;
/**
 * Race a promise against a timeout. Falls back to 30 s for non-finite
 * timeoutMs values; enforces a minimum of 1 ms. The internal timer is
 * unref'd so it never keeps the process alive on its own.
 */
export declare function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T>;
export declare function fetchWithTimeout({ url, method, headers, body, timeoutMs, }: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    timeoutMs?: number;
}): Promise<Response>;
export declare function fetchJson({ url, method, headers, body, timeoutMs, maxResponseBytes, }: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    timeoutMs?: number;
    maxResponseBytes?: number;
}): Promise<{
    ok: boolean;
    status: number;
    json: any;
    text: string;
}>;
//# sourceMappingURL=http.d.mts.map