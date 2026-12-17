import { v, type Infer, type Validator } from "convex/values";
import { LIMITS } from "../shared";
import { fail } from "./errors";

// Patch helpers: every patch field is optional and can be null to clear it.
type Optional<T extends Record<string, Validator<any, "required", any>>> = {
  [K in keyof T]: Validator<Infer<T[K]> | undefined, "optional", never>;
};
type OptionalNullable<T extends Record<string, Validator<any, "required", any>>> = {
  [K in keyof T]: Validator<Infer<T[K]> | null | undefined, "optional", never>;
};

export function optionalFields<T extends Record<string, Validator<any, "required", any>>>(fields: T): Optional<T> {
  return Object.fromEntries(Object.entries(fields).map(([k, x]) => [k, v.optional(x)])) as any;
}

export function nullableFields<T extends Record<string, Validator<any, "required", any>>>(fields: T): OptionalNullable<T> {
  return Object.fromEntries(Object.entries(fields).map(([k, x]) => [k, v.optional(v.union(x, v.null()))])) as any;
}

// Turns an API patch into db changes: null clears the field (undefined removes it in db.patch).
export function toChanges(patch: Record<string, unknown>): { changes: Record<string, unknown>; fields: string[] } {
  const changes: Record<string, unknown> = {};
  const fields: string[] = [];
  for (const [k, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    changes[k] = val === null ? undefined : val;
    fields.push(k);
  }
  if (fields.length === 0) fail("VALIDATION", "Nothing to update");
  return { changes, fields };
}

const LONG_TEXT_KEYS = new Set(["notes", "purposeNote", "warrantyNotes", "address", "note"]);
// fileName is length-checked by files.storedFileName (accepts 1000, stores 200).
const SKIP_KEYS = new Set(["cursor", "fileName"]);

// Text length limits (200 short, 5000 notes) and money as non-negative integer cents.
export function checkArgs(value: unknown, key = ""): void {
  if (typeof value === "string") {
    if (SKIP_KEYS.has(key)) return;
    const max = LONG_TEXT_KEYS.has(key) ? LIMITS.longText : LIMITS.shortText;
    if (value.length > max) fail("VALIDATION", `${key || "Text"} is too long (max ${max} characters)`);
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("VALIDATION", `${key} must be a finite number`);
    if (key.endsWith("Cents") && (!Number.isSafeInteger(value) || value < 0)) {
      fail("VALIDATION", `${key} must be a non-negative integer number of cents`);
    }
  } else if (Array.isArray(value)) {
    for (const x of value) checkArgs(x, key);
  } else if (value && typeof value === "object") {
    for (const [k, x] of Object.entries(value)) checkArgs(x, k);
  }
}

// Connections never store credentials. Applied to connections.* ops before dispatch.
const SECRET_KEY = /pass|pin|puk|secret/i;
export function rejectSecretKeys(value: unknown): void {
  if (Array.isArray(value)) value.forEach(rejectSecretKeys);
  else if (value && typeof value === "object") {
    for (const [k, x] of Object.entries(value)) {
      if (SECRET_KEY.test(k)) fail("VALIDATION", "Passwords, PINs and PUKs must never be stored here");
      rejectSecretKeys(x);
    }
  }
}

export function omit<T extends Record<string, any>, K extends string>(obj: T, keys: readonly K[]): Omit<T, K> {
  const out: Record<string, unknown> = { ...obj };
  for (const k of keys) delete out[k];
  return out as Omit<T, K>;
}
