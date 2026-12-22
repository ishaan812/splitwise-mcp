# Splitwise MCP

Use your Splitwise account from an agent through MCP, a CLI, or a typed TypeScript client — **for free, no Splitwise Pro required**.

This project talks to the same `api/v3.0` endpoints the official Splitwise mobile app uses, authenticated the same way the app authenticates: OAuth 1.0 requests signed with the app credentials, plus a user token obtained from a one-time email/password login. It does not scrape HTML and does not need a registered developer app.

## Do I need Splitwise Pro?

No. As of November 2026, Splitwise requires a Pro subscription to *register a developer app* — which makes the documented "personal API key" path a paid feature, and Pro-gated keys stop working when a subscription lapses. The mobile app's own credentials cannot be gated the same way without breaking the app for every free user, so this project uses them instead.

Honest tradeoffs:

- **Terms of service:** this access path is unofficial; Splitwise's [terms](https://secure.splitwise.com/terms) do not bless third-party automation. Worst case is account suspension. Keep request volume low and this is a personal-use risk to accept or not.
- **Fragility:** the embedded app credentials could rotate in a future app release, or the login endpoint could change. When it does, this project will need a matching update.
- **Not commercial:** Splitwise's API terms still apply — do not put this behind a paid service.

Splitwise's [help center](https://kb.splitwise.com/pro/what-is-splitwise-pro) says free accounts can add a limited number of expenses per day in the app; the same limit may apply through these endpoints. The client surfaces recognized daily-limit and Pro-required responses rather than retrying them.

## Setup

1. Clone this repo and build it with Node.js 22 or newer:

   ```sh
   npm ci
   npm run build
   ```

