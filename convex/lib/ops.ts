import type { FunctionReference } from "convex/server";

// RPC op registry entry. Every handler is an internal function with args { actor: vActor, args: v.object({...}) }.
// convex/rpc.ts merges core ops with mdm ops (convex/mdm/ops.ts) and the HTTP layer dispatches by `kind`.
export type OpEntry =
  | { kind: "query"; ref: FunctionReference<"query", "internal"> }
  | { kind: "mutation"; ref: FunctionReference<"mutation", "internal"> }
  | { kind: "action"; ref: FunctionReference<"action", "internal"> };
export type OpRegistry = Record<string, OpEntry>;
