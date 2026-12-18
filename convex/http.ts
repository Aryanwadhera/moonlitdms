import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { verifyRpc } from "./lib/auth";
import { fail } from "./lib/errors";
import { errorResponse, jsonResponse } from "./lib/http";
import { rejectSecretKeys } from "./lib/validate";
import { downloadHttp, preflight, uploadHttp } from "./files";
import { ops } from "./rpc";
import { ackHttp, appsHttp, commandsHttp, deviceInfoHttp, heartbeatHttp, helpHttp, policyHttp, registerHttp } from "./agent/http";
import { extHttp } from "./ext";
import { mdmPubsub } from "./mdm/pubsub";

const http = httpRouter();

http.route({
  path: "/api/v1/health",
  method: "GET",
  handler: httpAction(async () =>
    jsonResponse(200, { ok: true, version: "1", mdmProvider: process.env.MDM_PROVIDER === "amapi" ? "amapi" : "fake" }),
  ),
});

// Server-to-server only (MyMoonlit's Convex backend), so no CORS headers.
http.route({
  path: "/api/v1/rpc",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    let op: string | undefined;
    try {
      const rawBody = await request.text();
      const actor = await verifyRpc(ctx, request, rawBody);

      let body: any;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return fail("BAD_REQUEST", "Body must be JSON");
      }
      if (!body || typeof body.op !== "string") return fail("BAD_REQUEST", "Missing op");
      const args = body.args ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return fail("BAD_REQUEST", "args must be an object");
      op = body.op;
      const entry = Object.hasOwn(ops, body.op) ? ops[body.op] : undefined;
      if (!entry) return fail("BAD_REQUEST", "Unknown op");
      if (body.op.startsWith("connections.")) rejectSecretKeys(args);

      const call = { actor, args };
      const data =
        entry.kind === "query"
          ? await ctx.runQuery(entry.ref, call)
          : entry.kind === "mutation"
            ? await ctx.runMutation(entry.ref, call)
            : await ctx.runAction(entry.ref, call);
      return jsonResponse(200, { ok: true, data: data ?? null });
    } catch (e) {
      return errorResponse(e, op);
    }
  }),
});

http.route({ path: "/files/upload", method: "POST", handler: uploadHttp });
http.route({ path: "/files/upload", method: "OPTIONS", handler: preflight });
http.route({ path: "/files/download", method: "GET", handler: downloadHttp });
http.route({ path: "/files/download", method: "OPTIONS", handler: preflight });

// Google Pub/Sub push for AMAPI notifications (OIDC-verified in mdm/pubsub.ts).
http.route({ path: "/mdm/pubsub", method: "POST", handler: mdmPubsub });

// API keys (automation): scope-based allowlist, never protective or destructive (convex/ext.ts).
http.route({ path: "/api/v1/ext", method: "POST", handler: extHttp });

// Moonlit Agent device endpoints (convex/agent/http.ts). Device-signed JWTs, not MyMoonlit's.
http.route({ path: "/agent/v1/register", method: "POST", handler: registerHttp });
http.route({ path: "/agent/v1/heartbeat", method: "POST", handler: heartbeatHttp });
http.route({ path: "/agent/v1/commands", method: "GET", handler: commandsHttp });
http.route({ path: "/agent/v1/commands/ack", method: "POST", handler: ackHttp });
http.route({ path: "/agent/v1/policy", method: "GET", handler: policyHttp });
http.route({ path: "/agent/v1/device-info", method: "GET", handler: deviceInfoHttp });
http.route({ path: "/agent/v1/help", method: "POST", handler: helpHttp });
http.route({ pathPrefix: "/agent/v1/apps/", method: "GET", handler: appsHttp });

export default http;
