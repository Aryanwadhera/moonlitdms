import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { b64url, sha256Hex } from "../lib/crypto";
import { fail } from "../lib/errors";
import { processEnv } from "../mdm/env";
import { vDevicePurpose } from "../shared";
import { AGENT_PACKAGE } from "../mdm/catalog";
import { validateSupportPin } from "./pin";
import { DEFAULT_AGENT_POLICY_KEY, DEMO_AGENT_POLICY_KEY, ensureAgentPolicySeeded } from "./util";

const ENROLL_TTL_MS = 60 * 60 * 1000;
const ADMIN_COMPONENT = `${AGENT_PACKAGE}/.admin.MoonlitAdminReceiver`;
const X = "android.app.extra.";

export const hexToB64url = (hex: string) => b64url(Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)));

/** The QR payload of docs/AGENT.md section 3. Built here, shown once, never stored. */
export function buildQrPayload(a: { downloadUrl: string; certSha256Hex: string; dmsUrl: string; enrollToken: string }): string {
  return JSON.stringify({
    [`${X}PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME`]: ADMIN_COMPONENT,
    [`${X}PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION`]: a.downloadUrl,
    [`${X}PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM`]: hexToB64url(a.certSha256Hex),
    [`${X}PROVISIONING_SKIP_ENCRYPTION`]: false,
    [`${X}PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED`]: true,
    [`${X}PROVISIONING_ADMIN_EXTRAS_BUNDLE`]: { dmsUrl: a.dmsUrl, enrollToken: a.enrollToken },
  });
}

export const create = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.optional(v.id("devices")),
      purpose: v.optional(vDevicePurpose),
      policyKey: v.optional(v.string()),
      // Initial support PIN of the device: { alg, iterations, salt, hash } computed by MyMoonlit. Absent = support exit disabled.
      supportPin: v.optional(v.any()),
      // Standard tier: the asset tag, typed by the admin, when the token is for a specific asset.
      phrase: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    // Standard tier, portal only: a token can bind (and so take over) a device, so an API key never mints one.
    if (actor.via !== "portal") fail("FORBIDDEN", "Creating an enrollment token is only available from the MyMoonlit portal");
    const supportPin = args.supportPin === undefined ? undefined : validateSupportPin(args.supportPin, "supportPin");
    const policyKey = args.policyKey ?? (args.purpose === "demo" ? DEMO_AGENT_POLICY_KEY : DEFAULT_AGENT_POLICY_KEY);
    await ensureAgentPolicySeeded(ctx);
    const policy = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", policyKey)).first();
    if (!policy) fail("NOT_FOUND", "Policy not found");
    if (args.deviceId) {
      const d = await ctx.db.get(args.deviceId);
      if (!d) fail("NOT_FOUND", "Device not found");
      if (d.status === "retired" || d.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be enrolled");
      if (args.phrase !== d.assetTag) fail("VALIDATION", "Type the device asset tag to confirm");
    }

    // The agent APK the QR installs: the highest stable release in the catalog.
    const app = await ctx.db.query("agentApps").withIndex("by_package", (q) => q.eq("packageName", AGENT_PACKAGE)).first();
    const versions = app ? await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", app._id)).collect() : [];
    const release = versions.filter((x) => x.status === "active" && x.channel === "stable").sort((a, b) => b.versionCode - a.versionCode)[0];
    if (!release) fail("VALIDATION", "No Moonlit Agent release is published. Upload the agent APK and release it as stable first");
    const downloadUrl = await ctx.storage.getUrl(release.storageId);
    if (!downloadUrl) fail("VALIDATION", "The agent release file is missing from storage");
    const dmsUrl = processEnv().CONVEX_SITE_URL;
    if (!dmsUrl) fail("INTERNAL", "Server is not configured");

    const enrollToken = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const now = Date.now();
    const expiresAt = now + ENROLL_TTL_MS;
    const enrollmentId = await ctx.db.insert("agentEnrollments", {
      tokenHash: await sha256Hex(enrollToken),
      deviceId: args.deviceId,
      purpose: args.purpose ?? "passport_kiosk",
      policyKey,
      supportPin,
      expiresAt,
      createdBySub: actor.sub,
      createdAt: now,
    });
    await audit(ctx, {
      actor,
      action: "agent.enroll.create",
      targetType: "agentEnrollment",
      targetId: enrollmentId,
      deviceId: args.deviceId,
      meta: { policyKey, supportPin: supportPin !== undefined, purpose: args.purpose ?? "passport_kiosk", expiresAt, agentVersionCode: release.versionCode }, // never the token or the QR
    });
    const qrPayload = buildQrPayload({ downloadUrl, certSha256Hex: release.signingCertSha256, dmsUrl: dmsUrl!, enrollToken });
    return {
      enrollmentId,
      qrPayload,
      adbSteps: [
        "Factory reset the tablet and skip account setup, so no accounts exist.",
        "adb install agent.apk",
        `adb shell dpm set-device-owner ${ADMIN_COMPONENT}`,
        "Open Moonlit Agent on the tablet and scan this same QR code. It reads dmsUrl and enrollToken from it.",
      ],
      expiresAt,
    };
  },
});

export const revoke = internalMutation({
  args: { actor: vActor, args: v.object({ enrollmentId: v.id("agentEnrollments") }) },
  handler: async (ctx, { actor, args }) => {
    const e = await ctx.db.get(args.enrollmentId);
    if (!e) fail("NOT_FOUND", "Enrollment not found");
    if (e.revokedAt !== undefined) return { ok: true };
    if (e.usedAt !== undefined) fail("CONFLICT", "This enrollment was already used");
    await ctx.db.patch(e._id, { revokedAt: Date.now() });
    await audit(ctx, { actor, action: "agent.enroll.revoke", targetType: "agentEnrollment", targetId: e._id, deviceId: e.deviceId, meta: { policyKey: e.policyKey } });
    return { ok: true };
  },
});
