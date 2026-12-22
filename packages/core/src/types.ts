export interface Person {
  id: number;
  first_name: string;
  last_name?: string | null;
  email?: string;
}

export interface Balance {
  currency_code: string;
  amount: string;
}

export interface Debt extends Balance {
  from: number;
  to: number;
}

export interface Friend extends Person {
  balance: Balance[];
  groups?: { group_id: number; balance: Balance[] }[];
}

export interface Group {
  id: number;
  name: string;
  members: (Person & { balance: Balance[] })[];
  original_debts: Debt[];
  simplified_debts: Debt[];
  simplify_by_default?: boolean;
}

export interface Category {
  id: number;
  name: string;
  subcategories?: Category[];
}

export interface Currency {
  currency_code: string;
  unit: string;
}

export interface ExpenseShare {
  user_id: number;
  paid_share: string;
  owed_share: string;
}

export interface Expense {
  id: number;
  group_id?: number | null;
  description: string;
  details?: string | null;
  cost: string;
  currency_code: string;
  date: string;
  payment?: boolean;
  deleted_at?: string | null;
  users: ExpenseShare[];
}

export interface Comment {
  id: number;
  relation_id: number;
  content: string;
}

export interface ExpenseFilter {
  group_id?: number;
  friend_id?: number;
  dated_after?: string;
  dated_before?: string;
  limit?: number;
  offset?: number;
}

export interface ExpenseFields {
  description?: string;
  details?: string | null;
  date?: string;
  category_id?: number;
  currency_code?: string;
}

export type ShareField = `users__${number}__${"user_id" | "paid_share" | "owed_share"}`;
export type ShareFields = Partial<Record<ShareField, string | number>>;
export type ExpensePatch = ExpenseFields & ShareFields & { group_id?: number; cost?: string };
export type NewExpense = ExpensePatch & { group_id: number; cost: string; description: string; payment?: boolean };
