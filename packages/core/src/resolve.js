import { SplitwiseError } from "./errors.js";
const normalize = (s) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const displayName = (person) => [person.first_name, person.last_name].filter(Boolean).join(" ");
function resolve(ref, values, label, kind, first) {
    const unique = [...new Map(values.map(v => [v.id, v])).values()];
    const name = typeof ref === "string" ? normalize(ref) : "";
    let matches = unique.filter(v => typeof ref === "number" ? v.id === ref : normalize(label(v)) === name);
    if (typeof ref === "string" && matches.length === 0 && first) {
        matches = unique.filter(v => normalize(first(v)) === name);
    }
    if (matches.length === 1)
        return matches[0];
    if (matches.length > 1) {
        throw new SplitwiseError("AMBIGUOUS_NAME", `Multiple ${kind} matches. Retry with an ID.`, {
            details: { matches: matches.map(v => ({ id: v.id, name: label(v) })) },
        });
    }
    throw new SplitwiseError("NOT_FOUND", `No matching ${kind} was found.`);
}
function stringId(ref) {
    if (typeof ref !== "string")
        return undefined;
    const name = normalize(ref);
    return /^\d+$/.test(name) ? Number(name) : undefined;
}
export function resolveGroup(ref, groups) {
    const id = stringId(ref);
    const knownId = id !== undefined && Number.isSafeInteger(id) && groups.some(group => group.id === id);
    return resolve(knownId ? id : ref, groups, g => g.name, "group");
}
export const resolvePerson = (ref, people) => resolve(stringId(ref) ?? ref, people, displayName, "person", p => p.first_name);
