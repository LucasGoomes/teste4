export const DEVICE_AUTH_POLL_INTERVAL_MS = 2_500;
export const DEVICE_AUTH_RATE_LIMIT_BACKOFF_MS = 5_000;

export function isDeviceAuthPollRateLimitError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bRATE_LIMITED\b/i.test(message) || /\bHTTP\s*429\b/i.test(message);
}
