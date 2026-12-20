import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { hmacHex, open, type Sealed } from "../lib/crypto";
import { processEnv } from "../mdm/env";
import { fail } from "../lib/errors";
import { completeCommand, effectiveStatus } from "../mdm/commands";
import { commandLabel } from "../mdm/catalog";
import { normMac } from "../mdm/util";
import { DEVICE_PURPOSES } from "../shared";
import { nextAssetTag, normSerial } from "../devices";
import { vTelemetry, type Telemetry } from "./telemetry";
import { stripPin } from "./pin";
import { getStaffCode, STAFF_CODE_ID, STAFF_CODE_LABEL } from "./staffCode";
import { activeAgentFor, DEFAULT_AGENT_POLICY_KEY, DEMO_AGENT_POLICY_KEY, ensureAgentPolicySeeded } from "./util";

const KIOSK_RUNNING_MS = 3 * 60 * 1000;
const WIPE_SILENT_MS = 5 * 60 * 1000;
export { KIOSK_RUNNING_MS };

const agentActor = (id: string) => ({ sub: `agent:${id}` });

// ---------- auth lookup ----------

/** Key material for verifying a device JWT. Null when the agent is unknown. `revoked`: revoked, released, or its asset is retired. */
export const getForAuth = internalQuery({
  args: { agentDeviceId: v.string() },
  handler: async (ctx, a) => {
    const id = ctx.db.normalizeId("agentDevices", a.agentDeviceId);
    const ad = id ? await ctx.db.get(id) : null;
    if (!ad) return null;
    const d = ad.revokedAt === undefined ? await ctx.db.get(ad.deviceId) : null;
    const revoked = ad.revokedAt !== undefined || !d || d.status === "retired" || d.retiredAt !== undefined;
    return { _id: ad._id, publicKeyJwk: ad.publicKeyJwk, revoked };
  },
});

// ---------- register ----------

const vHardware = v.object({
  serial: v.optional(v.string()),
  imei: v.optional(v.string()),
  imei2: v.optional(v.string()),
  wifiMac: v.optional(v.string()),
  brand: v.optional(v.string()),
  manufacturer: v.optional(v.string()),
  model: v.optional(v.string()),
  androidVersion: v.optional(v.string()),
  sdk: v.optional(v.number()),
  securityPatch: v.optional(v.string()),
});

export type RegisterResult =
  | { ok: true; agentDeviceId: string; deviceId: string; assetTag: string; pollSeconds: number; heartbeatSeconds: number }
  | { ok: false; code: "UNAUTHENTICATED" | "CONFLICT" | "VALIDATION"; message: string };

async function nonRetiredBySerial(ctx: QueryCtx, serialNorm: string) {
  const rows = await ctx.db.query("devices").withIndex("by_serial_norm", (q) => q.eq("serialNorm", serialNorm)).collect();
  return rows.filter((d) => d.status !== "retired" && d.retiredAt === undefined);
}

async function queueUnmatched(ctx: MutationCtx, serialNorm: string | undefined, serial: string | undefined, reason: string) {
  const name = `agent-register:${serialNorm ?? "unknown"}`;
  const existing = await ctx.db.query("mdmUnmatched").withIndex("by_provider_device", (q) => q.eq("providerDeviceName", name)).first();
  const now = Date.now();
  if (existing) {
    if (existing.resolvedAt === undefined) await ctx.db.patch(existing._id, { reason, serial, seenAt: now });
  } else {
    await ctx.db.insert("mdmUnmatched", { provider: "agent", providerDeviceName: name, serial, reason, seenAt: now });
  }
  await audit(ctx, { actor: "system", action: "agent.register.conflict", targetType: "mdmUnmatched", targetId: name, meta: { reason } });
}

const digits = (s: string) => s.replace(/\D+/g, "");

