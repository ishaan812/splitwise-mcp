import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { credentialsPath, type OAuthTokenPair } from "@splitwise-mcp/core";

/** One person's connected Splitwise account in hosted mode; only a hash of its MCP bearer is stored. */
export type Account = {
  id: string;
  bearerHash: string;
  oauth: OAuthTokenPair;
  /** Stable across email changes, so reconnecting always replaces the person's previous record. */
  splitwiseUserId?: number;
  name: string;
  email: string;
  createdAt: string;
};

export function accountsPath(env = process.env): string {
  return join(dirname(credentialsPath(env)), "accounts.json");
}

export const hashBearer = (bearer: string) => createHash("sha256").update(bearer).digest("hex");

export const newBearer = () => randomBytes(24).toString("base64url");

function isAccount(value: unknown): value is Account {
  const a = value as Partial<Account> | null;
  return !!a && typeof a.id === "string" && typeof a.bearerHash === "string" && /^[0-9a-f]{64}$/.test(a.bearerHash)
    && typeof a.oauth?.token === "string" && typeof a.oauth?.tokenSecret === "string";
}

/** A missing or malformed file reads as no accounts. */
export function loadAccounts(path: string): Account[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isAccount) : [];
  } catch {
    return [];
  }
}

export function saveAccounts(path: string, accounts: Account[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Write-then-rename, so a failed write (e.g. a full disk) leaves the previous file intact.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(accounts, null, 2) + "\n", { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function findByBearer(accounts: Account[], bearer: string): Account | undefined {
  const digest = Buffer.from(hashBearer(bearer), "hex");
  let found: Account | undefined;
  for (const account of accounts) {
    if (timingSafeEqual(Buffer.from(account.bearerHash, "hex"), digest)) found = account;
  }
  return found;
}
