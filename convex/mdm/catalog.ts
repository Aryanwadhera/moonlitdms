import { fail } from "../lib/errors";
import { LIMITS } from "../shared";

// The one place that defines every command type: its tier, who may issue it, the typed phrase and the allowed params.
// docs/AGENT.md sections 2 and 8 are the source. Nothing else in the codebase hard-codes a tier.

export const TIERS = ["safe", "standard", "protective", "destructive"] as const;
export type Tier = (typeof TIERS)[number];

export const PROVIDER_IDS = ["agent", "amapi", "fake"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** none: no phrase. assetTag: the asset tag. typeAndAssetTag: "<TYPE> <assetTag>" (for example "WIPE ML-0007"). */
export type PhraseRule = "none" | "assetTag" | "typeAndAssetTag";

export const AGENT_PACKAGE = "company.moonlit.agent";
const STR = LIMITS.shortText;

export type Params = Record<string, unknown>;
export type CommandSpec = {
  tier: Tier;
  /** The typed phrase the requester must send (the portal only; an API key never types one). */
  phrase: PhraseRule;
  providers: readonly ProviderId[];
  /** Not requestable through mdm.command.request: created by agent.policy.* and the catalog flow. */
  internal?: boolean;
  /** Allowlists the params so nothing unexpected is stored or delivered. */
  sanitize(raw: unknown): Params | undefined;
};

const obj = (raw: unknown): Record<string, unknown> => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});

function text(x: unknown, name: string, o: { required?: boolean; max?: number } = {}): string | undefined {
  if (x === undefined || x === null || x === "") {
    if (o.required) fail("VALIDATION", `params.${name} is required`);
    return undefined;
  }
  const max = o.max ?? STR;
  if (typeof x !== "string" || x.length > max) fail("VALIDATION", `params.${name} must be text up to ${max} characters`);
  return x;
}

const none = (): undefined => undefined;

function lostMode(raw: unknown): Params {
  const p = obj(raw);
  const out: Params = {};
  for (const k of ["message", "phone", "phoneNumber", "organization"] as const) {
    const s = text(p[k], k);
    if (s) out[k] = s;
  }
  return out;
}

const AGENT_ONLY = ["agent"] as const;
const ALL_PROVIDERS = ["agent", "amapi", "fake"] as const;