export const register = internalMutation({
  args: {
    tokenHash: v.string(),
    publicKeyJwk: v.object({ kty: v.string(), crv: v.string(), x: v.string(), y: v.string() }),
    thumbprint: v.string(),
    agentVersion: v.optional(v.string()),
    hardware: vHardware,
  },
  handler: async (ctx, a): Promise<RegisterResult> => {
    const now = Date.now();
    const deny = (code: "UNAUTHENTICATED" | "CONFLICT" | "VALIDATION", message: string): RegisterResult => ({ ok: false, code, message });
    const enr = await ctx.db.query("agentEnrollments").withIndex("by_token_hash", (q) => q.eq("tokenHash", a.tokenHash)).first();
    if (!enr || enr.usedAt !== undefined || enr.revokedAt !== undefined || now > enr.expiresAt) {
      return deny("UNAUTHENTICATED", "This enrollment token is invalid, used or expired");
    }
    const dupKey = await ctx.db.query("agentDevices").withIndex("by_thumbprint", (q) => q.eq("thumbprint", a.thumbprint)).first();
    if (dupKey && dupKey.revokedAt === undefined) return deny("CONFLICT", "This device key is already registered");

    const hw = a.hardware;
    const serial = hw.serial?.trim();
    const serialNorm = serial ? normSerial(serial) : undefined;
    let device: Doc<"devices"> | null = null;
    let boundVia: "asset" | "serial" | "autocreate" = "asset";
    const mismatch: string[] = [];

    if (enr.deviceId) {
      device = await ctx.db.get(enr.deviceId);
      if (!device || device.status === "retired" || device.retiredAt !== undefined) return deny("CONFLICT", "The asset this token was created for is retired or gone");
      if (serialNorm && serialNorm !== device.serialNorm) {
        const owner = (await nonRetiredBySerial(ctx, serialNorm)).find((o) => o._id !== device!._id);
        if (owner) {
          await queueUnmatched(ctx, serialNorm, serial, `Enrolled for ${device.assetTag} but the hardware serial belongs to ${owner.assetTag}`);
          return deny("CONFLICT", "This hardware serial number belongs to a different asset");
        }
        mismatch.push("serial"); // recorded, never overwritten
      }
    } else {
      if (!serialNorm) return deny("VALIDATION", "The device did not report a serial number");
      const hits = await nonRetiredBySerial(ctx, serialNorm);
      if (hits.length > 1) {
        await queueUnmatched(ctx, serialNorm, serial, "Serial matches more than one non-retired asset");
        return deny("CONFLICT", "This serial number matches more than one asset");
      }
      if (hits.length === 1) {
        device = hits[0];
        boundVia = "serial";
      } else boundVia = "autocreate";
    }

    if (device) {
      // A live agent is never replaced by a token: that needs an approved `reenroll` (docs/AGENT.md section 2).
      if (await activeAgentFor(ctx, device._id)) {
        await queueUnmatched(ctx, serialNorm, serial, `${device.assetTag} already has a live agent. Request a reenroll (second admin approves) first`);
        return deny("CONFLICT", "This asset already has a live agent. Replacing it needs an approved reenroll");
      }
      if (device.awaitingReenrollUntil !== undefined && now > device.awaitingReenrollUntil) {
        return deny("CONFLICT", "The 24-hour re-enrollment window for this asset has closed. Request a reenroll again");
      }
    }

    if (device && device.mdmProvider && device.mdmProvider !== "agent" && device.mdmDeviceName) {
      await queueUnmatched(ctx, serialNorm, serial, `${device.assetTag} is already managed by ${device.mdmProvider}. Release it there first`);
      return deny("CONFLICT", `This asset is already managed by ${device.mdmProvider}`);
    }

    const imei = hw.imei ? digits(hw.imei) : undefined;
    const imeiClash = async (excl?: Id<"devices">) =>
      !!imei &&
      (await ctx.db.query("devices").withIndex("by_imei", (q) => q.eq("imei", imei)).collect()).some((o) => o._id !== excl && o.status !== "retired" && o.retiredAt === undefined);

    let autocreated = false;
    if (!device) {
      const purpose = (DEVICE_PURPOSES as readonly string[]).includes(enr.purpose) ? (enr.purpose as (typeof DEVICE_PURPOSES)[number]) : "passport_kiosk";
      const model = hw.model?.trim();
      const deviceId = await ctx.db.insert("devices", {
        assetTag: await nextAssetTag(ctx),
        name: `${model || "Tablet"} ${serial!.slice(-4)}`.slice(0, 200),
        type: "tablet",
        make: (hw.manufacturer || hw.brand)?.slice(0, 200),
        model: model?.slice(0, 200),
        serial: serial!.slice(0, 200),
        serialNorm: serialNorm!,
        imei: imei && !(await imeiClash()) ? imei : undefined,
        wifiMac: hw.wifiMac?.slice(0, 50),
        osName: "Android",
        status: "deployed",
        purpose,
        createdAt: now,
        createdBySub: enr.createdBySub,
        updatedAt: now,
      });
      device = (await ctx.db.get(deviceId))!;
      autocreated = true;
    }

    const fill: Partial<Doc<"devices">> = {};
    if (!autocreated) {
      if (imei) {
        if (!device.imei) {
          if (await imeiClash(device._id)) mismatch.push("imei");
          else fill.imei = imei;
        } else if (device.imei !== imei) mismatch.push("imei");
      }
      if (hw.wifiMac) {
        if (!device.wifiMac) fill.wifiMac = hw.wifiMac.slice(0, 50);
        else if (normMac(device.wifiMac) !== normMac(hw.wifiMac)) mismatch.push("wifiMac");
      }
    }

    await ensureAgentPolicySeeded(ctx);
    // A demo device with no policy yet gets the demo policy, unless the enrollment named another one on purpose.
    const policyKey = device.purpose === "demo" && enr.policyKey === DEFAULT_AGENT_POLICY_KEY && !device.mdmPolicyKey ? DEMO_AGENT_POLICY_KEY : enr.policyKey;
    const policy = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", policyKey)).first();
    const agentDeviceId = await ctx.db.insert("agentDevices", {
      deviceId: device._id,
      publicKeyJwk: a.publicKeyJwk,
      kid: a.thumbprint,
      thumbprint: a.thumbprint,
      agentVersion: a.agentVersion,
      registeredAt: now,
      lastSeenAt: now,
      policyKey,
      supportPin: enr.supportPin,
    });
    await ctx.db.patch(enr._id, { usedAt: now, deviceId: device._id });
    await ctx.db.patch(device._id, {
      ...fill,
      mdmProvider: "agent",
      mdmDeviceName: agentDeviceId,
      mdmPolicyKey: policyKey,
      awaitingReenrollUntil: undefined,
      updatedAt: now,
    });

    const prior = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", device!._id)).collect();
    for (const p of prior) await ctx.db.delete(p._id);
    await ctx.db.insert("mdmSnapshots", {
      deviceId: device._id,
      provider: "agent",
      providerDeviceName: agentDeviceId,
      state: "ACTIVE",
      lastStatusReportAt: now,
      osVersion: hw.androidVersion,
      securityPatch: hw.securityPatch,
      androidSdk: hw.sdk,
      agentVersion: a.agentVersion,
      hardware: { serial: serial, imei, wifiMac: hw.wifiMac, brand: hw.brand ?? hw.manufacturer, model: hw.model },
      identityMismatch: mismatch,
      syncedAt: now,
    });

    await audit(ctx, {
      actor: agentActor(agentDeviceId),
      action: "agent.register",
      targetType: "agentDevice",
      targetId: agentDeviceId,
      deviceId: device._id,
      meta: { via: boundVia, identityMismatch: mismatch, agentVersion: a.agentVersion ?? null, enrollmentId: enr._id },
    });
    if (autocreated) {
      await audit(ctx, { actor: "system", action: "agent.autocreate", targetType: "device", targetId: device._id, deviceId: device._id, meta: { assetTag: device.assetTag } });
    }
    const body = (policy?.body ?? {}) as { heartbeatSeconds?: number; pollSeconds?: number };
    return {
      ok: true,
      agentDeviceId,
      deviceId: device._id,
      assetTag: device.assetTag,
      heartbeatSeconds: typeof body.heartbeatSeconds === "number" ? body.heartbeatSeconds : 60,
      pollSeconds: typeof body.pollSeconds === "number" ? body.pollSeconds : 15,
    };
  },
});

