export const me = { id: 11, first_name: "Ada", last_name: "Lovelace", email: "ada@example.test" };
export const friend = { id: 22, first_name: "Grace", last_name: "Hopper", balance: [{ currency_code: "USD", amount: "-1.25" }] };
export const group = {
    id: 3, name: "Housemates", members: [{ ...me, balance: [] }, friend],
    original_debts: [{ from: 11, to: 22, currency_code: "USD", amount: "1.25" }],
    simplified_debts: [],
};
export const expense = {
    id: 30, group_id: 3, cost: "3.01", currency_code: "USD", description: "Tea",
    date: "2025-01-01T00:00:00Z", users: [
        { user_id: 11, paid_share: "3.01", owed_share: "1.51" },
        { user_id: 22, paid_share: "0.00", owed_share: "1.50" },
    ],
};
