import { internal } from "../_generated/api";
import type { OpRegistry } from "../lib/ops";

// MDM ops (docs/API.md section 4). Merged into the main dispatch by convex/rpc.ts.
// Every handler takes { actor, args } and is an internal function. All ops except status, connect.* and the
// read-only policies.list/get throw MDM_UNAVAILABLE until the provider is connected.
export const mdmOps: OpRegistry = {
  "mdm.status": { kind: "query", ref: internal.mdm.status.status },
  "mdm.connect.start": { kind: "action", ref: internal.mdm.connect.start },
  "mdm.connect.finish": { kind: "action", ref: internal.mdm.connect.finish },
  "mdm.policies.list": { kind: "mutation", ref: internal.mdm.policies.list }, // mutation: seeds the template on first use
  "mdm.policies.get": { kind: "mutation", ref: internal.mdm.policies.get },
  "mdm.policies.update": { kind: "mutation", ref: internal.mdm.policies.update },
  "mdm.enroll.create": { kind: "action", ref: internal.mdm.enroll.create },
  "mdm.enroll.revoke": { kind: "action", ref: internal.mdm.enroll.revoke },
  "mdm.snapshot.get": { kind: "query", ref: internal.mdm.status.snapshotGet },
  "mdm.unmatched.list": { kind: "query", ref: internal.mdm.status.unmatchedList },
  "mdm.unmatched.resolve": { kind: "mutation", ref: internal.mdm.status.unmatchedResolve },
  "mdm.command.request": { kind: "mutation", ref: internal.mdm.commands.request },
  "mdm.command.approve": { kind: "mutation", ref: internal.mdm.commands.approve },
  "mdm.command.reject": { kind: "mutation", ref: internal.mdm.commands.reject },
  "mdm.command.cancel": { kind: "mutation", ref: internal.mdm.commands.cancel },
  "mdm.command.list": { kind: "query", ref: internal.mdm.commands.list },
  "mdm.approvals.pending": { kind: "query", ref: internal.mdm.commands.approvalsPending },
};