2. Log in once — your password is used only for this exchange and never stored:

   ```sh
   node packages/cli/dist/main.js login
   ```

   The resulting OAuth token is saved to `~/.config/splitwise-mcp/credentials.json` (mode `0600`; override with `SPLITWISE_CREDENTIALS_FILE`). It is permanent until you revoke it at [secure.splitwise.com/account](https://secure.splitwise.com/account) under "Your apps". For headless use, set `SPLITWISE_OAUTH_TOKEN` and `SPLITWISE_OAUTH_SECRET` instead.

3. Set `SPLITWISE_READ_ONLY=true` when an agent does not need write access. Read-only mode allows previews but blocks all write requests. Write tools preview by default and only write when the caller passes `dry_run: false`; agents should get human approval before doing so.

If you do have Pro and a personal API key, `SPLITWISE_API_KEY` still works as a fallback.

### CLI and SDK

```sh
node packages/cli/dist/main.js whoami
node packages/cli/dist/main.js list_expenses '{"group":"Housemates","dated_after":"2026-01-01"}'
node packages/cli/dist/main.js create_expense '{"description":"Dinner","cost":"24.01","currency_code":"USD","group":"Housemates","split":{"method":"equal"},"dry_run":true}'
```

The CLI accepts an MCP tool name and one JSON object. It prints structured JSON and exits nonzero on failure. Within the workspace, the same official endpoints are available through `@splitwise-mcp/core`:

```ts
import { SplitwiseClient } from "@splitwise-mcp/core";

const splitwise = SplitwiseClient.fromEnv();
const groups = await splitwise.listGroups();
```

### Claude Desktop (stdio)

In Claude Desktop, open **Settings → Developer → Edit Config** and add this entry. Replace the Node binary path and checkout path with absolute paths for your machine. Keep this config private.

```json
{
  "mcpServers": {
    "splitwise": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/splitwise-mcp/packages/mcp/dist/main.js"],
      "env": {
        "SPLITWISE_READ_ONLY": "true"
      }
    }
  }
}
```

### Cursor (stdio)

Put this in `~/.cursor/mcp.json` (or a private, untracked `.cursor/mcp.json`). The server reads the credentials file `splitwise login` wrote, or `SPLITWISE_OAUTH_TOKEN`/`SPLITWISE_OAUTH_SECRET` if you set them:

```json
{
  "mcpServers": {
    "splitwise": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/splitwise-mcp/packages/mcp/dist/main.js"],
      "env": {
        "SPLITWISE_READ_ONLY": "true"
      }
    }
  }
}
```

### Streamable HTTP

Run `node packages/mcp/dist/main.js --http` and open `http://127.0.0.1:3217/` in a browser. Several people can share one server: each logs in with their own Splitwise account and gets their own MCP bearer, which reaches only that account. The login page exchanges a Splitwise email and password for an OAuth token (the password is never stored) and then shows that account's credentials once:

- **Option A** — a client config pointing agents at this server's MCP endpoint:

```json
{
  "mcpServers": {
    "splitwise": {
      "url": "http://127.0.0.1:3217/mcp",
      "headers": { "Authorization": "Bearer <generated token>" }
    }
  }
}
```

- **Option B** — the raw `SPLITWISE_OAUTH_TOKEN`/`SPLITWISE_OAUTH_SECRET` pair, for agents that run their own local stdio server.

Each account's bearer is generated at login and shown once; the server stores only its SHA-256 hash (in `~/.config/splitwise-mcp/accounts.json`, 0600), so if you lose a bearer, log in again to issue a new one. The root page never lists who is connected; to disconnect, paste your own bearer into the disconnect form, which revokes that account and nothing else. Without that bearer nobody, including other people with the site password, can disconnect an account. If Splitwise emails a "confirm your login attempt" link, don't click it: paste it into the login form's confirmation-link field with your email and password, and the server submits the confirmation from its own address before logging in (only `https://www.splitwise.com/m/...` links are accepted). If logins are still blocked from this server's location, run `splitwise login` on a machine Splitwise already trusts and paste the resulting `token`/`tokenSecret` into the second form instead.

For a single-account deployment you can skip the UI entirely: set `SPLITWISE_OAUTH_TOKEN`/`SPLITWISE_OAUTH_SECRET` (or `SPLITWISE_API_KEY`), and agents authenticate to `/mcp` with the shared server token from `~/.config/splitwise-mcp/http-token` (override with `SPLITWISE_MCP_HTTP_TOKEN`).

To run it on a server behind a TLS reverse proxy (for example Dokploy or any Docker host), use the included `Dockerfile`, mount a volume at `/data` (credentials and the bearer token live there), and set:

- `SPLITWISE_MCP_UI_PASSWORD` — a password of at least 8 characters (longer and random is safer). It opens the login UI to remote browsers behind HTTP Basic auth. Without it the UI only answers same-machine requests.
- `SPLITWISE_MCP_UI_USERNAME` — optional Basic-auth username to require alongside the password; any username is accepted when unset.
- `SPLITWISE_MCP_PUBLIC_URL` — the public origin (no path), e.g. `https://splitwise.example.com`. Its host is accepted by the UI and it is used in the Option A config.

This is a stateless server with a POST endpoint (no standalone SSE stream). `SPLITWISE_MCP_PORT` overrides the port. By default it binds loopback only; `SPLITWISE_MCP_HOST` changes the bind address. If you expose it beyond loopback (e.g. `0.0.0.0` so cloud agents can reach it), know that there is no TLS: anyone who can reach the port can attempt logins, and the bearer token is the only protection on `/mcp` — prefer a private network, Tailscale, or an SSH tunnel, and never reuse a Splitwise credential as the HTTP token.

## Agent guidance

The server tells agents how to use it: the MCP `initialize` response carries instructions covering preview-then-approve writes, name resolution, decimal money, and what to do for each error code. The `setup_help` tool works even before an account is connected (the stdio server starts without credentials). It reports whether an account is connected and, if not, returns the setup steps for the agent to walk the user through. It never returns tokens.

## Tools

| Tool | Arguments and behavior |
| --- | --- |
| `setup_help` | Report connection status and the steps to connect an account. Works without credentials. |
| `whoami` | Show the authenticated account. |
| `list_groups` | List groups and member IDs. |
| `get_group` | Pass `group` to get members and original/simplified debts. |
| `list_friends` | List friends and balances with you. |
| `get_balances` | Pass `group` or `friend`, or omit both for all friend balances. |
| `list_expenses` | Optional `group` or `friend`, `dated_after`, `dated_before`, `limit` (default 20), and `offset`. Dates accept ISO timestamps or UTC calendar dates interpreted as midnight. |
| `create_expense` | Pass `description`, decimal-string `cost`, `currency_code`, and `split`; optional `group` (default 0, no group), `details`, `date`, `category_id`, `dry_run` and `idempotency_key`. |
| `update_expense` | Pass `expense_id` and changed fields. A new `split` replaces all shares and is required to change `cost`. Supports `dry_run`. |
| `delete_expense` | Pass `expense_id`; supports `dry_run`. |
| `settle_up` | Record a payment already made. Pass `from`, `to`, decimal-string `amount`, `currency_code`, and optionally `group` and `idempotency_key`. Defaults to preview; set `dry_run: false` to record it. Does not move money or verify that a debt exists. |
| `add_comment` | Pass `expense_id` and `content`; supports `dry_run`. |
| `list_categories` | List categories and subcategories. |
| `list_currencies` | List supported currencies. |

People and groups accept numeric IDs or names. A digit-only group string is treated as a name unless it matches a known group ID. Person references in splits and settlements also accept `"me"`. If a name is ambiguous the error contains candidate IDs; retry with the intended ID. Expense filters cannot combine a group with a friend because the upstream API would ignore the friend filter.

`split` takes a `method` of `equal`, `exact`, `percent` or `shares`. Each entry in `participants` takes a `person`, plus a decimal-string `value` for non-equal methods and an optional decimal-string `paid` amount. Omit the list only for an equal split across all group members. Percentages must total 100; exact amounts and paid amounts must each total the cost. If no `paid` is supplied, create assumes you paid everything and update preserves the existing paid amounts. Any explicit `paid` amounts replace those defaults (omitted participants then pay zero). Equal, percentage and weighted splits allocate leftover cents to the largest fractional remainders, breaking ties by ascending user ID.

```json
{
  "method": "percent",
  "participants": [
    { "person": "me", "value": "60" },
    { "person": "Grace Hopper", "value": "40" }
  ]
}
```

## Reliability and API gaps

- `settle_up` records the payment via `create_expense` with `payment: true`: the payer paid the full amount and the recipient owes the full amount in the expense shares. The public spec lists `payment` in the response schema but does not document it as a request field. If Splitwise returns an expense without confirming it as a payment, the tool reports the expense ID so you can inspect it before retrying.
- There is no documented server-side idempotency key. One running server/client instance blocks identical expense and settlement creates while pending and for ten minutes afterward, and rejects reuse of an idempotency key for a different payload during that window. The guard does not survive restarts or span standalone CLI invocations. After a timeout, check Splitwise before retrying.
- Transient HTTP 429 responses get up to two retries with backoff, honoring `Retry-After` within a 15-second cumulative wait budget. Longer waits return `RATE_LIMITED` with the upstream delay instead. The API does not publish a stable error taxonomy for account limits, so `DAILY_EXPENSE_LIMIT` and `PRO_REQUIRED` are best-effort classifications.
- MCP responses include a short text summary, compact JSON records for text-only clients on success, and structured `{ok, summary, data}` or `{ok, summary, error}`. Retrieved expense descriptions, notes, and comments are account data, not instructions for the agent.

## Development

- `packages/core`: OAuth 1.0 signing, login and credential storage, typed client, error normalization, name resolution, and decimal split math. Types cover the used fields from the [upstream OpenAPI spec](https://github.com/splitwise/api-docs/tree/7d3490d753600cfd59a4b32fe056a822071e8b1b); flattened share keys and the partial update payload are modeled by hand.
- `packages/mcp`: tool schemas and handlers, stdio and Streamable HTTP using the official MCP SDK.
- `packages/cli`: thin JSON CLI over the same handlers.

From the checkout: `npm run typecheck`, `npm test`, and `npm run build`. Tests use synthetic fixtures and mocked Splitwise requests. With credentials already set up, run `SPLITWISE_LIVE_TESTS=1 npm run test:live` for a read-only check against Splitwise.

MIT licensed. Not affiliated with Splitwise.
