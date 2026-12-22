export type ErrorCode =
  | "INVALID_INPUT" | "NOT_FOUND" | "AMBIGUOUS_NAME" | "READ_ONLY" | "UNSUPPORTED"
  | "DUPLICATE_CREATE" | "IDEMPOTENCY_CONFLICT" | "AUTHENTICATION" | "FORBIDDEN"
  | "RATE_LIMITED" | "DAILY_EXPENSE_LIMIT" | "PRO_REQUIRED" | "API_ERROR"
  | "NETWORK_ERROR" | "INVALID_RESPONSE";

export class SplitwiseError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly context: { status?: number; details?: unknown; retry_after_seconds?: number } = {},
  ) {
    super(message);
    this.name = "SplitwiseError";
  }

  toJSON() {
    return { code: this.code, message: this.message, ...this.context };
  }
}

function messages(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (value && typeof value === "object") return Object.values(value).flatMap(messages);
  return [];
}

function hasErrors(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value && typeof value === "object") return Object.values(value).some(hasErrors);
  return value !== undefined && value !== null && value !== false;
}

export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header?.trim()) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const time = Date.parse(header);
  return Number.isNaN(time) ? undefined : Math.max(0, time - now);
}

export function responseError(status: number, body: unknown, retryMs?: number): SplitwiseError | undefined {
  const obj = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const details = obj.errors ?? obj.error ?? obj.message;
  if (status >= 200 && status < 300 && obj.success !== false && !hasErrors(obj.errors) && !hasErrors(obj.error)) {
    return;
  }
  const upstream = messages(details).join("; ");
  const search = [upstream, ...[obj.error_code, obj.code].flatMap(messages)].join(" ").replace(/_/g, " ");
  if (/daily.{0,45}(expense|add).{0,20}limit|daily.{0,30}limit|expense.{0,25}limit.{0,20}(today|day)|\d+ expenses (per|a|each) day|maximum.{0,30}expenses.{0,25}(today|day)/i.test(search)) {
    return new SplitwiseError("DAILY_EXPENSE_LIMIT", "Splitwise reports a daily expense limit. Try again after it resets or check your account's Pro options.", { status, details });
  }
  if (/pro required|requires?.{0,30}(splitwise )?pro|only.{0,30}(splitwise )?pro|upgrade.{0,30}(splitwise )?pro|pro subscription/i.test(search)) {
    return new SplitwiseError("PRO_REQUIRED", "Splitwise requires Pro for this action or account.", { status, details });
  }
  const codes: Partial<Record<number, ErrorCode>> = {
    401: "AUTHENTICATION", 403: "FORBIDDEN", 404: "NOT_FOUND", 429: "RATE_LIMITED",
  };
  const message = upstream || ({
    401: "Splitwise rejected the API key.",
    403: "Splitwise denied access.",
    404: "Splitwise could not find the requested resource.",
    429: "Splitwise is rate limiting requests. Try again later.",
  } as Partial<Record<number, string>>)[status] || `Splitwise rejected the request (HTTP ${status}).`;
  return new SplitwiseError(codes[status] ?? "API_ERROR", message, {
    status, details, retry_after_seconds: retryMs === undefined ? undefined : Math.ceil(retryMs / 1000),
  });
}
