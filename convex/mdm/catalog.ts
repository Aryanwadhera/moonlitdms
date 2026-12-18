import { fail } from "../lib/errors";
import { validateSupportPin } from "../agent/pin";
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

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
function packageName(raw: unknown): string {
  const pk = text(obj(raw).packageName, "packageName", { required: true, max: 200 })!;
  if (!PACKAGE_RE.test(pk)) fail("VALIDATION", "params.packageName is not a valid Android package name");
  return pk;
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
  // Ends any unlocked session (timed or full) and returns the tablet to Store Lock. Safe: it only increases security.
  relock: { tier: "safe", phrase: "none", providers: AGENT_ONLY, sanitize: none },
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
  // Opens the agent's support screen remotely for `minutes` (docs/AGENT.md section 8). Agent provider only.
  support_session: {
    tier: "protective",
    phrase: "assetTag",
    providers: AGENT_ONLY,
    sanitize: (raw) => {
      const m = obj(raw).minutes;
      if (typeof m !== "number" || !Number.isInteger(m) || m < 5 || m > 240) fail("VALIDATION", "params.minutes must be a whole number from 5 to 240");
      return { minutes: m };
    },
  },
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
    sanitize: (raw) => ({ packageName: packageName(raw) }),
  },
  uninstall_app: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: AGENT_ONLY,
    sanitize: (raw) => {
      const pk = packageName(raw);
      if (pk === AGENT_PACKAGE) fail("VALIDATION", "The agent cannot uninstall itself. Use release");
      return { packageName: pk };
    },
  },
  // Server-side only (never delivered to the agent): on approval the current agent is revoked and the device accepts a new
  // registration for 24 hours. This is the only way to replace a live agent.
  reenroll: { tier: "destructive", phrase: "typeAndAssetTag", providers: AGENT_ONLY, sanitize: none },
  reset_unlock_pin: {
    tier: "destructive",
    phrase: "typeAndAssetTag",
    providers: AGENT_ONLY,
    // MyMoonlit sends only the PBKDF2 hash of the new support PIN. The PIN itself never reaches moonlitdms.
    sanitize: (raw) => ({ pin: validateSupportPin(obj(raw).pin, "params.pin") }),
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

/** Short human text the agent shows for a command. `app` is the catalog version for install_app / update_app, when known. */
export function commandLabel(type: string, app?: { packageName: string; versionName: string }): string {
  const fixed: Record<string, string> = {
    sync_now: "Sync",
    refresh_telemetry: "Refresh status",
    ring: "Ring",
    show_message: "Message",
    locate: "Locate",
    relock: "Lock now",
    reboot: "Restart",
    restart_kiosk_app: "Restart kiosk app",
    lock: "Lock",
    start_lost_mode: "Lost mode on",
    stop_lost_mode: "Lost mode off",
    support_session: "Open support mode",
    wipe: "Erase device",
    release: "Release device",
    clear_app_data: "Clear app data",
    uninstall_app: "Uninstall app",
    policy_change: "Update settings",
    catalog_publish: "Publish app",
    reenroll: "Re-enroll",
    reset_unlock_pin: "Reset support PIN",
  };
  if (type === "install_app" || type === "update_app") {
    const verb = type === "install_app" ? "Install" : "Update";
    if (!app) return `${verb} app`;
    const name = app.packageName === "co.passportos.counter" ? "Passport OS" : app.packageName;
    return `${verb} ${name} ${app.versionName}`;
  }
  return fixed[type] ?? type;
}

/** The phrase the requester (or, for a destructive command, the approver) must type. */
export function requestPhrase(type: CommandType, assetTag: string): string | undefined {
  const rule = COMMAND_CATALOG[type].phrase as PhraseRule;
  if (rule === "none") return undefined;
  return rule === "assetTag" ? assetTag : `${type.toUpperCase()} ${assetTag}`;
}

/** Commands the server completes itself on approval; they are never delivered to the agent. */
export const SERVER_SIDE_TYPES = ["reenroll", "reset_unlock_pin"] as const;
export const REENROLL_WINDOW_MS = 24 * 60 * 60 * 1000;

export const WIPE_RECENT_MS = 10 * 60 * 1000;
export const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
// Founder decision 2026-12-17: while the owner is the sole admin, self-approval is available immediately (no hold).
export const BREAK_GLASS_HOLD_MS = 0;
/** How long an approved or pending command stays deliverable to the device. */
export const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const SAFE_DELIVERY_TTL_MS = 15 * 60 * 1000;
