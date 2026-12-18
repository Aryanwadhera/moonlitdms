import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { activeAgentFor } from "./agent/util";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { vActor, type Actor } from "./lib/actor";
import { audit } from "./lib/audit";
import { fail } from "./lib/errors";
import { assertWithinCap } from "./lib/scan";
import { checkArgs, nullableFields, omit, optionalFields, toChanges } from "./lib/validate";
import { ADMIN_ROLES, LIMITS, vDevicePurpose, vDeviceStatus, vDeviceType } from "./shared";

const SCAN_CAP = 2000;

// Optional device fields shared by create, update and CSV import.
const optionalDeviceFields = {
  make: v.string(),
  model: v.string(),
  imei: v.string(),
  imei2: v.string(),
  wifiMac: v.string(),
  ethernetMac: v.string(),
  osName: v.string(),
  locationId: v.id("deviceLocations"),
  assigneeSub: v.string(),
  assigneeName: v.string(),
  assigneeTeam: v.string(),
  clientId: v.string(),
  clientName: v.string(),
  purposeNote: v.string(),
  purchaseDate: v.number(),
  vendor: v.string(),
  priceCents: v.number(),
  currency: v.string(),
  orderRef: v.string(),
  warrantyEnd: v.number(),
  warrantyProvider: v.string(),
  warrantyNotes: v.string(),
  notes: v.string(),
};

const createFields = {
  name: v.string(),
  type: vDeviceType,
  serial: v.string(),
  purpose: vDevicePurpose,
  status: v.optional(vDeviceStatus),
  ...optionalFields(optionalDeviceFields),
};

const patchFields = {
  ...optionalFields({ name: v.string(), type: vDeviceType, serial: v.string(), purpose: vDevicePurpose, status: vDeviceStatus }),
  ...nullableFields(optionalDeviceFields),
};

const vCreate = v.object(createFields);

export const normSerial = (s: string) => s.replace(/\s+/g, "").toUpperCase();

// IMEIs are stored and compared as digits only.
function normImei(s: string): string {
  const d = s.replace(/\D/g, "");
  if (!d) fail("VALIDATION", "IMEI must contain digits");
  return d;
}

async function getDevice(ctx: QueryCtx, id: Id<"devices">): Promise<Doc<"devices">> {
  const d = await ctx.db.get(id);
  if (!d) fail("NOT_FOUND", "Device not found");
  return d;
}

type UniqueFields = { serialNorm?: string; imei?: string; passportStoreDeviceId?: string; mdmDeviceName?: string };

// Serial, IMEI, Passport id and MDM device name must be unique among non-retired devices.
async function assertUnique(
  ctx: QueryCtx,
  f: UniqueFields,
  excludeId?: Id<"devices">,
  seen?: { serials: Set<string>; imeis: Set<string> },
) {
  const taken = (rows: Doc<"devices">[]) => rows.find((r) => r._id !== excludeId && r.status !== "retired");
  if (f.serialNorm) {
    const hit = taken(await ctx.db.query("devices").withIndex("by_serial_norm", (q) => q.eq("serialNorm", f.serialNorm!)).collect());
    if (hit) fail("CONFLICT", `Serial number already belongs to ${hit.assetTag}`);
    if (seen?.serials.has(f.serialNorm)) fail("CONFLICT", "Serial number is duplicated in this import");
  }
  if (f.imei) {
    const hit = taken(await ctx.db.query("devices").withIndex("by_imei", (q) => q.eq("imei", f.imei!)).collect());
    if (hit) fail("CONFLICT", `IMEI already belongs to ${hit.assetTag}`);
    if (seen?.imeis.has(f.imei)) fail("CONFLICT", "IMEI is duplicated in this import");
  }
  if (f.passportStoreDeviceId) {
    const rows = await ctx.db.query("devices").withIndex("by_passport_store_device", (q) => q.eq("passportStoreDeviceId", f.passportStoreDeviceId!)).collect();
    const hit = taken(rows);
    if (hit) fail("CONFLICT", `Passport device is already linked to ${hit.assetTag}`);
  }
  if (f.mdmDeviceName) {
    const hit = taken(await ctx.db.query("devices").withIndex("by_mdm_device", (q) => q.eq("mdmDeviceName", f.mdmDeviceName!)).collect());
    if (hit) fail("CONFLICT", `MDM device is already bound to ${hit.assetTag}`);
  }
}

