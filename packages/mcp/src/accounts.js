import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { credentialsPath } from "@splitwise-mcp/core";
export function accountsPath(env = process.env) {
    return join(dirname(credentialsPath(env)), "accounts.json");
}
export const hashBearer = (bearer) => createHash("sha256").update(bearer).digest("hex");
export const newBearer = () => randomBytes(24).toString("base64url");
function isAccount(value) {
    const a = value;
    return !!a && typeof a.id === "string" && typeof a.bearerHash === "string" && /^[0-9a-f]{64}$/.test(a.bearerHash)
        && typeof a.oauth?.token === "string" && typeof a.oauth?.tokenSecret === "string";
}
/** A missing or malformed file reads as no accounts. */
export function loadAccounts(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        return Array.isArray(parsed) ? parsed.filter(isAccount) : [];
    }
    catch {
        return [];
    }
}
export function saveAccounts(path, accounts) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(accounts, null, 2) + "\n", { mode: 0o600 });
    chmodSync(path, 0o600);
}
export function findByBearer(accounts, bearer) {
    const digest = Buffer.from(hashBearer(bearer), "hex");
    let found;
    for (const account of accounts) {
        if (timingSafeEqual(Buffer.from(account.bearerHash, "hex"), digest))
            found = account;
    }
    return found;
}
