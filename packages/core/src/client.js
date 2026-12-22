import { APP_USER_AGENT, credentialsPath, formEncode, loadCredentials, oauth1Authorization } from "./auth.js";
import { SplitwiseError, responseError, retryAfterMs } from "./errors.js";
const BASE_URL = "https://secure.splitwise.com/api/v3.0/";
const DUPLICATE_WINDOW_MS = 600_000;
const MAX_RETRY_WAIT_MS = 15_000;
function field(body, key, shape) {
    const value = body[key];
    if (shape === "array" ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) {
        throw new SplitwiseError("INVALID_RESPONSE", `Splitwise did not return the expected '${key}' field.`);
    }
    return value;
}
function expenseFromWrite(body) {
    const [expense] = field(body, "expenses", "array");
    if (!expense || !Number.isSafeInteger(expense.id)) {
        throw new SplitwiseError("INVALID_RESPONSE", "Splitwise did not return the written expense. Check Splitwise before retrying.");
    }
    return expense;
}
function idPath(path, id, minimum = 1) {
    if (!Number.isSafeInteger(id) || id < minimum)
        throw new SplitwiseError("INVALID_INPUT", "Invalid Splitwise ID.");
    return `${path}/${id}`;
}
export class SplitwiseClient {
    readOnly;
    #auth;
    #fetch;
    #sleep;
    #now;
    #creates = new Map();
    constructor(options) {
        const apiKey = options.apiKey?.trim();
        if (options.oauth) {
            this.#auth = { kind: "oauth", oauth: options.oauth };
        }
        else if (apiKey && /^\S+$/.test(apiKey)) {
            this.#auth = { kind: "apiKey", apiKey };
        }
        else {
            throw new SplitwiseError("AUTHENTICATION", "Run 'splitwise login' or set SPLITWISE_OAUTH_TOKEN and SPLITWISE_OAUTH_SECRET.");
        }
        this.readOnly = options.readOnly ?? false;
        this.#fetch = options.fetch ?? globalThis.fetch;
        this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.#now = options.now ?? Date.now;
    }
    static fromEnv(env = process.env, options = {}) {
        const setting = env.SPLITWISE_READ_ONLY?.trim().toLowerCase();
        if (setting !== undefined && !["1", "true", "0", "false"].includes(setting)) {
            throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_READ_ONLY must be true, false, 1 or 0.");
        }
        const readOnly = setting === "1" || setting === "true";
        const oauth = env.SPLITWISE_OAUTH_TOKEN && env.SPLITWISE_OAUTH_SECRET
            ? { token: env.SPLITWISE_OAUTH_TOKEN, tokenSecret: env.SPLITWISE_OAUTH_SECRET }
            : loadCredentials(credentialsPath(env));
        if (oauth)
            return new SplitwiseClient({ oauth, readOnly, ...options });
        return new SplitwiseClient({ apiKey: env.SPLITWISE_API_KEY ?? "", readOnly, ...options });
    }
    assertWritable() {
        if (this.readOnly) {
            throw new SplitwiseError("READ_ONLY", "Writes are disabled by SPLITWISE_READ_ONLY. Use dry_run to preview.");
        }
    }
    async #request(path, query, data) {
        if (data)
            this.assertWritable();
        const url = new URL(path, BASE_URL);
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined)
                url.searchParams.set(key, String(value));
        }
        const method = data ? "POST" : "GET";
        // POSTs are form-encoded: the official app sends form data and OAuth 1.0
        // signs form parameters, which is the only combination verified live.
        const form = formEncode(Object.fromEntries(url.searchParams));
        const bodyParams = formEncode((data ?? {}));
        const authorization = () => this.#auth.kind === "apiKey"
            ? `Bearer ${this.#auth.apiKey}`
            : oauth1Authorization(method, url.origin + url.pathname, { ...form, ...bodyParams }, this.#auth.oauth);
        let remainingWait = MAX_RETRY_WAIT_MS;
        for (let attempt = 0;; attempt++) {
            let response;
            let raw;
            try {
                response = await this.#fetch(url, {
                    method,
                    headers: {
                        Authorization: authorization(),
                        Accept: "application/json",
                        "User-Agent": APP_USER_AGENT,
                        ...(data ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
                    },
                    body: data ? new URLSearchParams(bodyParams).toString() : undefined,
                    redirect: "error",
                    signal: AbortSignal.timeout(15_000),
                });
                raw = await response.text();
            }
            catch {
                throw new SplitwiseError("NETWORK_ERROR", data
                    ? "Splitwise did not finish responding. Check whether the write succeeded before retrying."
                    : "Splitwise did not finish responding.");
            }
            let body;
            try {
                body = JSON.parse(raw);
            }
            catch { /* Some upstream errors are not JSON. */ }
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
            return body;
        }
    }
    async currentUser() {
        return field(await this.#request("get_current_user"), "user", "object");
    }
    async listGroups() {
        return field(await this.#request("get_groups"), "groups", "array");
    }
    async getGroup(id) {
        return field(await this.#request(idPath("get_group", id, 0)), "group", "object");
    }
    async listFriends() {
        return field(await this.#request("get_friends"), "friends", "array");
    }
    async getFriend(id) {
        return field(await this.#request(idPath("get_friend", id)), "friend", "object");
    }
    async listExpenses(filter = {}) {
        if (filter.group_id !== undefined && filter.friend_id !== undefined) {
            throw new SplitwiseError("INVALID_INPUT", "Use either group_id or friend_id; Splitwise ignores friend_id when group_id is set.");
        }
        return field(await this.#request("get_expenses", filter), "expenses", "array");
    }
    async getExpense(id) {
        return field(await this.#request(idPath("get_expense", id)), "expense", "object");
    }
    async createExpense(payload, idempotencyKey) {
        this.assertWritable();
        // Fingerprint the wire representation, not the input: omitted keys are
        // dropped and nulls become empty strings, exactly as formEncode sends them.
        const fingerprint = JSON.stringify(Object.entries(formEncode(payload))
            .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
        const now = this.#now();
        for (const [signature, entry] of this.#creates) {
            if (!entry.pending && entry.expires <= now)
                this.#creates.delete(signature);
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
        const entry = { key: idempotencyKey, pending: true, expires: now + DUPLICATE_WINDOW_MS };
        this.#creates.set(fingerprint, entry);
        try {
            const expense = expenseFromWrite(await this.#request("create_expense", undefined, payload));
            entry.expenseId = expense.id;
            return expense;
        }
        catch (error) {
            if (error instanceof SplitwiseError && error.context.status !== undefined && error.context.status < 500) {
                this.#creates.delete(fingerprint);
            }
            throw error;
        }
        finally {
            entry.pending = false;
            entry.expires = this.#now() + DUPLICATE_WINDOW_MS;
        }
    }
    async updateExpense(id, payload) {
        return expenseFromWrite(await this.#request(idPath("update_expense", id), undefined, payload));
    }
    async deleteExpense(id) {
        const body = await this.#request(idPath("delete_expense", id), undefined, {});
        if (body.success !== true)
            throw new SplitwiseError("INVALID_RESPONSE", "Splitwise did not confirm deletion.");
    }
    async addComment(expense_id, content) {
        return field(await this.#request("create_comment", undefined, { expense_id, content }), "comment", "object");
    }
    async listCategories() {
        return field(await this.#request("get_categories"), "categories", "array");
    }
    async listCurrencies() {
        return field(await this.#request("get_currencies"), "currencies", "array");
    }
}
