import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = import.meta.glob("../convex/**/*.ts");

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("agent catalog bootstrap", () => {
  it("loads the first agent once, then refuses", async () => {
    const t = convexTest(schema, modules);
    const apk = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3, 4, 5]);
    const sha = await sha256Hex(apk);
    const cert = "ab".repeat(32);
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([apk])));
    const r = await t.action(internal.agent.bootstrap.release, { storageId, versionCode: 1, versionName: "1.0.0", sha256: sha, signingCertSha256: cert, operator: "founder" });
    const ver = await t.run((ctx) => ctx.db.get(r.versionId));
    expect(ver).toMatchObject({ status: "active", channel: "stable", isAgent: true, signingCertSha256: cert });
    const log = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(log.some((l) => l.action === "agent.catalog.bootstrap" && l.actorSub === "operator:founder")).toBe(true);
    await expect(t.mutation(internal.agent.bootstrap.uploadUrl, {})).rejects.toThrow(/already has an agent/);
    const s2 = await t.run((ctx) => ctx.storage.store(new Blob([apk])));
    await expect(t.action(internal.agent.bootstrap.release, { storageId: s2, versionCode: 2, versionName: "1.0.1", sha256: sha, signingCertSha256: cert, operator: "x" })).rejects.toThrow(/already has an agent/);
  });

  it("rejects a hash mismatch and non-APK files", async () => {
    const t = convexTest(schema, modules);
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array([0x50, 0x4b, 3, 4, 9])])));
    await expect(t.action(internal.agent.bootstrap.release, { storageId, versionCode: 1, versionName: "1", sha256: "00".repeat(32), signingCertSha256: "ab".repeat(32), operator: "f" })).rejects.toThrow(/does not match/);
    const s2 = await t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array([1, 2, 3, 4])])));
    await expect(t.action(internal.agent.bootstrap.release, { storageId: s2, versionCode: 1, versionName: "1", sha256: "00".repeat(32), signingCertSha256: "ab".repeat(32), operator: "f" })).rejects.toThrow(/not an APK/);
  });
});