export const COMMAND_CATALOG = {
  // safe
  sync_now: { tier: "safe", phrase: "none", providers: AGENT_ONLY, sanitize: none },
  refresh_telemetry: { tier: "safe", phrase: "none", providers: AGENT_ONLY, sanitize: none },
  ring: {
    tier: "safe",
    phrase: "none",
    providers: AGENT_ONLY,
    sanitize: (raw) => {
      const s = obj(raw).seconds;
      if (s === undefined) return { seconds: 30 };
      if (typeof s !== "number" || !Number.isInteger(s) || s < 1 || s > 60) fail("VALIDATION", "params.seconds must be a whole number from 1 to 60");
      return { seconds: s };
    },
  },
  show_message: {
    tier: "safe",
    phrase: "none",
    providers: AGENT_ONLY,
    sanitize: (raw) => ({ text: text(obj(raw).text, "text", { required: true, max: 300 }) }),
  },
  locate: { tier: "safe", phrase: "none", providers: AGENT_ONLY, sanitize: none },
  // standard
  reboot: { tier: "standard", phrase: "assetTag", providers: ALL_PROVIDERS, sanitize: none },
  restart_kiosk_app: { tier: "standard", phrase: "assetTag", providers: AGENT_ONLY, sanitize: none },
  install_app: {
    tier: "standard",
    phrase: "assetTag",
    providers: AGENT_ONLY,
    sanitize: (raw) => appRef(raw),
  },
  update_app: {
    tier: "standard",
    phrase: "assetTag",
    providers: AGENT_ONLY,
    sanitize: (raw) => appRef(raw),
  },
  // protective (portal only, no second person)
  lock: { tier: "protective", phrase: "assetTag", providers: ALL_PROVIDERS, sanitize: none },
  start_lost_mode: { tier: "protective", phrase: "assetTag", providers: ALL_PROVIDERS, sanitize: lostMode },
  stop_lost_mode: { tier: "protective", phrase: "assetTag", providers: ALL_PROVIDERS, sanitize: none },
  // destructive (portal only, second person approves)
  wipe: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: ALL_PROVIDERS,
    sanitize: (raw) => {
      const p = obj(raw);
      if (p.afterStatus !== "retired" && p.afterStatus !== "in_stock") fail("VALIDATION", "params.afterStatus must be retired or in_stock");
      return { afterStatus: p.afterStatus, storeClosedOrLost: p.storeClosedOrLost === true, wipeExternal: p.wipeExternal === true };
    },
  },
  release: { tier: "destructive", phrase: "typeAndAssetTag", providers: AGENT_ONLY, sanitize: none },
  clear_app_data: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: ALL_PROVIDERS,
    sanitize: (raw) => {
      const pk = obj(raw).packageNames;
      if (!Array.isArray(pk) || pk.length === 0 || pk.length > 20 || pk.some((x) => typeof x !== "string" || x.length === 0 || x.length > STR)) {
        fail("VALIDATION", "params.packageNames must be 1 to 20 package names");
      }
      return { packageNames: pk };
    },
  },
  uninstall_app: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: AGENT_ONLY,
    sanitize: (raw) => {
      const packageName = text(obj(raw).packageName, "packageName", { required: true })!;
      if (packageName === AGENT_PACKAGE) fail("VALIDATION", "The agent cannot uninstall itself. Use release");
      return { packageName };
    },
  },
  reset_unlock_pin: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: AGENT_ONLY,
    // The caller sends only a hash of the new support PIN. The PIN itself never reaches moonlitdms.
    sanitize: (raw) => ({ pinHash: text(obj(raw).pinHash, "pinHash", { required: true, max: 200 }) }),
  },
  // Created by agent.policy.propose / agent.policy.assign (never by mdm.command.request).
  policy_change: { tier: "destructive", phrase: "none", providers: ALL_PROVIDERS, internal: true, sanitize: none },
  // Created by agent.catalog.finalize for a new package or an agent signing-cert change.
  catalog_publish: { tier: "destructive", phrase: "none", providers: AGENT_ONLY, internal: true, sanitize: none },
} as const satisfies Record<string, CommandSpec>;

export type CommandType = keyof typeof COMMAND_CATALOG;
export const COMMAND_TYPES_ALL = Object.keys(COMMAND_CATALOG) as CommandType[];

function appRef(raw: unknown): Params {
  const p = obj(raw);
  const appId = text(p.appId, "appId", { required: true })!;
  const vc = p.versionCode;
  if (vc !== undefined && (typeof vc !== "number" || !Number.isInteger(vc) || vc < 1)) fail("VALIDATION", "params.versionCode must be a positive whole number");
  return { appId, ...(vc !== undefined ? { versionCode: vc } : {}) };
}

export const specOf = (type: string): CommandSpec => COMMAND_CATALOG[type as CommandType] as CommandSpec;

/** The phrase the requester (or, for a destructive command, the approver) must type. */
export function requestPhrase(type: CommandType, assetTag: string): string | undefined {
  const rule = COMMAND_CATALOG[type].phrase as PhraseRule;
  if (rule === "none") return undefined;
  return rule === "assetTag" ? assetTag : `${type.toUpperCase()} ${assetTag}`;
}

export const WIPE_RECENT_MS = 10 * 60 * 1000;
export const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
export const BREAK_GLASS_HOLD_MS = 15 * 60 * 1000;
/** How long an approved or pending command stays deliverable to the device. */
export const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const SAFE_DELIVERY_TTL_MS = 15 * 60 * 1000;