const CLIENT_ID_RE = /^[a-z0-9]+$/i;

/** clientId: a MyMoonlit client id (<= 64 alphanumerics). clientName: its display snapshot (<= 120) and needs a clientId. */
function checkClient(clientId: string | null | undefined, clientName: string | null | undefined) {
  if (typeof clientId === "string" && (clientId.length > 64 || !CLIENT_ID_RE.test(clientId))) fail("VALIDATION", "clientId must be 1 to 64 letters or digits");
  if (typeof clientName === "string" && clientName.length > 120) fail("VALIDATION", "clientName is too long (max 120 characters)");
  if (typeof clientName === "string" && !clientId) fail("VALIDATION", "clientName needs a clientId");
}

async function assertLocation(ctx: QueryCtx, id: Id<"deviceLocations">) {
  const loc = await ctx.db.get(id);
  if (!loc || loc.archivedAt) fail("NOT_FOUND", "Location not found");
}

export async function nextAssetTag(ctx: MutationCtx): Promise<string> {
  const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", "assetTag")).first();
  let n = 1;
  if (row) {
    n = row.value + 1;
    await ctx.db.patch(row._id, { value: n });
  } else {
    await ctx.db.insert("counters", { name: "assetTag", value: 1 });
  }
  return `ML-${String(n).padStart(4, "0")}`;
}

type CreateArgs = typeof vCreate.type;

// Validates a new device without writing. Returns the cleaned fields.
async function validateNew(ctx: QueryCtx, a: CreateArgs, seen?: { serials: Set<string>; imeis: Set<string> }) {
  checkArgs(a);
  const name = a.name.trim();
  const serial = a.serial.trim();
  if (!name) fail("VALIDATION", "Name is required");
  if (!serial) fail("VALIDATION", "Serial number is required");
  if (a.locationId) await assertLocation(ctx, a.locationId);
  checkClient(a.clientId, a.clientName);
  const serialNorm = normSerial(serial);
  const imei = a.imei === undefined ? undefined : normImei(a.imei);
  const imei2 = a.imei2 === undefined ? undefined : normImei(a.imei2);
  await assertUnique(ctx, { serialNorm, imei }, undefined, seen);
  return { name, serial, serialNorm, imei, imei2 };
}

async function insertDevice(ctx: MutationCtx, actor: Actor, a: CreateArgs, clean: { name: string; serial: string; serialNorm: string; imei?: string; imei2?: string }, via?: string) {
  const now = Date.now();
  const assetTag = await nextAssetTag(ctx);
  const status = a.status ?? "in_stock";
  const deviceId = await ctx.db.insert("devices", {
    ...a,
    ...clean,
    assetTag,
    status,
    createdAt: now,
    createdBySub: actor.sub,
    updatedAt: now,
    retiredAt: status === "retired" ? now : undefined,
  });
  await audit(ctx, {
    actor,
    action: "device.create",
    targetType: "device",
    targetId: deviceId,
    deviceId,
    meta: { assetTag, fields: Object.keys(a), ...(via ? { via } : {}) },
  });
  return { deviceId, assetTag };
}

// ---------- list ----------

