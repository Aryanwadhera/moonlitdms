import { v, type Infer } from "convex/values";

// The verified caller of an internal handler.
// - Portal calls: MyMoonlit's signed JWT. `via: "portal"` and `soleAdmin` are optional token claims (docs/API.md section 4).
// - API-key calls (convex/ext.ts): sub `apikey:<prefix>`, via "apikey", never soleAdmin.
export const vActor = v.object({
  sub: v.string(),
  name: v.optional(v.string()),
  role: v.union(v.literal("staff_owner"), v.literal("staff_admin")),
  via: v.optional(v.union(v.literal("portal"), v.literal("apikey"))),
  soleAdmin: v.optional(v.boolean()),
});
export type Actor = Infer<typeof vActor>;
export const SYSTEM = "system" as const;
