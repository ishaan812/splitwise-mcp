import { SplitwiseError, responseError, retryAfterMs } from "./errors.js";
import type { Category, Comment, Currency, Expense, ExpenseFilter, ExpensePatch, Friend, Group, NewExpense, Person } from "./types.js";

const BASE_URL = "https://secure.splitwise.com/api/v3.0/";
const DUPLICATE_WINDOW_MS = 600_000;
const MAX_RETRY_WAIT_MS = 15_000;

type ClientOptions = {
  apiKey: string;
  readOnly?: boolean;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

type CreateAttempt = { key?: string; pending: boolean; expires: number; expenseId?: number };

function field<T>(body: Record<string, unknown>, key: string, shape: "array" | "object"): T {
  const value = body[key];
  if (shape === "array" ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) {
    throw new SplitwiseError("INVALID_RESPONSE", `Splitwise did not return the expected '${key}' field.`);
  }
  return value as T;
}

function expenseFromWrite(body: Record<string, unknown>): Expense {
  const [expense] = field<Expense[]>(body, "expenses", "array");
  if (!expense || !Number.isSafeInteger(expense.id)) {
    throw new SplitwiseError("INVALID_RESPONSE", "Splitwise did not return the written expense. Check Splitwise before retrying.");
  }
  return expense;
}

function idPath(path: string, id: number, minimum = 1): string {
  if (!Number.isSafeInteger(id) || id < minimum) throw new SplitwiseError("INVALID_INPUT", "Invalid Splitwise ID.");
  return `${path}/${id}`;
}

export class SplitwiseClient {
  readonly readOnly: boolean;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #creates = new Map<string, CreateAttempt>();

  constructor(options: ClientOptions) {
    if (typeof options.apiKey !== "string" || !/^\S+$/.test(options.apiKey.trim())) {
      throw new SplitwiseError("AUTHENTICATION", "Set SPLITWISE_API_KEY to a personal Splitwise API key.");
    }
    this.#apiKey = options.apiKey.trim();
    this.readOnly = options.readOnly ?? false;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.#now = options.now ?? Date.now;
  }

  static fromEnv(env = process.env): SplitwiseClient {
    const setting = env.SPLITWISE_READ_ONLY?.trim().toLowerCase();
    if (setting !== undefined && !["1", "true", "0", "false"].includes(setting)) {
      throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_READ_ONLY must be true, false, 1 or 0.");
    }
    return new SplitwiseClient({ apiKey: env.SPLITWISE_API_KEY ?? "", readOnly: setting === "1" || setting === "true" });
  }

  assertWritable(): void {
    if (this.readOnly) {
      throw new SplitwiseError("READ_ONLY", "Writes are disabled by SPLITWISE_READ_ONLY. Use dry_run to preview.");
    }
  }

  async #request(path: string, query?: object, data?: object): Promise<Record<string, unknown>> {
    if (data) this.assertWritable();
    const url = new URL(path, BASE_URL);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    let remainingWait = MAX_RETRY_WAIT_MS;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let raw: string;
      try {
        response = await this.#fetch(url, {
          method: data ? "POST" : "GET",
          headers: {
            Authorization: `Bearer ${this.#apiKey}`,
            Accept: "application/json",
            ...(data ? { "Content-Type": "application/json" } : {}),
          },
          body: data ? JSON.stringify(data) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        raw = await response.text();
      } catch {
        throw new SplitwiseError("NETWORK_ERROR", data
          ? "Splitwise did not finish responding. Check whether the write succeeded before retrying."
          : "Splitwise did not finish responding.");
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { /* Some upstream errors are not JSON. */ }
      const retryMs = response.status === 429 ? retryAfterMs(response.headers.get("retry-after"), this.#now()) : undefined;
      const error = responseError(response.status, body, retryMs);
      if (error) {
        const delay = Math.max(500 * 2 ** attempt, retryMs ?? 0);
        if (error.code === "RATE_LIMITED" && attempt < 2 && delay <= remainingWait) {
          remainingWait -= delay;
          await this.#sleep(delay);
          continue;
        }
        throw error;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new SplitwiseError("INVALID_RESPONSE", "Splitwise did not return a JSON object.");
      }
      return body as Record<string, unknown>;
    }
  }

  async currentUser(): Promise<Person> {
    return field(await this.#request("get_current_user"), "user", "object");
  }

  async listGroups(): Promise<Group[]> {
    return field(await this.#request("get_groups"), "groups", "array");
  }

  async getGroup(id: number): Promise<Group> {
    return field(await this.#request(idPath("get_group", id, 0)), "group", "object");
  }

  async listFriends(): Promise<Friend[]> {
    return field(await this.#request("get_friends"), "friends", "array");
  }

  async getFriend(id: number): Promise<Friend> {
    return field(await this.#request(idPath("get_friend", id)), "friend", "object");
  }

  async listExpenses(filter: ExpenseFilter = {}): Promise<Expense[]> {
    if (filter.group_id !== undefined && filter.friend_id !== undefined) {
      throw new SplitwiseError("INVALID_INPUT", "Use either group_id or friend_id; Splitwise ignores friend_id when group_id is set.");
    }
    return field(await this.#request("get_expenses", filter), "expenses", "array");
  }

  async getExpense(id: number): Promise<Expense> {
    return field(await this.#request(idPath("get_expense", id)), "expense", "object");
  }

  async createExpense(payload: NewExpense, idempotencyKey?: string): Promise<Expense> {
    this.assertWritable();
    const fingerprint = JSON.stringify(Object.entries(payload).filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const now = this.#now();
    for (const [signature, entry] of this.#creates) {
      if (!entry.pending && entry.expires <= now) this.#creates.delete(signature);
    }
    if (idempotencyKey && [...this.#creates].some(([signature, entry]) => entry.key === idempotencyKey && signature !== fingerprint)) {
      throw new SplitwiseError("IDEMPOTENCY_CONFLICT", "That idempotency key was already used for a different expense.");
    }
    const existing = this.#creates.get(fingerprint);
    if (existing) {
      throw new SplitwiseError("DUPLICATE_CREATE", "An identical expense was recently attempted. Check Splitwise before retrying.", {
        details: { pending: existing.pending, expense_id: existing.expenseId },
      });
    }
    if (this.#creates.size >= 256) {
      throw new SplitwiseError("RATE_LIMITED", "Too many recent expense attempts to guard against duplicates. Retry after the duplicate window.");
    }
    const entry: CreateAttempt = { key: idempotencyKey, pending: true, expires: now + DUPLICATE_WINDOW_MS };
    this.#creates.set(fingerprint, entry);
    try {
      const expense = expenseFromWrite(await this.#request("create_expense", undefined, payload));
      entry.expenseId = expense.id;
      return expense;
    } catch (error) {
      if (error instanceof SplitwiseError && error.context.status !== undefined && error.context.status < 500) {
        this.#creates.delete(fingerprint);
      }
      throw error;
    } finally {
      entry.pending = false;
      entry.expires = this.#now() + DUPLICATE_WINDOW_MS;
    }
  }

  async updateExpense(id: number, payload: ExpensePatch): Promise<Expense> {
    return expenseFromWrite(await this.#request(idPath("update_expense", id), undefined, payload));
  }

  async deleteExpense(id: number): Promise<void> {
    const body = await this.#request(idPath("delete_expense", id), undefined, {});
    if (body.success !== true) throw new SplitwiseError("INVALID_RESPONSE", "Splitwise did not confirm deletion.");
  }

  async addComment(expense_id: number, content: string): Promise<Comment> {
    return field(await this.#request("create_comment", undefined, { expense_id, content }), "comment", "object");
  }

  async listCategories(): Promise<Category[]> {
    return field(await this.#request("get_categories"), "categories", "array");
  }

  async listCurrencies(): Promise<Currency[]> {
    return field(await this.#request("get_currencies"), "currencies", "array");
  }
}
