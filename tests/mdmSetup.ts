import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { Actor } from "../convex/lib/actor";
import { resetFake } from "../convex/mdm/fake";

export const modules = import.meta.glob("../convex/**/*.ts");

export const admin: Actor = { sub: "sub_admin1", name: "Admin One", role: "staff_admin" };
export const other: Actor = { sub: "sub_admin2", name: "Admin Two", role: "staff_owner" };

export function setup() {
  resetFake();
  const env = (globalThis as any).process.env as Record<string, string | undefined>;
  env.MDM_PROVIDER = "fake";
  env.MYMOONLIT_ORIGIN = "https://mymoonlit.example";
  delete env.AMAPI_KEY_CREATED_AT;
  return convexTest(schema, modules);
}
export type T = ReturnType<typeof setup>;

let n = 0;
export async function mkDevice(t: T, o: Partial<Record<string, any>> = {}): Promise<Id<"devices">> {
  n += 1;
  const serial = o.serial ?? `SN${1000 + n}`;
  return t.run((ctx) =>
    ctx.db.insert("devices", {
      assetTag: `ML-${String(n).padStart(4, "0")}`,
      name: `Tablet ${n}`,
      type: "tablet",
      serial,
      serialNorm: serial.toUpperCase().replace(/\s+/g, ""),
      status: "deployed",
      purpose: "passport_kiosk",
      createdAt: Date.now(),
      createdBySub: "sub_seed",
      updatedAt: Date.now(),
      ...o,
    } as any),
  );
}

export const getDevice = (t: T, id: Id<"devices">) => t.run((ctx) => ctx.db.get(id));

/** Connect the fake provider (creates the mdmSettings row + seeds the kiosk policy). */
export async function connect(t: T) {
  await t.action(internal.mdm.connect.start, { actor: admin, args: { callbackUrl: "https://mymoonlit.example/settings/devices" } });
  await t.action(internal.mdm.connect.finish, { actor: admin, args: { enterpriseToken: "tok" } });
}

export const dump = (t: T) =>
  t.run(async (ctx) => {
    const out: Record<string, unknown[]> = {};
    for (const name of ["mdmEnrollments", "mdmCommands", "mdmPolicies", "mdmSettings", "mdmSnapshots", "mdmUnmatched", "auditLog", "devices"] as const) {
      out[name] = await ctx.db.query(name).collect();
    }
    return out;
  });
