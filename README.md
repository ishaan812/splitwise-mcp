# Splitwise MCP

Use your Splitwise account from an agent through MCP, a CLI, or a typed TypeScript client. This is an unofficial project using the [official Splitwise v3.0 API](https://dev.splitwise.com/). It does not scrape the app or call private endpoints.

## Do I need Splitwise Pro?

No paid subscription is currently listed as a general prerequisite for the self-serve API. A personal API key is free to generate for your own account. Splitwise's [API terms](https://dev.splitwise.com/#section/Terms-of-Use) restrict the self-serve API to non-commercial use and say Splitwise may make access conditional on an active Pro subscription in the future.

Splitwise's [help center](https://kb.splitwise.com/pro/what-is-splitwise-pro) says free accounts can add up to 4 expenses per day in the app. The public API spec does not say how that quota is enforced through the API. This project does not promise unlimited writes or bypass account limits: it surfaces recognized daily-limit and Pro-required responses and does not retry them.

## Setup

1. Register an app at [secure.splitwise.com/apps](https://secure.splitwise.com/apps) and generate a personal API key on the app's details page. Treat it like a password.
2. Clone this repo and build it with Node.js 22 or newer:

   ```sh
   npm ci
   npm run build
   ```

3. Set `SPLITWISE_API_KEY` in your shell or MCP client's private config. Set `SPLITWISE_READ_ONLY=true` when an agent does not need write access. Read-only mode allows previews but blocks all write requests. Agents with write access should use `dry_run: true` and get human approval before executing a write.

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
        "SPLITWISE_API_KEY": "<your personal key>",
        "SPLITWISE_READ_ONLY": "true"
      }
    }
  }
}
```

### Cursor (stdio)

Put this in `~/.cursor/mcp.json` (or a private, untracked `.cursor/mcp.json`), with `SPLITWISE_API_KEY` in the environment Cursor starts with:

```json
{
  "mcpServers": {
    "splitwise": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/splitwise-mcp/packages/mcp/dist/main.js"],
      "env": {
        "SPLITWISE_API_KEY": "${env:SPLITWISE_API_KEY}",
        "SPLITWISE_READ_ONLY": "true"
      }
    }
  }
}
```

### Streamable HTTP

Set a separate random `SPLITWISE_MCP_HTTP_TOKEN` of at least 24 characters and run `node packages/mcp/dist/main.js --http`. Point the client to `http://127.0.0.1:3217/mcp` and set its `Authorization: Bearer <your HTTP token>` header. For Cursor, the server entry can be:

```json
{
  "url": "http://127.0.0.1:3217/mcp",
  "headers": { "Authorization": "Bearer ${env:SPLITWISE_MCP_HTTP_TOKEN}" }
}
```

This is a single-account, stateless, loopback-only server with a POST endpoint (no standalone SSE stream). `SPLITWISE_MCP_PORT` overrides the port. Do not expose it through a public proxy or reuse your Splitwise API key as the local HTTP token.

## Tools

| Tool | Arguments and behavior |
| --- | --- |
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

- `packages/core`: typed client, error normalization, name resolution, and decimal split math. Types cover the used fields from the [upstream OpenAPI spec](https://github.com/splitwise/api-docs/tree/7d3490d753600cfd59a4b32fe056a822071e8b1b); flattened share keys and the partial update payload are modeled by hand.
- `packages/mcp`: tool schemas and handlers, stdio and Streamable HTTP using the official MCP SDK.
- `packages/cli`: thin JSON CLI over the same handlers.

From the checkout: `npm run typecheck`, `npm test`, and `npm run build`. Tests use synthetic fixtures and mocked Splitwise requests. With a personal key already set, run `SPLITWISE_LIVE_TESTS=1 npm run test:live` for a read-only check against Splitwise.

MIT licensed. Not affiliated with Splitwise.
