import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { call, rpc } from "./helpers";
import { admin, dump, mkAgentDevice, other, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const MIN = 60_000;
const owner = { ...other, sub: "sub_owner", name: "Owner", role: "staff_owner" as const }; // the founder
const sole = { ...owner, soleAdmin: true };
const request = (deviceId: any, type: any, o: { params?: any; phrase?: string; actor?: any } = {}) =>
  t.mutation(internal.mdm.commands.request, { actor: o.actor ?? admin, args: { deviceId, type, reason: "testing", params: o.params, phrase: o.phrase } });
const approve = (commandId: any, phrase: string, actor: any = other, selfApproveReason?: string) =>
  t.mutation(internal.mdm.commands.approve, { actor, args: { commandId, phrase, selfApproveReason } });
const cmd = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
const actions = async () => (await dump(t)).auditLog.map((a: any) => a.action);

async function destructive(actor: any = admin) {
  const d = await mkAgentDevice(t);
  const r: any = await request(d.deviceId, "uninstall_app", { params: { packageName: "com.example.app" }, phrase: `UNINSTALL_APP ${d.assetTag}`, actor });
  return { ...d, commandId: r.commandId };
}

describe("approval matrix", () => {
  it("the same user is refused", async () => {
    const d = await destructive();
    await expect(approve(d.commandId, d.assetTag, admin)).rejects.toThrow(/different admin/);
    expect((await cmd(d.commandId)).status).toBe("awaiting_approval");
  });

  it("a different admin or owner works, and the command becomes approved for delivery", async () => {
    const d = await destructive();
    const peerAdmin = { ...admin, sub: "sub_admin3", name: "Admin Three" };
    const r: any = await approve(d.commandId, d.assetTag, peerAdmin);
    expect(r.status).toBe("approved");
    const c = await cmd(d.commandId);
    expect(c).toMatchObject({ status: "approved", approvedBySub: "sub_admin3", selfApproved: false, tier: "destructive" });
    expect(c.approvedAt).toBeTypeOf("number");
    expect(await actions()).toContain("mdm.command.approve");
  });

  it("the staff role is refused, in the validator and at the RPC door", async () => {
    const d = await destructive();
    await expect(approve(d.commandId, d.assetTag, { sub: "sub_staff", role: "staff", via: "portal" })).rejects.toThrow();
    const r = await rpc(t as any, "mdm.command.approve", { commandId: d.commandId, phrase: d.assetTag }, { role: "staff", via: "portal", sub: "sub_staff" });
    expect(r.status).toBe(403);
    expect((await cmd(d.commandId)).status).toBe("awaiting_approval");
  });

  it("refuses after the 60 minute deadline, shows expired, and the cron persists it", async () => {
    const d = await destructive();
    vi.setSystemTime(Date.now() + 60 * MIN + 1000);
    await expect(approve(d.commandId, d.assetTag)).rejects.toThrow(/expired/);
    const list = await t.query(internal.mdm.commands.list, { actor: admin, args: { deviceId: d.deviceId } });
    expect(list.items[0].status).toBe("expired");
    expect((await t.query(internal.mdm.commands.approvalsPending, { actor: admin, args: {} })).items).toHaveLength(0);
    expect(await t.mutation(internal.mdm.commands.expireStale, {})).toBe(1);
    expect((await cmd(d.commandId)).status).toBe("expired");
  });

  it("approves just before the deadline", async () => {
    const d = await destructive();
    vi.setSystemTime((await cmd(d.commandId)).approvalDeadline - 1000);
    await approve(d.commandId, d.assetTag);
  });

  it("refuses a wrong phrase (including the requester phrase) without consuming the request", async () => {
    const d = await destructive();
    await expect(approve(d.commandId, d.assetTag.toLowerCase())).rejects.toThrow(/asset tag/);
    await expect(approve(d.commandId, `RESET_UNLOCK_PIN ${d.assetTag}`)).rejects.toThrow(/asset tag/);
    expect((await cmd(d.commandId)).status).toBe("awaiting_approval");
    await approve(d.commandId, d.assetTag);
  });

  it("a missing via refuses protective and destructive requests, approve, and reject", async () => {
    const d = await mkAgentDevice(t);
    const noVia = { ...admin, via: undefined };
    await expect(request(d.deviceId, "lock", { phrase: d.assetTag, actor: noVia })).rejects.toThrow(/portal/);
    await expect(request(d.deviceId, "wipe", { params: { afterStatus: "retired" }, phrase: `WIPE ${d.assetTag}`, actor: noVia })).rejects.toThrow(/portal/);
    const x = await destructive();
    await expect(approve(x.commandId, x.assetTag, { ...other, via: undefined })).rejects.toThrow(/portal/);
    await expect(t.mutation(internal.mdm.commands.reject, { actor: { ...other, via: undefined }, args: { commandId: x.commandId, reason: "no" } })).rejects.toThrow(/portal/);
    // an API key is not the portal either
    await expect(approve(x.commandId, x.assetTag, { ...other, via: "apikey" })).rejects.toThrow(/portal/);
    // safe is fine without via
    await request(d.deviceId, "ring", { actor: noVia });
  });

  it("the portal door: via and soleAdmin travel in the signed token", async () => {
    const d = await mkAgentDevice(t);
    const lockArgs = { deviceId: d.deviceId, type: "lock", reason: "lost", phrase: d.assetTag };
    expect((await rpc(t as any, "mdm.command.request", lockArgs)).status).toBe(403); // token without via
    const ok = await call(t as any, "mdm.command.request", lockArgs, { via: "portal" });
    expect(ok.status).toBe("pending");
    const w = await call(t as any, "mdm.command.request", { deviceId: d.deviceId, type: "wipe", reason: "x", phrase: `WIPE ${d.assetTag}`, params: { afterStatus: "retired", storeClosedOrLost: true } }, { via: "portal", role: "staff_owner", sub: "sub_o" });
    expect(w.status).toBe("awaiting_approval");
    // different admin through the door
    const approved = await call(t as any, "mdm.command.approve", { commandId: w.commandId, phrase: d.assetTag }, { via: "portal", sub: "sub_p", role: "staff_admin" });
    expect(approved.status).toBe("approved");
  });
});

describe("break-glass self-approval", () => {
  async function ownerRequest() {
    const d = await mkAgentDevice(t);
    const r: any = await request(d.deviceId, "release", { phrase: `RELEASE ${d.assetTag}`, actor: owner });
    return { ...d, commandId: r.commandId };
  }

  it("works only when all four conditions hold, and audits approval.self", async () => {
    const d = await ownerRequest();
    const r: any = await approve(d.commandId, d.assetTag, sole, "I am the only admin");
    expect(r.status).toBe("approved");
    expect(await cmd(d.commandId)).toMatchObject({ selfApproved: true, selfApproveReason: "I am the only admin", approvedBySub: "sub_owner" });
    const audits = (await dump(t)).auditLog.filter((a: any) => a.action === "approval.self");
    expect(audits).toHaveLength(1);
    expect((audits[0] as any).meta.reason).toBe("I am the only admin");
  });

  it("1: refused when the requester is not an owner", async () => {
    const d = await mkAgentDevice(t);
    const solo = { ...admin, soleAdmin: true };
    const r: any = await request(d.deviceId, "release", { phrase: `RELEASE ${d.assetTag}`, actor: admin });
    vi.setSystemTime(Date.now() + 20 * MIN);
    await expect(approve(r.commandId, d.assetTag, solo, "reason")).rejects.toThrow(/different admin/);
  });

  it("2: refused without soleAdmin: true", async () => {
    const d = await ownerRequest();
    vi.setSystemTime(Date.now() + 20 * MIN);
    await expect(approve(d.commandId, d.assetTag, owner, "reason")).rejects.toThrow(/different admin/);
    await expect(approve(d.commandId, d.assetTag, { ...owner, soleAdmin: false }, "reason")).rejects.toThrow(/different admin/);
  });

  it("3: the sole owner can self-approve immediately (no hold)", async () => {
    const d = await ownerRequest();
    const r: any = await approve(d.commandId, d.assetTag, sole, "Only admin, approving now");
    expect(r.status).toBe("approved");
    expect(await cmd(d.commandId)).toMatchObject({ selfApproved: true });
  });

  it("4: refused without a reason", async () => {
    const d = await ownerRequest();
    vi.setSystemTime(Date.now() + 20 * MIN);
    await expect(approve(d.commandId, d.assetTag, sole)).rejects.toThrow(/reason/);
    await expect(approve(d.commandId, d.assetTag, sole, "   ")).rejects.toThrow(/reason/);
    expect((await cmd(d.commandId)).status).toBe("awaiting_approval");
  });

  it("a different admin never needs the break-glass conditions", async () => {
    const d = await ownerRequest();
    await approve(d.commandId, d.assetTag, admin);
  });
});

describe("tiers", () => {
  it("safe and standard queue at once; protective needs the phrase", async () => {
    const d = await mkAgentDevice(t);
    const ring: any = await request(d.deviceId, "ring", { params: { seconds: 5 } });
    expect(ring.status).toBe("pending");
    expect(await cmd(ring.commandId)).toMatchObject({ status: "pending", tier: "safe", params: { seconds: 5 }, via: "portal" });

    await expect(request(d.deviceId, "reboot")).rejects.toThrow(/asset tag/);
    const reboot: any = await request(d.deviceId, "reboot", { phrase: d.assetTag });
    expect(reboot.status).toBe("pending");

    await expect(request(d.deviceId, "lock")).rejects.toThrow(/asset tag/);
    await expect(request(d.deviceId, "lock", { phrase: "ML-9999" })).rejects.toThrow(/asset tag/);
    const lock: any = await request(d.deviceId, "lock", { phrase: d.assetTag });
    expect(lock.status).toBe("pending");
    expect((await cmd(lock.commandId)).tier).toBe("protective");
  });

  it("destructive: needs the typed command phrase and waits for approval", async () => {
    const d = await mkAgentDevice(t);
    await expect(request(d.deviceId, "uninstall_app", { params: { packageName: "a.b" }, phrase: d.assetTag })).rejects.toThrow(/UNINSTALL_APP/);
    const r: any = await request(d.deviceId, "uninstall_app", { params: { packageName: "a.b" }, phrase: `UNINSTALL_APP ${d.assetTag}` });
    expect(r.status).toBe("awaiting_approval");
    await expect(request(d.deviceId, "uninstall_app", { params: { packageName: "a.b" }, phrase: `UNINSTALL_APP ${d.assetTag}` })).rejects.toThrow(/already open/);
    await expect(request(d.deviceId, "uninstall_app", { params: { packageName: "company.moonlit.agent" }, phrase: `UNINSTALL_APP ${d.assetTag}` })).rejects.toThrow(/itself/);
  });

  it("validates params per command (ring seconds, message length)", async () => {
    const d = await mkAgentDevice(t);
    await expect(request(d.deviceId, "ring", { params: { seconds: 61 } })).rejects.toThrow(/seconds/);
    await expect(request(d.deviceId, "show_message", { params: { text: "x".repeat(301) } })).rejects.toThrow(/text/);
    await expect(request(d.deviceId, "show_message", { params: {} })).rejects.toThrow(/required/);
    await expect(request(d.deviceId, "policy_change", { phrase: d.assetTag })).rejects.toThrow(/agent.policy/);
    await expect(request(d.deviceId, "install_app", { params: { appId: "nope" }, phrase: d.assetTag })).rejects.toThrow();
  });
});

describe("reject, cancel, list, pending", () => {
  it("reject records who and why; the requester can cancel; pending lists only live requests", async () => {
    const a = await destructive();
    const b = await destructive();
    const pending = await t.query(internal.mdm.commands.approvalsPending, { actor: admin, args: {} });
    expect(pending.items).toHaveLength(2);
    expect(pending.items[0]).toMatchObject({ type: "uninstall_app", device: { assetTag: a.assetTag }, requestedBySub: admin.sub });
    expect(pending.items[0].approvalDeadline).toBeTypeOf("number");

    await t.mutation(internal.mdm.commands.reject, { actor: other, args: { commandId: a.commandId, reason: "not now" } });
    expect(await cmd(a.commandId)).toMatchObject({ status: "rejected", rejectedBySub: other.sub, rejectReason: "not now" });
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: b.commandId } });
    expect((await t.query(internal.mdm.commands.approvalsPending, { actor: admin, args: {} })).items).toHaveLength(0);
    await expect(t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: b.commandId } })).rejects.toThrow(/cancelled/);

    const all = await t.query(internal.mdm.commands.list, { actor: admin, args: {} });
    expect(all.items.map((i: any) => i.status).sort()).toEqual(["cancelled", "rejected"]);
    const onlyRejected = await t.query(internal.mdm.commands.list, { actor: admin, args: { status: "rejected" } });
    expect(onlyRejected.items).toHaveLength(1);
  });

  it("undelivered commands expire", async () => {
    const d = await mkAgentDevice(t);
    const ring: any = await request(d.deviceId, "ring");
    vi.setSystemTime(Date.now() + 16 * MIN); // safe commands stay deliverable for 15 minutes
    expect((await t.query(internal.mdm.commands.list, { actor: admin, args: { deviceId: d.deviceId } })).items[0].status).toBe("expired");
    expect(await t.mutation(internal.mdm.commands.expireStale, {})).toBe(1);
    expect((await cmd(ring.commandId)).status).toBe("expired");
  });
});