async function summarize(ctx: QueryCtx, d: Doc<"devices">, locations: Map<string, { _id: Id<"deviceLocations">; name: string } | null>) {
  let location = null;
  if (d.locationId) {
    if (!locations.has(d.locationId)) {
      const l = await ctx.db.get(d.locationId);
      locations.set(d.locationId, l ? { _id: l._id, name: l.name } : null);
    }
    location = locations.get(d.locationId) ?? null;
  }
  const insurance = (await ctx.db.query("deviceInsurance").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect()).find(
    (i) => i.status === "active",
  );
  const plan = (await ctx.db.query("deviceConnections").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect()).find(
    (c) => c.kind === "data_plan" && c.status === "active",
  );
  const snap = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", d._id)).first();
  return {
    _id: d._id,
    assetTag: d.assetTag,
    name: d.name,
    type: d.type,
    make: d.make,
    model: d.model,
    serial: d.serial,
    status: d.status,
    purpose: d.purpose,
    location: location ?? undefined,
    assigneeName: d.assigneeName,
    assigneeTeam: d.assigneeTeam,
    clientId: d.clientId,
    clientName: d.clientName,
    warrantyEnd: d.warrantyEnd,
    insurance: insurance ? { insurer: insurance.insurer, status: insurance.status, endDate: insurance.endDate } : undefined,
    dataPlan: plan ? { provider: plan.provider, phoneNumber: plan.phoneNumber, status: plan.status } : undefined,
    mdm: snap ? { lastSeenAt: snap.lastStatusReportAt, policyCompliant: snap.policyCompliant, batteryPct: snap.batteryPct } : undefined,
  };
}

export const list = internalQuery({
  args: {
    actor: vActor,
    args: v.object({
      status: v.optional(vDeviceStatus),
      type: v.optional(vDeviceType),
      purpose: v.optional(vDevicePurpose),
      locationId: v.optional(v.id("deviceLocations")),
      assigneeSub: v.optional(v.string()),
      clientId: v.optional(v.string()),
      search: v.optional(v.string()),
      includeRetired: v.optional(v.boolean()),
      cursor: v.optional(v.string()),
      limit: v.optional(v.number()),
    }),
  },
  handler: async (ctx, { args: a }) => {
    checkArgs(a);
    const limit = Math.min(Math.max(Math.floor(a.limit ?? 50), 1), LIMITS.pageSize);

    // Pick an index for the most selective filter, scan at most SCAN_CAP rows, filter the rest in memory.
    // Fails loudly past the cap instead of silently dropping rows. Order is index order, then creation time.
    let rows: Doc<"devices">[];
    if (a.status) rows = await ctx.db.query("devices").withIndex("by_status", (q) => q.eq("status", a.status!)).order("asc").take(SCAN_CAP + 1);
    else if (a.locationId) rows = await ctx.db.query("devices").withIndex("by_location", (q) => q.eq("locationId", a.locationId!)).order("asc").take(SCAN_CAP + 1);
    else if (a.clientId) rows = await ctx.db.query("devices").withIndex("by_client", (q) => q.eq("clientId", a.clientId!)).order("asc").take(SCAN_CAP + 1);
    else if (a.assigneeSub) rows = await ctx.db.query("devices").withIndex("by_assignee", (q) => q.eq("assigneeSub", a.assigneeSub!)).order("asc").take(SCAN_CAP + 1);
    else rows = await ctx.db.query("devices").order("asc").take(SCAN_CAP + 1);
    assertWithinCap(rows, SCAN_CAP);

    if (!a.includeRetired && a.status !== "retired") rows = rows.filter((d) => d.status !== "retired");
    if (a.type) rows = rows.filter((d) => d.type === a.type);
    if (a.purpose) rows = rows.filter((d) => d.purpose === a.purpose);
    if (a.locationId) rows = rows.filter((d) => d.locationId === a.locationId);
    if (a.assigneeSub) rows = rows.filter((d) => d.assigneeSub === a.assigneeSub);
    if (a.clientId) rows = rows.filter((d) => d.clientId === a.clientId);

    const q = a.search?.trim().toLowerCase();
    if (q) {
      const digits = q.replace(/\D/g, "");
      const phoneMatches = new Set<string>();
      if (digits.length >= 3) {
        for (const c of assertWithinCap(await ctx.db.query("deviceConnections").order("asc").take(SCAN_CAP + 1), SCAN_CAP)) {
          if (c.phoneNumber && c.phoneNumber.replace(/\D/g, "").includes(digits)) phoneMatches.add(c.deviceId);
        }
      }
      rows = rows.filter(
        (d) =>
          [d.assetTag, d.serial, d.name, d.imei, d.imei2].some((f) => f?.toLowerCase().includes(q)) || phoneMatches.has(d._id),
      );
    }

    rows.sort((x, y) => (x.assetTag < y.assetTag ? -1 : x.assetTag > y.assetTag ? 1 : 0));
    if (a.cursor) rows = rows.filter((d) => d.assetTag > a.cursor!);
    const page = rows.slice(0, limit);
    const locations = new Map<string, { _id: Id<"deviceLocations">; name: string } | null>();
    const items = [];
    for (const d of page) items.push(await summarize(ctx, d, locations));
    return { items, cursor: rows.length > limit ? page[page.length - 1].assetTag : undefined };
  },
});

