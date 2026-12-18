import { internal } from "./_generated/api";
import type { OpRegistry } from "./lib/ops";
import { agentOps } from "./agent/ops";
import { mdmOps } from "./mdm/ops";

// op name (docs/API.md) -> internal handler. convex/http.ts dispatches through this table.
export const coreOps: OpRegistry = {
  "devices.list": { kind: "query", ref: internal.devices.list },
  "devices.get": { kind: "query", ref: internal.devices.get },
  "devices.create": { kind: "mutation", ref: internal.devices.create },
  "devices.update": { kind: "mutation", ref: internal.devices.update },
  "devices.setFullUnlock": { kind: "mutation", ref: internal.devices.setFullUnlock },
  "devices.setStatus": { kind: "mutation", ref: internal.devices.setStatus },
  "devices.linkPassport": { kind: "mutation", ref: internal.devices.linkPassport },
  "devices.unlinkPassport": { kind: "mutation", ref: internal.devices.unlinkPassport },
  "devices.importCsv": { kind: "mutation", ref: internal.devices.importCsv },

  "locations.list": { kind: "query", ref: internal.locations.list },
  "locations.create": { kind: "mutation", ref: internal.locations.create },
  "locations.update": { kind: "mutation", ref: internal.locations.update },
  "locations.archive": { kind: "mutation", ref: internal.locations.archive },
  "locations.get": { kind: "query", ref: internal.locations.get },
  "locations.wifi.set": { kind: "mutation", ref: internal.locations.wifiSet },
  "locations.wifi.remove": { kind: "mutation", ref: internal.locations.wifiRemove },
  "locations.exitCodes.list": { kind: "query", ref: internal.locations.exitCodesList },
  "locations.exitCodes.set": { kind: "mutation", ref: internal.locations.exitCodesSet },
  "locations.exitCodes.remove": { kind: "mutation", ref: internal.locations.exitCodesRemove },

  "insurance.create": { kind: "mutation", ref: internal.insurance.create },
  "insurance.update": { kind: "mutation", ref: internal.insurance.update },
  "insurance.setStatus": { kind: "mutation", ref: internal.insurance.setStatus },
  "insurance.revealPolicyNumber": { kind: "mutation", ref: internal.insurance.revealPolicyNumber },
  "claims.create": { kind: "mutation", ref: internal.insurance.createClaim },
  "claims.update": { kind: "mutation", ref: internal.insurance.updateClaim },

  "connections.create": { kind: "mutation", ref: internal.connections.create },
  "connections.update": { kind: "mutation", ref: internal.connections.update },
  "connections.end": { kind: "mutation", ref: internal.connections.end },
  "connections.revealIccid": { kind: "mutation", ref: internal.connections.revealIccid },

  "files.createUploadTicket": { kind: "mutation", ref: internal.files.createUploadTicket },
  "files.createDownloadTicket": { kind: "mutation", ref: internal.files.createDownloadTicket },
  "files.delete": { kind: "mutation", ref: internal.files.remove },

  "apiKeys.create": { kind: "mutation", ref: internal.apiKeys.create },
  "apiKeys.list": { kind: "query", ref: internal.apiKeys.list },
  "apiKeys.revoke": { kind: "mutation", ref: internal.apiKeys.revoke },

  "audit.list": { kind: "query", ref: internal.audit.list },
  "reports.expiring": { kind: "query", ref: internal.reports.expiring },
  "reports.summary": { kind: "query", ref: internal.reports.summary },
};

export const ops: OpRegistry = { ...coreOps, ...mdmOps, ...agentOps };
