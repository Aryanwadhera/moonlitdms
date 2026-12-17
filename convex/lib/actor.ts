import { v, type Infer } from "convex/values";

// The verified admin making an RPC call (from MyMoonlit's signed JWT). Passed to every internal handler.
export const vActor = v.object({
  sub: v.string(),
  name: v.optional(v.string()),
  role: v.union(v.literal("staff_owner"), v.literal("staff_admin")),
});
export type Actor = Infer<typeof vActor>;
export const SYSTEM = "system" as const;