// ---------- commands for the device ----------

async function deliverable(ctx: QueryCtx, ad: Doc<"agentDevices">) {
  const now = Date.now();
  const all = await ctx.db.query("mdmCommands").withIndex("by_device", (q) => q.eq("deviceId", ad.deviceId)).order("desc").take(100);
  const rows = all
    .filter((c) => (c.status === "approved" || c.status === "pending") && effectiveStatus(c, now) === c.status)
    .sort((x, y) => (x.approvedAt ?? x.requestedAt) - (y.approvedAt ?? y.requestedAt) || x._creationTime - y._creationTime);
  const out = [];
  for (const c of rows) {
    out.push({
      id: c._id as string,
      type: c.type,
      label: commandLabel(c.type, c.type === "install_app" || c.type === "update_app" ? await appVersionFor(ctx, c.params) : undefined),
      params: c.params ?? {},
      ...(c.requestedByName ? { requestedByName: c.requestedByName } : {}),
      issuedAt: c.approvedAt ?? c.requestedAt,
      expiresAt: c.expiresAt ?? now + 60_000,
    });
  }
  return out;
}

/** The catalog version an install_app / update_app refers to (its versionCode, else the stable release). */
async function appVersionFor(ctx: QueryCtx, params: unknown) {
  const p = (params ?? {}) as { appId?: string; versionCode?: number };
  const appId = p.appId ? ctx.db.normalizeId("agentApps", p.appId) : null;
  if (!appId) return undefined;
  const all = await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", appId)).collect();
  const active = all.filter((x) => x.status === "active");
  const ver = p.versionCode !== undefined ? active.find((x) => x.versionCode === p.versionCode) : active.filter((x) => x.channel === "stable").sort((a, b) => b.versionCode - a.versionCode)[0];
  return ver ? { packageName: ver.packageName, versionName: ver.versionName } : undefined;
}

