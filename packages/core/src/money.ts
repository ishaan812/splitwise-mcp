import { SplitwiseError } from "./errors.js";
import type { ExpenseShare, ShareFields } from "./types.js";

export type Split = { user_id: number; value?: string; paid?: string };
export type SplitMethod = "equal" | "exact" | "percent" | "shares";

export function minorUnits(value: string): bigint {
  if (!/^\d{1,18}(\.\d{1,2})?$/.test(value)) {
    throw new SplitwiseError("INVALID_INPUT", "Money must be a non-negative decimal string with at most two decimal places.");
  }
  const [whole, fraction = ""] = value.split(".");
  return 100n * BigInt(whole) + BigInt(fraction.padEnd(2, "0"));
}

function weight(value: string | undefined): bigint {
  if (!value || !/^\d{1,18}(\.\d{1,6})?$/.test(value)) {
    throw new SplitwiseError("INVALID_INPUT", "Weights and percentages must be decimal strings with up to six decimal places.");
  }
  const [whole, fraction = ""] = value.split(".");
  return 1_000_000n * BigInt(whole) + BigInt(fraction.padEnd(6, "0"));
}

export function decimal(cents: bigint): string {
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);

function allocate(cost: bigint, weights: bigint[], total: bigint, people: Split[]): bigint[] {
  const numerators = weights.map(value => cost * value);
  const amounts = numerators.map(value => value / total);
  const order = numerators.map((value, i) => ({ i, remainder: value % total }))
    .sort((a, b) => a.remainder === b.remainder
      ? people[a.i].user_id - people[b.i].user_id
      : a.remainder > b.remainder ? -1 : 1);
  const leftover = Number(cost - sum(amounts));
  for (let i = 0; i < leftover; i++) amounts[order[i].i]++;
  return amounts;
}

export function splitExpense(
  cost: string, method: SplitMethod, people: Split[], payerOnly: { user_id: number; paid: string }[] = [],
): ExpenseShare[] {
  const cents = minorUnits(cost);
  const all = [...people, ...payerOnly];
  if (cents <= 0n || people.length === 0 || new Set(all.map(p => p.user_id)).size !== all.length) {
    throw new SplitwiseError("INVALID_INPUT", "Use a positive cost and a non-empty list of distinct participants.");
  }
  const paid = all.map(p => minorUnits(p.paid ?? "0"));
  if (sum(paid) !== cents) throw new SplitwiseError("INVALID_INPUT", "Paid amounts must sum exactly to the cost.");
  let owed: bigint[];
  if (method === "exact") {
    owed = people.map(p => minorUnits(p.value ?? ""));
    if (sum(owed) !== cents) throw new SplitwiseError("INVALID_INPUT", "Exact amounts owed must sum exactly to the cost.");
  } else {
    if (method === "equal" && people.some(p => p.value !== undefined)) {
      throw new SplitwiseError("INVALID_INPUT", "An equal split does not take participant values.");
    }
    const weights = people.map(p => method === "equal" ? 1n : weight(p.value));
    const total = sum(weights);
    if (!total || (method === "percent" && total !== 100_000_000n)) {
      throw new SplitwiseError("INVALID_INPUT", method === "percent" ? "Percentages must sum to 100." : "At least one share weight must be positive.");
    }
    owed = allocate(cents, weights, total, people);
  }
  return all.map((p, i) => ({ user_id: p.user_id, paid_share: decimal(paid[i]), owed_share: decimal(owed[i] ?? 0n) }));
}

export function shareFields(shares: ExpenseShare[]): ShareFields {
  const fields: ShareFields = {};
  [...shares].sort((a, b) => a.user_id - b.user_id).forEach((p, i) => {
    fields[`users__${i}__user_id`] = p.user_id;
    fields[`users__${i}__paid_share`] = p.paid_share;
    fields[`users__${i}__owed_share`] = p.owed_share;
  });
  return fields;
}
