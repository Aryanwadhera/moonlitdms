import { v, type Infer } from "convex/values";

// Heartbeat telemetry (docs/AGENT.md section 5). Everything is optional. `normalizeTelemetry` takes the raw JSON from the
// device, keeps only the known fields with sane types and sizes, and drops the rest, so the strict validator below never
// rejects a newer agent that sends extra fields.

export const INSTALL_STATES = ["downloading", "verifying", "installing", "needs_user_action", "installed", "failed"] as const;
export const vInstall = v.object({
  package: v.string(),
  versionCode: v.optional(v.number()),
  state: v.union(v.literal("downloading"), v.literal("verifying"), v.literal("installing"), v.literal("needs_user_action"), v.literal("installed"), v.literal("failed")),
  pct: v.optional(v.number()),
  code: v.optional(v.string()),
  message: v.optional(v.string()),
  at: v.number(),
});

export const NET_STATES = ["online", "no_internet", "captive", "offline"] as const;

export const vTelemetry = v.object({
  battery: v.optional(
    v.object({
      pct: v.optional(v.number()),
      charging: v.optional(v.boolean()),
      plugged: v.optional(v.string()),
      health: v.optional(v.string()),
      tempC: v.optional(v.number()),
    }),
  ),
  storage: v.optional(v.object({ freeBytes: v.optional(v.number()), totalBytes: v.optional(v.number()) })),
  memory: v.optional(v.object({ availBytes: v.optional(v.number()), totalBytes: v.optional(v.number()) })),
  os: v.optional(
    v.object({
      androidVersion: v.optional(v.string()),
      sdk: v.optional(v.number()),
      securityPatch: v.optional(v.string()),
      buildId: v.optional(v.string()),
    }),
  ),
  uptimeMs: v.optional(v.number()),
  bootAt: v.optional(v.number()),
  network: v.optional(
    v.object({
      type: v.string(),
      ssid: v.optional(v.string()),
      rssi: v.optional(v.number()),
      ip: v.optional(v.string()),
      carrier: v.optional(v.string()),
      signalLevel: v.optional(v.number()),
      state: v.optional(v.union(v.literal("online"), v.literal("no_internet"), v.literal("captive"), v.literal("offline"))),
      weak: v.optional(v.boolean()),
    }),
  ),
  sims: v.optional(
    v.array(v.object({ slot: v.number(), iccid: v.optional(v.string()), carrier: v.optional(v.string()), phoneNumber: v.optional(v.string()) })),
  ),
  kiosk: v.optional(
    v.object({
      package: v.optional(v.string()),
      inLockTask: v.optional(v.boolean()),
      foreground: v.optional(v.boolean()),
      lastForegroundAt: v.optional(v.number()),
    }),
  ),
  apps: v.optional(v.array(v.object({ package: v.string(), versionName: v.optional(v.string()), versionCode: v.optional(v.number()) }))),
  screenOn: v.optional(v.boolean()),
  install: v.optional(vInstall),
  supportSession: v.optional(v.object({ startedAt: v.number(), until: v.number(), by: v.union(v.literal("pin"), v.literal("remote")), codeId: v.optional(v.string()), codeLabel: v.optional(v.string()), full: v.optional(v.boolean()) })),
  location: v.optional(v.object({ lat: v.number(), lng: v.number(), accuracyM: v.optional(v.number()), at: v.optional(v.number()) })),
  agentVersion: v.optional(v.string()),
  policyVersionApplied: v.optional(v.number()),
  errors: v.optional(v.array(v.object({ code: v.string(), at: v.optional(v.number()) }))),
});
export type Telemetry = Infer<typeof vTelemetry>;

type R = Record<string, unknown>;
const isObj = (x: unknown): x is R => !!x && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const nonNeg = (x: unknown): number | undefined => {
  const n = num(x);
  return n !== undefined && n >= 0 ? n : undefined;
};
const str = (x: unknown, max = 200): string | undefined => (typeof x === "string" && x.length > 0 ? x.slice(0, max) : undefined);
const bool = (x: unknown): boolean | undefined => (typeof x === "boolean" ? x : undefined);

