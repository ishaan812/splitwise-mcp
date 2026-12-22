import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import { decimal, displayName, minorUnits, resolveGroup, resolvePerson, shareFields, splitExpense, SplitwiseClient, SplitwiseError, } from "@splitwise-mcp/core";
const id = z.number().int().positive();
const groupId = z.number().int().nonnegative();
const ref = z.union([id, z.string().trim().min(1)]);
const groupRef = z.union([groupId, z.string().trim().min(1)]);
const dayOrInstant = z.union([z.iso.date(), z.iso.datetime({ offset: true })])
    .transform(value => new Date(value).toISOString());
const money = z.string().regex(/^\d{1,18}(\.\d{1,2})?$/);
const currency = z.string().regex(/^[a-zA-Z]{3}$/).transform(value => value.toUpperCase());
const preview = z.boolean().default(true).describe("Preview without writing to Splitwise; pass dry_run: false to actually write.");
const idempotencyKey = z.string().trim().min(1).max(128).optional();
const expenseFields = {
    description: z.string().trim().min(1).max(255),
    details: z.string().max(5000).nullable(),
    date: dayOrInstant,
    category_id: id,
    currency_code: currency,
};
const splitSchema = z.strictObject({
    method: z.enum(["equal", "exact", "percent", "shares"]),
    participants: z.array(z.strictObject({
        person: ref.describe("A Splitwise user ID, 'me', or a name."),
        value: z.string().optional().describe("Exact amount owed, percentage, or share weight; omit for equal."),
        paid: money.optional().describe("Amount paid by this participant, as a decimal string."),
    })).min(1).max(100).optional().describe("Omit only for an equal split among all group members."),
});
const success = (summary, data) => ({ ok: true, summary, data });
export function toolFailure(error) {
    const normalized = error instanceof SplitwiseError ? error
        : error instanceof z.ZodError ? new SplitwiseError("INVALID_INPUT", "Invalid tool arguments.", {
            details: error.issues.map(issue => ({ path: issue.path, message: issue.message })),
        }) : new SplitwiseError("API_ERROR", "Unexpected Splitwise operation failure.");
    return { ok: false, summary: normalized.message, error: normalized.toJSON() };
}
function define(description, schema, handler, behavior = "read") {
    async function invoke(input) {
        try {
            return await handler(schema.parse(input));
        }
        catch (error) {
            return toolFailure(error);
        }
    }
    return {
        description,
        invoke,
        register(server, name) {
            server.registerTool(name, {
                description,
                inputSchema: schema,
                annotations: {
                    readOnlyHint: behavior === "read",
                    destructiveHint: behavior === "destructive",
                    openWorldHint: true,
                },
            }, async (input) => {
                let result;
                // MCP has already parsed the input, including defaults and transforms.
                try {
                    result = await handler(input);
                }
                catch (error) {
                    result = toolFailure(error);
                }
                return {
                    content: [
                        { type: "text", text: result.summary },
                        ...(result.ok ? [{ type: "text", text: JSON.stringify(result.data) }] : []),
                    ],
                    structuredContent: result,
                    isError: !result.ok,
                };
            });
        },
    };
}
const personView = (person) => ({ id: person.id, name: displayName(person) });
const groupView = (group) => ({ id: group.id, name: group.name, members: group.members.map(personView) });
const expenseView = (expense) => ({
    id: expense.id, group_id: expense.group_id, description: expense.description, details: expense.details,
    cost: expense.cost, currency_code: expense.currency_code, date: expense.date, payment: expense.payment,
    deleted_at: expense.deleted_at, users: expense.users?.map(({ user_id, paid_share, owed_share }) => ({ user_id, paid_share, owed_share })),
});
function numericRef(value, minimum) {
    if (typeof value === "string" && !/^\d+$/.test(value))
        return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < minimum)
        throw new SplitwiseError("INVALID_INPUT", "Invalid Splitwise ID.");
    return number;
}
export const AGENT_INSTRUCTIONS = `Splitwise account access for this user. Use these tools instead of guessing balances or asking the user to open the Splitwise app.

Setup
- Call setup_help first if any tool fails with code AUTHENTICATION, or whenever the user asks how to connect an account. It reports connection status and returns the exact steps to walk the user through. It never reveals tokens.

Reading
- whoami, list_groups, get_group, list_friends, get_balances, list_expenses, list_categories, list_currencies.
- People and groups can be given by ID or by name; "me" means the connected account. An ambiguous name fails with AMBIGUOUS_NAME — ask the user which person or group is meant rather than picking one.

Writing
- create_expense, update_expense, delete_expense, settle_up and add_comment preview by default and change nothing. Show the preview to the user, get their explicit approval, then repeat the identical call with dry_run: false.
- Never pass dry_run: false on a first attempt, and never on the user's behalf without their approval in the current conversation.
- settle_up only records a payment that already happened outside Splitwise; it moves no money.
- Money is always a decimal string such as "12.40", never a number. Splits must add up to the total; the server assigns rounding cents for you.

Errors
- Failures return ok: false with an error code. AUTHENTICATION: no working account — call setup_help. DUPLICATE_CREATE: an identical expense was already attempted here; do not repeat it. Check list_expenses, and only create it again if it is missing. READ_ONLY: this server allows reads only; tell the user to restart it without SPLITWISE_READ_ONLY. AMBIGUOUS_NAME or NOT_FOUND: ask the user to clarify. INVALID_INPUT: fix the arguments. RATE_LIMITED: wait and retry once. NETWORK_ERROR: retry a read, but never repeat a write blindly — check with list_expenses or get_expense whether it went through, because Splitwise may have saved it before the connection dropped. DAILY_EXPENSE_LIMIT: Splitwise refused another expense today.`;
const SETUP_STEPS = {
    stdio: [
        "Build the server once: npm ci && npm run build in the splitwise-mcp checkout.",
        "Log in once: node packages/cli/dist/main.js login, which asks for the user's Splitwise email and password. The password is only exchanged for a token and never stored.",
        "The token is saved to ~/.config/splitwise-mcp/credentials.json (owner-only). This server picks it up on the next start, so restart it after logging in.",
        "Alternatively set SPLITWISE_OAUTH_TOKEN and SPLITWISE_OAUTH_SECRET in this server's environment, for example from the hosted login page.",
        "Those two environment variables take precedence over the saved credentials file, so if they are set and rejected, replace or unset them — logging in again will not help on its own.",
    ],
    browser: [
        "Start the hosted server: node packages/mcp/dist/main.js --http.",
        "Ask the user to open http://127.0.0.1:3217/ in a browser on that machine and log in with their Splitwise email and password. The password is never stored.",
        "The page then shows, once only, an MCP client config (Option A) and a raw token pair (Option B). Ask the user to paste whichever their agent needs into its MCP settings.",
        "Revisit the same page later for connection status or to disconnect the account.",
    ],
    notes: [
        "Set SPLITWISE_READ_ONLY=true if this agent should never write to Splitwise.",
        "The token is permanent until revoked at https://secure.splitwise.com/account under \"Your apps\".",
        "This project authenticates the way the official Splitwise app does rather than through a registered developer app, so it needs no paid plan but is unofficial and may break if Splitwise changes it.",
    ],
};
// Without an account the tools still load, so setup_help can explain how to
// connect one; every Splitwise call then reports AUTHENTICATION.
export function clientFromEnv(env = process.env) {
    try {
        return SplitwiseClient.fromEnv(env);
    }
    catch (error) {
        if (!(error instanceof SplitwiseError) || error.code !== "AUTHENTICATION")
            throw error;
        return new SplitwiseClient({
            apiKey: "not-connected",
            fetch: async () => Response.json({ error: "No Splitwise account is connected. Run setup_help for steps." }, { status: 401 }),
        });
    }
}
export function createToolset(client) {
    const getGroupId = async (value) => typeof value === "number" ? value : resolveGroup(value, await client.listGroups()).id;
    const getGroup = async (value) => client.getGroup(await getGroupId(value));
    const getFriendId = async (value) => numericRef(value, 1) ?? resolvePerson(value, await client.listFriends()).id;
    const resolveParticipant = (value, people, me) => typeof value === "string" && value.toLowerCase() === "me" ? resolvePerson(me.id, people) : resolvePerson(value, people);
    async function participants(group_id, split, cost, previous) {
        const [me, members] = await Promise.all([
            client.currentUser(),
            group_id > 0 ? client.getGroup(group_id).then(group => group.members) : client.listFriends(),
        ]);
        const people = group_id > 0 ? members : [me, ...members];
        if (!split.participants && (!group_id || split.method !== "equal")) {
            throw new SplitwiseError("INVALID_INPUT", "List participants unless splitting equally across a group.");
        }
        const selected = split.participants
            ? split.participants.map(({ person, ...rest }) => ({ user_id: resolveParticipant(person, people, me).id, ...rest }))
            : people.map(person => ({ user_id: person.id, paid: undefined }));
        const explicit = selected.some(person => person.paid !== undefined);
        if (explicit)
            return splitExpense(cost, split.method, selected);
        const defaultPaid = new Map(previous ? previous.users.map(user => [user.user_id, user.paid_share]) : [[me.id, cost]]);
        const selectedIds = new Set(selected.map(person => person.user_id));
        const payerOnly = [...defaultPaid]
            .filter(([user_id, paid]) => !selectedIds.has(user_id) && minorUnits(paid) > 0n)
            .map(([user_id, paid]) => ({ user_id, paid }));
        return splitExpense(cost, split.method, selected.map(person => ({
            ...person,
            paid: defaultPaid.get(person.user_id),
        })), payerOnly);
    }
    function requireExpenseCost(cost) {
        const amount = minorUnits(cost);
        if (amount === 0n)
            throw new SplitwiseError("INVALID_INPUT", "Use an amount greater than zero.");
        return decimal(amount);
    }
    return {
        setup_help: define("Report whether a Splitwise account is connected and return the steps to connect one. Safe to call before any account exists; never reveals tokens.", z.strictObject({}), async () => {
            try {
                const user = personView(await client.currentUser());
                return success(`Connected to Splitwise as ${user.name}. No setup needed; the other tools are ready to use.`, {
                    connected: true, account: user, notes: SETUP_STEPS.notes,
                });
            }
            catch (error) {
                const code = error instanceof SplitwiseError ? error.code : "API_ERROR";
                if (code === "NETWORK_ERROR" || code === "RATE_LIMITED") {
                    return success("Could not reach Splitwise to check the connection; try again shortly.", { connected: false, reachable: false, error_code: code });
                }
                return success("No Splitwise account is connected. Walk the user through one of the setup paths below, then call setup_help again to confirm.", { connected: false, error_code: code, setup: SETUP_STEPS });
            }
        }),
        whoami: define("Show the Splitwise account connected to this server.", z.strictObject({}), async () => {
            const user = personView(await client.currentUser());
            return success(`Connected to Splitwise as ${user.name}.`, user);
        }),
        list_groups: define("List your Splitwise groups and their member IDs.", z.strictObject({}), async () => {
            const groups = (await client.listGroups()).map(groupView);
            return success(`Found ${groups.length} groups.`, { groups });
        }),
        get_group: define("Get a group by ID or unambiguous name, including its members and debts.", z.strictObject({ group: groupRef }), async ({ group }) => {
            const value = await getGroup(group);
            return success(`${value.name} has ${value.members.length} members.`, {
                ...groupView(value), original_debts: value.original_debts, simplified_debts: value.simplified_debts,
            });
        }),
        list_friends: define("List Splitwise friends and their balances with you.", z.strictObject({}), async () => {
            const friends = (await client.listFriends()).map(friend => ({ ...personView(friend), balance: friend.balance }));
            return success(`Found ${friends.length} friends.`, { friends });
        }),
        get_balances: define("Get balances for one group or friend, or all friends if neither is given.", z.strictObject({ group: groupRef.optional(), friend: ref.optional() }), async ({ group, friend }) => {
            if (group !== undefined && friend !== undefined) {
                throw new SplitwiseError("INVALID_INPUT", "Use either group or friend, not both.");
            }
            if (group !== undefined) {
                const value = await getGroup(group);
                return success(`Balances for ${value.name}.`, {
                    id: value.id, name: value.name, members: value.members.map(member => ({ ...personView(member), balance: member.balance })),
                    original_debts: value.original_debts, simplified_debts: value.simplified_debts,
                });
            }
            if (friend !== undefined) {
                const value = await client.getFriend(await getFriendId(friend));
                return success(`Balances with ${displayName(value)}.`, { ...personView(value), balance: value.balance, groups: value.groups });
            }
            const friends = (await client.listFriends()).map(value => ({ ...personView(value), balance: value.balance }));
            return success(`Balances for ${friends.length} friends.`, { friends });
        }),
        list_expenses: define("List expenses by group or friend, with optional expense-date filters and pagination.", z.strictObject({
            group: groupRef.optional(), friend: ref.optional(),
            dated_after: dayOrInstant.optional(), dated_before: dayOrInstant.optional(),
            limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().nonnegative().default(0),
        }), async ({ group, friend, dated_after, dated_before, limit, offset }) => {
            if (group !== undefined && friend !== undefined) {
                throw new SplitwiseError("INVALID_INPUT", "Use either group or friend; Splitwise ignores friend when group is set.");
            }
            if (dated_after && dated_before && dated_after > dated_before) {
                throw new SplitwiseError("INVALID_INPUT", "dated_after must not be after dated_before.");
            }
            const expenses = (await client.listExpenses({
                group_id: group === undefined ? undefined : await getGroupId(group),
                friend_id: friend === undefined ? undefined : await getFriendId(friend),
                dated_after, dated_before, limit, offset,
            })).map(expenseView);
            return success(`Found ${expenses.length} expenses.`, {
                expenses, next_offset: expenses.length === limit ? offset + expenses.length : null,
            });
        }),
        create_expense: define("Create an expense with an equal, exact, percentage, or weighted split. Preview before writing.", z.strictObject({
            description: expenseFields.description, currency_code: currency,
            details: expenseFields.details.optional(), date: dayOrInstant.optional(), category_id: id.optional(),
            cost: money, group: groupRef.default(0), split: splitSchema,
            dry_run: preview, idempotency_key: idempotencyKey,
        }), async ({ cost, group, split, dry_run, idempotency_key, ...fields }) => {
            if (!dry_run)
                client.assertWritable();
            const amount = requireExpenseCost(cost);
            const group_id = await getGroupId(group);
            const shares = await participants(group_id, split, amount);
            if (dry_run)
                return success(`Would create '${fields.description}' for ${amount} ${fields.currency_code}.`, {
                    dry_run, ...fields, group_id, cost: amount, shares,
                });
            const value = await client.createExpense({ ...fields, group_id, cost: amount, ...shareFields(shares) }, idempotency_key);
            return success(`Created expense #${value.id}: ${value.description}.`, expenseView(value));
        }, "write"),
        update_expense: define("Update an expense. Replacing a split overwrites all shares; changing cost requires a replacement split.", z.strictObject({
            expense_id: id, description: expenseFields.description.optional(), currency_code: currency.optional(),
            details: expenseFields.details.optional(), date: dayOrInstant.optional(), category_id: id.optional(),
            cost: money.optional(), split: splitSchema.optional(), dry_run: preview,
        }), async ({ expense_id, cost, split, dry_run, ...fields }) => {
            if (!dry_run)
                client.assertWritable();
            if (cost !== undefined && !split)
                throw new SplitwiseError("INVALID_INPUT", "Changing cost requires a replacement split.");
            if (!split && !Object.values(fields).some(value => value !== undefined)) {
                throw new SplitwiseError("INVALID_INPUT", "Provide at least one change.");
            }
            const patch = fields;
            if (cost !== undefined)
                patch.cost = requireExpenseCost(cost);
            let shares;
            if (split) {
                const previous = await client.getExpense(expense_id);
                if (previous.payment)
                    throw new SplitwiseError("UNSUPPORTED", "Cannot replace the split of a payment record.");
                shares = await participants(previous.group_id ?? 0, split, patch.cost ?? previous.cost, previous);
            }
            if (dry_run) {
                return success(`Would update expense #${expense_id}.`, { dry_run, expense_id, changes: { ...patch, shares } });
            }
            const value = await client.updateExpense(expense_id, { ...patch, ...(shares && shareFields(shares)) });
            return success(`Updated expense #${expense_id}.`, expenseView(value));
        }, "destructive"),
        delete_expense: define("Delete an expense by ID. Preview shows which expense would be deleted.", z.strictObject({ expense_id: id, dry_run: preview }), async ({ expense_id, dry_run }) => {
            if (dry_run) {
                const expense = await client.getExpense(expense_id);
                return success(`Would delete expense #${expense_id}: ${expense.description}.`, { dry_run, expense: expenseView(expense) });
            }
            await client.deleteExpense(expense_id);
            return success(`Deleted expense #${expense_id}.`, { expense_id });
        }, "destructive"),
        settle_up: define("Record a payment already made; this does not transfer money. Defaults to a preview. Set dry_run to false to record it.", z.strictObject({
            group: groupRef.optional(), from: ref, to: ref, amount: money, currency_code: currency,
            dry_run: z.boolean().default(true), idempotency_key: idempotencyKey,
        }), async ({ group, from, to, amount, currency_code, dry_run, idempotency_key }) => {
            if (!dry_run)
                client.assertWritable();
            const cost = requireExpenseCost(amount);
            const group_id = group === undefined ? 0 : await getGroupId(group);
            const [me, members] = await Promise.all([
                client.currentUser(),
                group_id === 0 ? client.listFriends() : client.getGroup(group_id).then(value => value.members),
            ]);
            const people = group_id === 0 ? [me, ...members] : members;
            const payer = resolveParticipant(from, people, me);
            const recipient = resolveParticipant(to, people, me);
            if (payer.id === recipient.id)
                throw new SplitwiseError("INVALID_INPUT", "Choose two different people.");
            const parties = { from: personView(payer), to: personView(recipient), amount: cost, currency_code };
            if (dry_run) {
                return success(`Would record ${displayName(payer)} paying ${displayName(recipient)} ${cost} ${currency_code}. Nothing was written.`, {
                    dry_run, group_id: group === undefined ? null : group_id, ...parties, can_write: !client.readOnly,
                });
            }
            const value = await client.createExpense({
                group_id, description: "Payment", cost, currency_code, payment: true,
                ...shareFields([
                    { user_id: payer.id, paid_share: cost, owed_share: "0.00" },
                    { user_id: recipient.id, paid_share: "0.00", owed_share: cost },
                ]),
            }, idempotency_key);
            if (value.payment !== true) {
                throw new SplitwiseError("INVALID_RESPONSE", `Splitwise created expense #${value.id} but did not confirm it was recorded as a payment. Check Splitwise before retrying.`, {
                    details: { expense_id: value.id },
                });
            }
            return success(`Recorded payment #${value.id}: ${displayName(payer)} paid ${displayName(recipient)} ${cost} ${currency_code}.`, {
                dry_run, expense_id: value.id, group_id, ...parties, payment: true,
            });
        }, "write"),
        add_comment: define("Add a comment to an expense by ID.", z.strictObject({ expense_id: id, content: z.string().trim().min(1).max(5000), dry_run: preview }), async ({ expense_id, content, dry_run }) => {
            if (dry_run) {
                const expense = await client.getExpense(expense_id);
                return success(`Would add a comment to expense #${expense_id}: ${expense.description}.`, { dry_run, expense_id, content });
            }
            const comment = await client.addComment(expense_id, content);
            return success(`Added a comment to expense #${expense_id}.`, {
                expense_id, id: comment.id, content: comment.content,
            });
        }, "write"),
        list_categories: define("List Splitwise expense categories and their IDs.", z.strictObject({}), async () => {
            const categories = await client.listCategories();
            return success(`Found ${categories.length} category groups.`, { categories });
        }),
        list_currencies: define("List supported Splitwise currency codes.", z.strictObject({}), async () => {
            const currencies = await client.listCurrencies();
            return success(`Found ${currencies.length} currencies.`, { currencies });
        }),
    };
}
export function createServer(tools) {
    const server = new McpServer({ name: "splitwise-mcp", version: "0.1.0" }, { instructions: AGENT_INSTRUCTIONS });
    for (const [name, definition] of Object.entries(tools))
        definition.register(server, name);
    return server;
}