// ---------- get ----------

export const get = internalQuery({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices") }) },
  handler: async (ctx, { args }) => {
    const d = await getDevice(ctx, args.deviceId);
    const location = d.locationId ? await ctx.db.get(d.locationId) : null;
    const insurance = await ctx.db.query("deviceInsurance").withIndex("by_device", (q) => q.eq("deviceId", d._id)).order("desc").collect();
    const claims = await ctx.db.query("insuranceClaims").withIndex("by_device", (q) => q.eq("deviceId", d._id)).order("desc").collect();
    const connections = await ctx.db.query("deviceConnections").withIndex("by_device", (q) => q.eq("deviceId", d._id)).order("desc").collect();
    const files = await ctx.db.query("deviceFiles").withIndex("by_device", (q) => q.eq("deviceId", d._id)).order("desc").collect();
    const snap = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", d._id)).first();
    // Whether the live agent has a device-specific support PIN (never the hash itself).
    const agents = await ctx.db.query("agentDevices").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect();
    const openHelpRequests = (await ctx.db.query("deviceHelpRequests").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect()).filter((r) => r.status === "open").length;
    const supportPinSet = agents.some((a) => a.revokedAt === undefined && a.supportPin !== undefined);
    const passport = d.passportStoreDeviceId
      ? {
          storeDeviceId: d.passportStoreDeviceId,
          businessId: d.passportBusinessId,
          locationId: d.passportLocationId,
          label: d.passportLabel,
        }
      : undefined;
    return {
      ...omit(d, ["serialNorm"]),
      fullUnlock: d.fullUnlock === true,
      location: location ? { _id: location._id, name: location.name } : undefined,
      insurance: insurance.map((i) => omit(i, ["policyNumber"])),
      claims,
      connections: connections.map((c) => omit(c, ["iccid", "iccidHash"])),
      files: files
        .filter((f) => !f.deletedAt)
        .map((f) => ({
          _id: f._id,
          ownerType: f.ownerType,
          ownerId: f.ownerId,
          kind: f.kind,
          fileName: f.fileName,
          mime: f.mime,
          size: f.size,
          uploadedBySub: f.uploadedBySub,
          uploadedAt: f.uploadedAt,
        })),
      mdm: snap ?? undefined,
      supportPinSet,
      openHelpRequests,
      exitCodeCount: location?.exitCodes?.length ?? 0,
      passport,
    };
  },
});

// ---------- create / update / status ----------

export const create = internalMutation({
  args: { actor: vActor, args: vCreate },
  handler: async (ctx, { actor, args }) => {
    const clean = await validateNew(ctx, args);
    return insertDevice(ctx, actor, args, clean);
  },
});

