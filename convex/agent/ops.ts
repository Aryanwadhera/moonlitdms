import { internal } from "../_generated/api";
import type { OpRegistry } from "../lib/ops";

// Portal RPC ops of docs/API.md section 4 for the Moonlit Agent. Merged into the dispatch by convex/rpc.ts.
export const agentOps: OpRegistry = {
  "agent.enroll.create": { kind: "mutation", ref: internal.agent.enroll.create },
  "agent.enroll.revoke": { kind: "mutation", ref: internal.agent.enroll.revoke },
  "agent.catalog.list": { kind: "query", ref: internal.agent.catalog.list },
  "agent.staffCode.get": { kind: "query", ref: internal.agent.staffCode.get },
  "agent.staffCode.set": { kind: "mutation", ref: internal.agent.staffCode.set },
  "agent.catalog.createUpload": { kind: "mutation", ref: internal.agent.catalog.createUpload },
  "agent.catalog.finalize": { kind: "action", ref: internal.agent.catalogNode.finalize },
  "agent.catalog.setRelease": { kind: "mutation", ref: internal.agent.catalog.setRelease },
  "agent.policy.list": { kind: "mutation", ref: internal.agent.policies.list },
  "agent.policy.get": { kind: "mutation", ref: internal.agent.policies.get },
  "agent.policy.propose": { kind: "mutation", ref: internal.agent.policies.propose },
  "agent.policy.assign": { kind: "mutation", ref: internal.agent.policies.assign },
  "mdm.live.start": { kind: "mutation", ref: internal.agent.live.start },
  "help.list": { kind: "query", ref: internal.agent.help.list },
  "help.resolve": { kind: "mutation", ref: internal.agent.help.resolve },
};