/** The stable, active catalog version of a package (the kiosk app), if any. */
async function stableAppFor(ctx: QueryCtx, packageName: string | undefined) {
  if (!packageName) return undefined;
  const app = await ctx.db.query("agentApps").withIndex("by_package", (q) => q.eq("packageName", packageName)).first();
  if (!app) return undefined;
  const all = await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", app._id)).collect();
  const ver = all.filter((x) => x.status === "active" && x.channel === "stable").sort((a, b) => b.versionCode - a.versionCode)[0];
  return ver ? { appId: app._id as string, packageName: ver.packageName, versionCode: ver.versionCode, versionName: ver.versionName } : undefined;
}

export async function liveAgent(ctx: QueryCtx, id: Id<"agentDevices">) {
  const ad = await ctx.db.get(id);
  if (!ad || ad.revokedAt !== undefined) fail("AGENT_REVOKED", "This device is not managed");
  return ad;
}

/** `liveUntil` goes into a response only while live mode is on. */
const liveField = (ad: Doc<"agentDevices">, now: number) => (ad.liveUntil !== undefined && ad.liveUntil > now ? { liveUntil: ad.liveUntil } : {});

/** Store Wi-Fi of a location, passwords opened from their seals. Only ever built for the device's own policy response. */
async function wifiFor(loc: Doc<"deviceLocations"> | null) {
  const out: { ssid: string; security: "open" | "wpa2" | "wpa3"; hidden: boolean; password?: string }[] = [];
  for (const w of loc?.wifiNetworks ?? []) {
    if (w.security === "open") {
      out.push({ ssid: w.ssid, security: w.security, hidden: w.hidden });
      continue;
    }
    if (!w.password) continue;
    try {
      out.push({ ssid: w.ssid, security: w.security, hidden: w.hidden, password: await open(w.password as Sealed) });
    } catch {
      // a missing or wrong key must not stop the device from getting the rest of its policy; the network is skipped
    }
  }
  return out;
}

function supportContact() {
  const env = processEnv();
  const email = env.DMS_SUPPORT_EMAIL?.trim();
  const phone = env.DMS_SUPPORT_PHONE?.trim();
  return email || phone ? { support: { ...(email ? { email } : {}), ...(phone ? { phone } : {}) } } : {};
}

const effectiveVersion = (policyVersion: number, ad: Doc<"agentDevices">) => policyVersion + (ad.pinRev ?? 0);

export const commandsFor = internalQuery({
  args: { agentDeviceId: v.id("agentDevices") },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    return { commands: await deliverable(ctx, ad), ...liveField(ad, Date.now()) };
  },
});