export const update = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices"), patch: v.object(patchFields) }) },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args.patch);
    const d = await getDevice(ctx, args.deviceId);
    const { changes, fields } = toChanges(args.patch);

    const extra: Record<string, unknown> = {};
    if (typeof changes.name === "string") {
      changes.name = changes.name.trim();
      if (!changes.name) fail("VALIDATION", "Name cannot be empty");
    }
    if (typeof changes.serial === "string") {
      const serial = changes.serial.trim();
      if (!serial) fail("VALIDATION", "Serial number cannot be empty");
      changes.serial = serial;
      extra.serialNorm = normSerial(serial);
    }
    for (const k of ["imei", "imei2"] as const) {
      if (typeof changes[k] === "string") changes[k] = normImei(changes[k] as string);
    }
    if ("clientId" in changes || "clientName" in changes) {
      // The result must stay consistent: a clientName never exists without a clientId.
      const nextId = "clientId" in changes ? (changes.clientId as string | undefined) : d.clientId;
      const nextName = "clientName" in changes ? (changes.clientName as string | undefined) : d.clientName;
      checkClient(nextId, nextName);
    }
    if (typeof changes.locationId === "string") await assertLocation(ctx, changes.locationId as Id<"deviceLocations">);

    const newStatus = (changes.status as Doc<"devices">["status"] | undefined) ?? d.status;
    if (newStatus !== d.status) extra.retiredAt = newStatus === "retired" ? Date.now() : undefined;

    const serialNorm = (extra.serialNorm as string | undefined) ?? d.serialNorm;
    const imei = "imei" in changes ? (changes.imei as string | undefined) : d.imei;
    const reactivated = d.status === "retired" && newStatus !== "retired";
    if (newStatus !== "retired" && (reactivated || serialNorm !== d.serialNorm || imei !== d.imei)) {
      await assertUnique(
        ctx,
        { serialNorm, imei, passportStoreDeviceId: reactivated ? d.passportStoreDeviceId : undefined, mdmDeviceName: reactivated ? d.mdmDeviceName : undefined },
        d._id,
      );
    }

    // Full unlock only exists for demo units: a purpose that is no longer "demo" clears it in the same write.
    const clearsFullUnlock = d.fullUnlock === true && typeof changes.purpose === "string" && changes.purpose !== "demo";
    if (clearsFullUnlock) extra.fullUnlock = undefined;

    await ctx.db.patch(d._id, { ...changes, ...extra, updatedAt: Date.now() });
    const locationMoved = "locationId" in changes && changes.locationId !== d.locationId;
    if (locationMoved || clearsFullUnlock) {
      const ad = await activeAgentFor(ctx, d._id);
      if (ad) await ctx.db.patch(ad._id, { pinRev: (ad.pinRev ?? 0) + 1 }); // exit codes differ per location and fullUnlock leaves /policy, so the tablet refetches
    }
    await audit(ctx, { actor, action: "device.update", targetType: "device", targetId: d._id, deviceId: d._id, meta: { fields } });
    if (clearsFullUnlock) {
      await audit(ctx, { actor, action: "device.fullUnlock.set", targetType: "device", targetId: d._id, deviceId: d._id, meta: { enabled: false, reason: "purpose changed" } });
    }
    return { ok: true };
  },
});

/**
 * Full unlock (agent >= 1.5.0, docs/AGENT.md section 7): lets the demo tablet's device PIN open a normal Android session.
 * Protective: portal only, admin, and only for purpose "demo" when enabling. Moves the device's policy version so the tablet refetches.
 */
export const setFullUnlock = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices"), enabled: v.boolean(), reason: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    if (actor.via !== "portal") fail("FORBIDDEN", "Full unlock can only be changed from the MyMoonlit portal");
    if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
    const reason = args.reason.trim();
    if (!reason || reason.length > LIMITS.shortText) fail("VALIDATION", `A reason (up to ${LIMITS.shortText} characters) is required`);
    const d = await getDevice(ctx, args.deviceId);
    if (args.enabled && d.purpose !== "demo") fail("VALIDATION", "Full unlock is only available for demo devices");
    await ctx.db.patch(d._id, { fullUnlock: args.enabled ? true : undefined, updatedAt: Date.now() });
    const ad = await activeAgentFor(ctx, d._id);
    if (ad) await ctx.db.patch(ad._id, { pinRev: (ad.pinRev ?? 0) + 1 }); // same mechanism as PIN and exit-code changes
    await audit(ctx, { actor, action: "device.fullUnlock.set", targetType: "device", targetId: d._id, deviceId: d._id, meta: { enabled: args.enabled, reason } });
    return { ok: true, fullUnlock: args.enabled };
  },
});