function clean<T extends R>(o: T): T | undefined {
  const out = Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined)) as T;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeTelemetry(raw: unknown): Telemetry {
  const t = isObj(raw) ? raw : {};
  const out: Telemetry = {};
  if (isObj(t.battery)) {
    const b = t.battery;
    const pct = num(b.pct);
    out.battery = clean({
      pct: pct === undefined ? undefined : Math.min(100, Math.max(0, pct)),
      charging: bool(b.charging),
      plugged: str(b.plugged, 30),
      health: str(b.health, 30),
      tempC: num(b.tempC),
    });
  }
  if (isObj(t.storage)) out.storage = clean({ freeBytes: nonNeg(t.storage.freeBytes), totalBytes: nonNeg(t.storage.totalBytes) });
  if (isObj(t.memory)) out.memory = clean({ availBytes: nonNeg(t.memory.availBytes), totalBytes: nonNeg(t.memory.totalBytes) });
  if (isObj(t.os)) {
    out.os = clean({
      androidVersion: str(t.os.androidVersion, 30),
      sdk: nonNeg(t.os.sdk),
      securityPatch: str(t.os.securityPatch, 30),
      buildId: str(t.os.buildId, 60),
    });
  }
  out.uptimeMs = nonNeg(t.uptimeMs);
  out.bootAt = nonNeg(t.bootAt);
  if (isObj(t.network)) {
    const type = str(t.network.type, 20);
    if (type) {
      out.network = clean({
        type,
        ssid: str(t.network.ssid, 64),
        rssi: num(t.network.rssi),
        ip: str(t.network.ip, 64),
        carrier: str(t.network.carrier, 64),
        signalLevel: num(t.network.signalLevel),
        state: NET_STATES.includes(t.network.state as never) ? (t.network.state as "online") : undefined,
        weak: typeof t.network.weak === "boolean" ? t.network.weak : undefined,
      }) as Telemetry["network"];
    }
  }
  if (Array.isArray(t.sims)) {
    out.sims = t.sims
      .filter(isObj)
      .slice(0, 4)
      .map((s, i) => ({
        slot: nonNeg(s.slot) ?? i,
        iccid: str(s.iccid, 32),
        carrier: str(s.carrier, 64),
        phoneNumber: str(s.phoneNumber, 32),
      }));
  }
  if (isObj(t.kiosk)) {
    out.kiosk = clean({
      package: str(t.kiosk.package, 200),
      inLockTask: bool(t.kiosk.inLockTask),
      foreground: bool(t.kiosk.foreground),
      lastForegroundAt: nonNeg(t.kiosk.lastForegroundAt),
    });
  }
  if (Array.isArray(t.apps)) {
    out.apps = t.apps
      .filter(isObj)
      .slice(0, 300)
      .flatMap((a) => {
        const pkg = str(a.package, 200);
        return pkg ? [{ package: pkg, versionName: str(a.versionName, 60), versionCode: nonNeg(a.versionCode) }] : [];
      });
  }
  out.screenOn = bool(t.screenOn);
  if (isObj(t.install)) {
    const pkg = str(t.install.package, 200);
    const state = (INSTALL_STATES as readonly unknown[]).includes(t.install.state) ? (t.install.state as (typeof INSTALL_STATES)[number]) : undefined;
    const at = nonNeg(t.install.at);
    if (pkg && state && at !== undefined) {
      const pct = nonNeg(t.install.pct);
      out.install = clean({
        package: pkg,
        versionCode: nonNeg(t.install.versionCode),
        state,
        pct: pct === undefined ? undefined : Math.min(100, pct),
        code: str(t.install.code, 60),
        message: str(t.install.message, 200),
        at,
      }) as Telemetry["install"];
    }
  }
  if (isObj(t.supportSession)) {
    const startedAt = nonNeg(t.supportSession.startedAt);
    const until = nonNeg(t.supportSession.until);
    const by = t.supportSession.by;
    if (startedAt !== undefined && until !== undefined && (by === "pin" || by === "remote")) {
      const codeId = by === "pin" ? str(t.supportSession.codeId, 40) : undefined;
      const codeLabel = by === "pin" ? str(t.supportSession.codeLabel, 40) : undefined;
      const full = t.supportSession.full === true;
      out.supportSession = { startedAt, until, by, ...(codeId ? { codeId } : {}), ...(codeLabel ? { codeLabel } : {}), ...(full ? { full: true } : {}) };
    }
  }
  if (isObj(t.location)) {
    const lat = num(t.location.lat);
    const lng = num(t.location.lng);
    if (lat !== undefined && lng !== undefined && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      out.location = { lat, lng, accuracyM: nonNeg(t.location.accuracyM), at: nonNeg(t.location.at) };
    }
  }
  out.agentVersion = str(t.agentVersion, 60);
  out.policyVersionApplied = nonNeg(t.policyVersionApplied);
  if (Array.isArray(t.errors)) {
    out.errors = t.errors
      .filter(isObj)
      .slice(0, 20)
      .flatMap((e) => {
        const code = str(e.code, 60);
        return code ? [{ code, at: nonNeg(e.at) }] : [];
      });
  }
  // Remove undefined keys (Convex rejects explicit undefined inside nested objects sent as arguments).
  return JSON.parse(JSON.stringify(out)) as Telemetry;
}