export const policyFor = internalQuery({
  args: { agentDeviceId: v.id("agentDevices") },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    const key = ad.policyKey ?? DEFAULT_AGENT_POLICY_KEY;
    const p = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    // The version changes whenever the policy or this device's support PIN changes, so the agent refetches.
    const kioskApp = await stableAppFor(ctx, (p.body as { kiosk?: { package?: string } } | undefined)?.kiosk?.package);
    // supportPins: the device's own PIN, the Moonlit staff code (both role "staff": they open the Android OS) and the exit
    // codes of its current location (role "store": agent >= 1.7.0 only returns to the Moonlit drawer with them).
    // supportPin stays for agent < 1.2.
    const supportPins: { id: string; label: string; role: "staff" | "store"; alg: string; iterations: number; salt: string; hash: string }[] = [];
    if (ad.supportPin) supportPins.push({ id: "device", label: "Device PIN", role: "staff", ...ad.supportPin });
    const staff = await getStaffCode(ctx);
    if (staff) supportPins.push({ id: STAFF_CODE_ID, label: STAFF_CODE_LABEL, role: "staff", ...staff });
    const device = await ctx.db.get(ad.deviceId);
    const loc = device?.locationId ? await ctx.db.get(device.locationId) : null;
    for (const c of loc?.exitCodes ?? []) supportPins.push({ id: c.id, label: c.label, role: "store", ...c.pin });
    return {
      version: effectiveVersion(p.version, ad),
      policy: stripPin(p.body),
      ...(ad.supportPin ? { supportPin: ad.supportPin } : {}),
      supportPins,
      wifiNetworks: await wifiFor(loc),
      // Identity for the kiosk app's managed config (agent >= 1.4.1). The serial is already shown to the tablet in device-info.
      ...(device ? { device: { id: device._id as string, assetTag: device.assetTag, serial: device.serial } } : {}),
      // Full unlock (agent >= 1.5.0): only while the flag is on and the device is a demo unit; otherwise the key is omitted.
      ...(device?.fullUnlock === true && device.purpose === "demo" ? { fullUnlock: true } : {}),
      ...supportContact(),
      ...(kioskApp ? { kioskApp } : {}),
    };
  },
});

const DEVICE_INFO_AUDIT_MS = 10 * 60 * 1000;
const OPEN_CLAIM_STATUSES = ["draft", "filed", "approved"];
const last4 = (s: string | undefined) => (s ? s.slice(-4) : undefined);

/** GET /agent/v1/device-info: what store staff may see while the tablet is unlocked. Read-only except the deduped audit entry. No money, no sealed value, no notes, no files. */
export const deviceInfoFor = internalMutation({
  args: { agentDeviceId: v.id("agentDevices") },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    const d = await ctx.db.get(ad.deviceId);
    if (!d) fail("AGENT_REVOKED", "This device is not managed");
    const loc = d.locationId ? await ctx.db.get(d.locationId) : null;

    const ins = (await ctx.db.query("deviceInsurance").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect())
      .filter((r) => r.status === "active")
      .sort((x, y) => y.startDate - x.startDate)[0];
    let insurance: Record<string, unknown> | undefined;
    if (ins) {
      const claims = await ctx.db.query("insuranceClaims").withIndex("by_insurance", (q) => q.eq("insuranceId", ins._id)).collect();
      insurance = {
        insurer: ins.insurer,
        coverageType: ins.coverageType,
        startDate: ins.startDate,
        endDate: ins.endDate,
        status: ins.status,
        policyNumberLast4: ins.policyNumberLast4,
        brokerContact: ins.brokerContact,
        openClaims: claims.filter((c) => OPEN_CLAIM_STATUSES.includes(c.status)).length,
      };
    }
    const dataPlans = (await ctx.db.query("deviceConnections").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect())
      .filter((c) => c.kind === "data_plan" && c.status === "active")
      .map((c) => ({
        provider: c.provider,
        label: c.label,
        planName: c.planName,
        phoneNumber: c.phoneNumber,
        dataAllowance: c.dataAllowance,
        renewalDate: c.renewalDate,
        status: c.status,
        iccidLast4: c.iccidLast4,
      }));

    const now = Date.now();
    if (ad.deviceInfoViewedAt === undefined || now - ad.deviceInfoViewedAt >= DEVICE_INFO_AUDIT_MS) {
      await ctx.db.patch(ad._id, { deviceInfoViewedAt: now });
      await audit(ctx, { actor: agentActor(ad._id), action: "agent.deviceInfo.view", targetType: "device", targetId: d._id, deviceId: d._id, meta: { sections: ["device", "location", "assignment", "purchase", "warranty", "insurance", "dataPlans"] } });
    }

    return {
      device: {
        assetTag: d.assetTag,
        name: d.name,
        type: d.type,
        make: d.make,
        model: d.model,
        serial: d.serial,
        imeiLast4: last4(d.imei),
        status: d.status,
        purpose: d.purpose,
      },
      ...(loc ? { location: { name: loc.name, address: loc.address } } : {}),
      assignment: { assigneeName: d.assigneeName, assigneeTeam: d.assigneeTeam, ...(d.clientName ? { clientName: d.clientName } : {}) },
      purchase: { purchaseDate: d.purchaseDate, vendor: d.vendor },
      warranty: { warrantyEnd: d.warrantyEnd, warrantyProvider: d.warrantyProvider },
      ...(insurance ? { insurance } : {}),
      dataPlans,
      ...(d.passportLabel ? { passport: { label: d.passportLabel } } : {}),
    };
  },
});

