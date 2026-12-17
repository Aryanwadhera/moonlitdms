import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { KEY_RE, restrictExtDeviceArgs } from "./apiKeys";
import { hmacHexWithEnv } from "./lib/crypto";
import { fail } from "./lib/errors";
import { errorResponse, jsonResponse } from "./lib/http";
import type { Actor } from "./lib/actor";
import { ops } from "./rpc";

// POST /api/v1/ext: automation with an API key (docs/AGENT.md section 6). Server to server, so no CORS headers.
export const extHttp = httpAction(async (ctx, request) => {
  let op: string | undefined;
  try {
    const m = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "");
    const k = m ? KEY_RE.exec(m[1]) : null;
    if (!k) return fail("UNAUTHENTICATED", "Invalid or missing API key");

    const raw = await request.text();
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail("BAD_REQUEST", "Body must be JSON");
    }
    if (!body || typeof body.op !== "string") return fail("BAD_REQUEST", "Missing op");
    const args = body.args ?? {};
    if (typeof args !== "object" || Array.isArray(args)) return fail("BAD_REQUEST", "args must be an object");
    op = body.op as string;

    const auth = await ctx.runMutation(internal.apiKeys.authenticate, {
      prefix: k[1],
      secretHmac: await hmacHexWithEnv("DMS_APIKEY_HMAC_KEY", k[2]),
      op,
      cmdType: op === "agent.command.issue" && typeof args.type === "string" ? args.type : undefined,
    });
    if (!auth.ok) {
      if (auth.code === "RATE_LIMITED") {
        return jsonResponse(429, { ok: false, error: { code: "RATE_LIMITED", message: "Too many requests. Limit is 120 per minute per key" } }, { "Retry-After": "60" });
      }
      return fail("UNAUTHENTICATED", "Invalid or missing API key");
    }
    if (!auth.allowed) return fail("FORBIDDEN", auth.reason ?? "Not allowed");

    const actor: Actor = { sub: `apikey:${k[1]}`, name: auth.keyName, role: "staff_admin", via: "apikey" };
    let data: unknown;
    if (op === "agent.command.issue") {
      // Safe and standard tiers only (decided above). No phrase and no approval: those are portal steps.
      data = await ctx.runMutation(internal.mdm.commands.request, {
        actor,
        args: {
          deviceId: args.deviceId,
          type: args.type,
          reason: typeof args.reason === "string" && args.reason.trim() ? args.reason : `API key ${auth.keyName}`,
          params: args.params,
        },
      });
    } else {
      const entry = Object.hasOwn(ops, op) ? ops[op] : undefined;
      if (!entry) return fail("BAD_REQUEST", "Unknown op");
      const call = { actor, args: restrictExtDeviceArgs(op, args) };
      data =
        entry.kind === "query"
          ? await ctx.runQuery(entry.ref, call)
          : entry.kind === "mutation"
            ? await ctx.runMutation(entry.ref, call)
            : await ctx.runAction(entry.ref, call);
    }
    return jsonResponse(200, { ok: true, data: data ?? null });
  } catch (e) {
    return errorResponse(e, op);
  }
});