export const setStatus = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices"), status: vDeviceStatus, note: v.optional(v.string()) }) },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const note = args.note?.trim().slice(0, LIMITS.longText);
    const d = await getDevice(ctx, args.deviceId);
    if (d.status === "retired" && args.status !== "retired") {
      await assertUnique(
        ctx,
        { serialNorm: d.serialNorm, imei: d.imei, passportStoreDeviceId: d.passportStoreDeviceId, mdmDeviceName: d.mdmDeviceName },
        d._id,
      );
    }
    const now = Date.now();
    await ctx.db.patch(d._id, {
      status: args.status,
      retiredAt: args.status === "retired" ? now : undefined,
      updatedAt: now,
    });
    await audit(ctx, {
      actor,
      action: "device.setStatus",
      targetType: "device",
      targetId: d._id,
      deviceId: d._id,
      meta: { from: d.status, to: args.status, ...(note ? { note } : {}) },
    });
    return { ok: true };
  },
});

// ---------- Passport link ----------

export const linkPassport = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.id("devices"),
      passportStoreDeviceId: v.string(),
      passportBusinessId: v.optional(v.string()),
      passportLocationId: v.optional(v.string()),
      passportLabel: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const d = await getDevice(ctx, args.deviceId);
    const { deviceId, ...link } = args;
    if (!link.passportStoreDeviceId.trim()) fail("VALIDATION", "Passport device id is required");
    const others = await ctx.db
      .query("devices")
      .withIndex("by_passport_store_device", (q) => q.eq("passportStoreDeviceId", link.passportStoreDeviceId))
      .collect();
    const hit = others.find((o) => o._id !== d._id && o.status !== "retired");
    if (hit) fail("CONFLICT", `Passport device is already linked to ${hit.assetTag}`);
    await ctx.db.patch(d._id, {
      passportStoreDeviceId: link.passportStoreDeviceId,
      passportBusinessId: link.passportBusinessId,
      passportLocationId: link.passportLocationId,
      passportLabel: link.passportLabel,
      updatedAt: Date.now(),
    });
    await audit(ctx, { actor, action: "device.linkPassport", targetType: "device", targetId: d._id, deviceId, meta: { fields: Object.keys(link) } });
    return { ok: true };
  },
});

export const unlinkPassport = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices") }) },
  handler: async (ctx, { actor, args }) => {
    const d = await getDevice(ctx, args.deviceId);
    await ctx.db.patch(d._id, {
      passportStoreDeviceId: undefined,
      passportBusinessId: undefined,
      passportLocationId: undefined,
      passportLabel: undefined,
      updatedAt: Date.now(),
    });
    await audit(ctx, { actor, action: "device.unlinkPassport", targetType: "device", targetId: d._id, deviceId: d._id });
    return { ok: true };
  },
});

// ---------- CSV import ----------

export const importCsv = internalMutation({
  args: { actor: vActor, args: v.object({ rows: v.array(vCreate), dryRun: v.boolean() }) },
  handler: async (ctx, { actor, args }) => {
    if (args.rows.length > 500) fail("VALIDATION", "At most 500 rows per import");
    const seen = { serials: new Set<string>(), imeis: new Set<string>() };
    const errors: { row: number; code: string; message: string }[] = [];
    let created = 0;
    for (let i = 0; i < args.rows.length; i++) {
      const row = args.rows[i];
      try {
        const clean = await validateNew(ctx, row, seen);
        seen.serials.add(clean.serialNorm);
        if (clean.imei) seen.imeis.add(clean.imei);
        if (!args.dryRun) await insertDevice(ctx, actor, row, clean, "csv");
        created++; // with dryRun this counts rows that would be created
      } catch (e) {
        if (!(e instanceof ConvexError)) throw e;
        const d = e.data as { code: string; message: string };
        errors.push({ row: i + 1, code: d.code, message: d.message });
      }
    }
    if (!args.dryRun) {
      await audit(ctx, { actor, action: "device.import", targetType: "import", targetId: "csv", meta: { created, errors: errors.length } });
    }
    return { created, errors };
  },
});