export const appFor = internalQuery({
  args: { agentDeviceId: v.id("agentDevices"), appId: v.string(), versionCode: v.number() },
  handler: async (ctx, a) => {
    await liveAgent(ctx, a.agentDeviceId);
    const appId = ctx.db.normalizeId("agentApps", a.appId);
    const ver = appId
      ? (await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", appId).eq("versionCode", a.versionCode)).first())
      : null;
    if (!ver || ver.status !== "active") fail("NOT_FOUND", "That app version is not in the catalog");
    const url = await ctx.storage.getUrl(ver.storageId);
    if (!url) fail("NOT_FOUND", "That app version is not in the catalog");
    return { url, sha256: ver.sha256, versionCode: ver.versionCode, packageName: ver.packageName, signingCertSha256: ver.signingCertSha256 };
  },
});

// ---------- heartbeat ----------

async function matchSims(ctx: QueryCtx, deviceId: Id<"devices">, sims: NonNullable<Telemetry["sims"]>) {
  const own = (await ctx.db.query("deviceConnections").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect()).filter(
    (c) => c.status !== "cancelled" && c.iccidHash,
  );
  const out: NonNullable<Doc<"mdmSnapshots">["sims"]> = [];
  let flag = false;
  for (const s of sims) {
    const iccid = s.iccid ? digits(s.iccid) : "";
    const base = { slot: s.slot, carrier: s.carrier, phoneNumber: s.phoneNumber };
    if (iccid.length < 18 || iccid.length > 22) {
      out.push({ ...base, match: "unknown" });
      continue;
    }
    let match: "matched" | "other_device" | "unregistered" = "unregistered";
    try {
      const hash = await hmacHex(iccid);
      const rows = (await ctx.db.query("deviceConnections").withIndex("by_iccid_hash", (q) => q.eq("iccidHash", hash)).collect()).filter(
        (c) => c.status !== "cancelled",
      );
      if (rows.some((c) => c.deviceId === deviceId)) match = "matched";
      else if (rows.length > 0) match = "other_device";
    } catch {
      out.push({ ...base, match: "unknown" }); // missing HMAC key: never fail the heartbeat over it
      continue;
    }
    if (match === "other_device" || (match === "unregistered" && own.length > 0)) flag = true;
    out.push({ ...base, iccidLast4: iccid.slice(-4), match });
  }
  return { sims: out, flag };
}

export const heartbeat = internalMutation({
  args: { agentDeviceId: v.id("agentDevices"), telemetry: vTelemetry },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    const t = a.telemetry;
    const now = Date.now();
    const device = await ctx.db.get(ad.deviceId);
    if (!device) fail("AGENT_REVOKED", "This device is not managed");

    const policyKey = ad.policyKey ?? DEFAULT_AGENT_POLICY_KEY;
    const policy = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", policyKey)).first();
    const applied = t.policyVersionApplied ?? ad.policyVersionApplied;
    await ctx.db.patch(ad._id, {
      lastSeenAt: now,
      agentVersion: t.agentVersion ?? ad.agentVersion,
      policyVersionApplied: applied,
    });

    const prior = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", device._id)).first();
    const sims = t.sims ? await matchSims(ctx, device._id, t.sims) : undefined;
    const baseMismatch = (prior?.identityMismatch ?? []).filter((x) => x !== "simIccid");
    const identityMismatch = sims ? (sims.flag ? [...baseMismatch, "simIccid"] : baseMismatch) : (prior?.identityMismatch ?? []);
    const kioskPkg = t.kiosk?.package ?? (policy?.body as { kiosk?: { package?: string } } | undefined)?.kiosk?.package;
    const appVersions: Record<string, string> = {};
    for (const x of t.apps ?? []) if (x.versionName) appVersions[x.package] = x.versionName;
    const compliant = applied !== undefined && policy ? applied === effectiveVersion(policy.version, ad) : undefined;
    // Location is stored only when the device sent one; otherwise the last known one stays.
    const location = t.location ? { lat: t.location.lat, lng: t.location.lng, accuracyM: t.location.accuracyM, at: Math.min(t.location.at ?? now, now) } : prior?.location;

    const snap = {
      deviceId: device._id,
      provider: "agent",
      providerDeviceName: ad._id as string,
      state: "ACTIVE",
      lastStatusReportAt: now,
      lastPolicySyncAt: compliant ? now : prior?.lastPolicySyncAt,
      osVersion: t.os?.androidVersion ?? prior?.osVersion,
      securityPatch: t.os?.securityPatch ?? prior?.securityPatch,
      androidSdk: t.os?.sdk ?? prior?.androidSdk,
      buildId: t.os?.buildId ?? prior?.buildId,
      batteryPct: t.battery?.pct ?? prior?.batteryPct,
      batteryAt: t.battery?.pct !== undefined ? now : prior?.batteryAt,
      batteryCharging: t.battery?.charging,
      batteryPlugged: t.battery?.plugged,
      batteryHealth: t.battery?.health,
      batteryTempC: t.battery?.tempC,
      storageFreeBytes: t.storage?.freeBytes ?? prior?.storageFreeBytes,
      storageTotalBytes: t.storage?.totalBytes ?? prior?.storageTotalBytes,
      memoryAvailBytes: t.memory?.availBytes,
      memoryTotalBytes: t.memory?.totalBytes,
      uptimeMs: t.uptimeMs,
      bootAt: t.bootAt,
      screenOn: t.screenOn,
      appVersions: t.apps ? appVersions : prior?.appVersions,
      kioskAppInstalled: t.apps && kioskPkg ? t.apps.some((x) => x.package === kioskPkg) : prior?.kioskAppInstalled,
      kioskPackage: t.kiosk ? kioskPkg : prior?.kioskPackage,
      kioskInLockTask: t.kiosk ? t.kiosk.inLockTask : prior?.kioskInLockTask,
      kioskForeground: t.kiosk ? t.kiosk.foreground : prior?.kioskForeground,
      kioskLastForegroundAt: t.kiosk ? t.kiosk.lastForegroundAt : prior?.kioskLastForegroundAt,
      network: t.network ?? prior?.network,
      supportSession: t.supportSession,
      install: t.install ?? prior?.install,
      sims: sims?.sims ?? prior?.sims,
      location,
      errors: t.errors,
      policyCompliant: compliant,
      nonCompliance: compliant === false ? ["policy_version"] : [],
      policyVersionApplied: applied,
      agentVersion: t.agentVersion ?? ad.agentVersion,
      hardware: prior?.hardware,
      identityMismatch,
      syncedAt: now,
    };
    if (prior) await ctx.db.replace(prior._id, snap);
    else await ctx.db.insert("mdmSnapshots", snap);
    // A PIN-opened support session is audited once per startedAt (a remote one already has its support_session command).
    if (t.supportSession?.full === true && prior?.supportSession?.startedAt !== t.supportSession.startedAt) {
      // Full unlock (demo unit): its own audit entry, once per startedAt. It has no timer and no code label.
      await audit(ctx, {
        actor: agentActor(ad._id),
        action: "agent.support.full",
        targetType: "agentDevice",
        targetId: ad._id,
        deviceId: device._id,
        meta: { startedAt: t.supportSession.startedAt },
      });
    } else if (t.supportSession?.by === "pin" && prior?.supportSession?.startedAt !== t.supportSession.startedAt) {
      await audit(ctx, {
        actor: agentActor(ad._id),
        action: "agent.support.pin",
        targetType: "agentDevice",
        targetId: ad._id,
        deviceId: device._id,
        meta: {
          startedAt: t.supportSession.startedAt,
          until: t.supportSession.until,
          minutes: Math.max(0, Math.round((t.supportSession.until - t.supportSession.startedAt) / 60_000)),
          ...(t.supportSession.codeLabel ? { codeLabel: t.supportSession.codeLabel } : {}),
        },
      });
    }
    // A failed or blocked install is audited once per `at` (field names and codes only, never the status message).
    if (t.install && (t.install.state === "failed" || t.install.state === "needs_user_action") && prior?.install?.at !== t.install.at) {
      await audit(ctx, {
        actor: agentActor(ad._id),
        action: `agent.install.${t.install.state}`,
        targetType: "agentDevice",
        targetId: ad._id,
        deviceId: device._id,
        meta: {
          package: t.install.package,
          ...(t.install.versionCode !== undefined ? { versionCode: t.install.versionCode } : {}),
          ...(t.install.code ? { code: t.install.code } : {}),
        },
      });
    }
    const kioskApp = await stableAppFor(ctx, kioskPkg);
    return {
      policyVersion: policy ? effectiveVersion(policy.version, ad) : 0,
      ...(kioskApp ? { kioskAppVersionCode: kioskApp.versionCode } : {}),
      commands: await deliverable(ctx, ad),
      ...liveField(ad, now),
    };
  },
});

// ---------- ack ----------

const RANK = { pending: 0, approved: 0, received: 1, running: 2, done: 3, failed: 3 } as const;

export const ack = internalMutation({
  args: {
    agentDeviceId: v.id("agentDevices"),
    id: v.string(),
    status: v.union(v.literal("received"), v.literal("running"), v.literal("done"), v.literal("failed")),
    result: v.optional(v.any()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    const cid = ctx.db.normalizeId("mdmCommands", a.id);
    const c = cid ? await ctx.db.get(cid) : null;
    if (!c || c.deviceId !== ad.deviceId) fail("NOT_FOUND", "Command not found");
    const now = Date.now();
    await ctx.db.patch(ad._id, { lastSeenAt: now });
    // The response always carries the command's current server status, so the agent can abort on cancelled / expired.
    // A stored approved / pending command past its delivery deadline is expired, even before the cron persisted it.
    let cur: Doc<"mdmCommands">["status"] = c.status;
    if (effectiveStatus(c, now) === "expired" && c.status !== "expired") {
      await ctx.db.patch(c._id, { status: "expired" });
      cur = "expired";
    }
    // Idempotent: a finished command never runs or finishes twice; a stale ack changes nothing.
    if (cur === "awaiting_approval") fail("CONFLICT", "This command has not been approved");
    if (cur === "rejected" || cur === "done" || cur === "failed" || cur === "cancelled" || cur === "expired") return { id: c._id as string, status: cur };
    if (RANK[a.status] < RANK[cur as keyof typeof RANK] || a.status === cur) {
      return { id: c._id as string, status: cur };
    }
    if (a.result !== undefined && JSON.stringify(a.result).length > 4000) fail("VALIDATION", "result is too large");
    const error = a.error?.slice(0, 300);

    if (a.status === "received") await ctx.db.patch(c._id, { status: "received", receivedAt: now });
    else if (a.status === "running") await ctx.db.patch(c._id, { status: "running", startedAt: now });
    else await completeCommand(ctx, c, { ok: a.status === "done", error, result: a.result });
    await audit(ctx, {
      actor: agentActor(ad._id),
      action: "agent.command.ack",
      targetType: "mdmCommand",
      targetId: c._id,
      deviceId: c.deviceId,
      meta: { type: c.type, status: a.status },
    });
    const after = await ctx.db.get(c._id);
    return { id: c._id as string, status: after!.status };
  },
});

/** Cron: a wipe the agent acked as running is done once the agent has gone silent (the device reset itself). */
export const settleWipes = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "running")).take(100);
    let n = 0;
    for (const c of rows) {
      if (c.type !== "wipe" || !c.deviceId) continue;
      const ad = await activeAgentFor(ctx, c.deviceId);
      const lastSeen = ad?.lastSeenAt ?? 0;
      if (ad && now - lastSeen < WIPE_SILENT_MS) continue;
      await completeCommand(ctx, c, { ok: true });
      n += 1;
    }
    return n;
  },
});

/** Read-time helper: the kiosk is "running" when it is in lock task and in the foreground, as of a fresh report. */
export function kioskRunning(s: Doc<"mdmSnapshots">, now: number): boolean | undefined {
  if (s.provider !== "agent" || s.kioskInLockTask === undefined || s.kioskForeground === undefined) return undefined;
  return s.kioskInLockTask && s.kioskForeground && s.lastStatusReportAt !== undefined && now - s.lastStatusReportAt <= KIOSK_RUNNING_MS;
}
