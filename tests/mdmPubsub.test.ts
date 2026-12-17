import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { getFunctionName } from "convex/server";
import { beforeAll, describe, expect, it } from "vitest";
import { handlePubsub, verifyPubsubAuth } from "../convex/mdm/pubsub";

const AUD = "https://example.convex.site/mdm/pubsub";
const SA = "pubsub-push@example-project.iam.gserviceaccount.com";
const env = { AMAPI_PUBSUB_AUDIENCE: AUD, AMAPI_PUBSUB_SERVICE_ACCOUNT: SA };

let sign: (claims?: Record<string, unknown>, o?: { aud?: string; iss?: string; exp?: string; key?: CryptoKey }) => Promise<string>;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  jwks = createLocalJWKSet({ keys: [jwk] });
  sign = (claims = {}, o = {}) =>
    new SignJWT({ email: SA, email_verified: true, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(o.iss ?? "https://accounts.google.com")
      .setAudience(o.aud ?? AUD)
      .setSubject("1234567890")
      .setIssuedAt()
      .setExpirationTime(o.exp ?? "5m")
      .sign(o.key ?? privateKey)
      .then((t) => t);
  (sign as any).otherKey = other.privateKey;
});

const req = (token?: string, body: unknown = {}) =>
  new Request("https://example.convex.site/mdm/pubsub", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const push = (type: string, data: unknown) => ({ message: { data: btoa(JSON.stringify(data)), attributes: { notificationType: type } } });

function stubCtx() {
  const scheduled: { fn: string; args: any }[] = [];
  return { scheduled, ctx: { scheduler: { runAfter: async (_ms: number, fn: any, args: any) => void scheduled.push({ fn: getFunctionName(fn), args }) } } };
}

describe("Pub/Sub push authentication", () => {
  it("accepts a valid Google OIDC token", async () => {
    expect(await verifyPubsubAuth(req(await sign()), { jwks, env })).toBe(true);
    expect(await verifyPubsubAuth(req(await sign({}, { iss: "accounts.google.com" })), { jwks, env })).toBe(true);
  });

  it("rejects a missing token, a malformed header and a garbage token", async () => {
    expect(await verifyPubsubAuth(req(), { jwks, env })).toBe(false);
    expect(await verifyPubsubAuth(new Request("https://x", { headers: { authorization: "Basic abc" } }), { jwks, env })).toBe(false);
    expect(await verifyPubsubAuth(req("not.a.jwt"), { jwks, env })).toBe(false);
  });

  it("rejects the wrong audience, issuer, email, unverified email, expired token and foreign signing key", async () => {
    for (const token of [
      await sign({}, { aud: "https://evil.example/hook" }),
      await sign({}, { iss: "https://evil.example" }),
      await sign({ email: "attacker@example.com" }),
      await sign({ email_verified: false }),
      await sign({ email: undefined, email_verified: undefined }),
      await sign({}, { exp: "-1m" }),
      await sign({}, { key: (sign as any).otherKey }),
    ]) {
      expect(await verifyPubsubAuth(req(token), { jwks, env })).toBe(false);
    }
  });

  it("fails closed when the audience or service account env is unset", async () => {
    const token = await sign();
    expect(await verifyPubsubAuth(req(token), { jwks, env: {} })).toBe(false);
    expect(await verifyPubsubAuth(req(token), { jwks, env: { AMAPI_PUBSUB_AUDIENCE: AUD } })).toBe(false);
  });
});

describe("handlePubsub", () => {
  it("returns 401 and schedules nothing without valid auth", async () => {
    const { ctx, scheduled } = stubCtx();
    expect((await handlePubsub(ctx, req(undefined, push("STATUS_REPORT", { name: "d" })), { jwks, env })).status).toBe(401);
    expect((await handlePubsub(ctx, req(await sign({}, { aud: "bad" }), push("STATUS_REPORT", { name: "d" })), { jwks, env })).status).toBe(401);
    expect(scheduled).toHaveLength(0);
  });

  it("acks STATUS_REPORT and ENROLLMENT by scheduling a normalized ingest", async () => {
    const { ctx, scheduled } = stubCtx();
    const device = { name: "enterprises/e/devices/d1", state: "ACTIVE", hardwareInfo: { serialNumber: "S1" }, enrollmentTokenData: '{"assetId":"a1"}' };
    for (const type of ["STATUS_REPORT", "ENROLLMENT"]) {
      expect((await handlePubsub(ctx, req(await sign(), push(type, device)), { jwks, env })).status).toBe(200);
    }
    expect(scheduled.map((s) => s.fn)).toEqual(["mdm/sync:ingest", "mdm/sync:ingest"]);
    expect(scheduled[0].args).toMatchObject({ provider: "amapi", device: { name: device.name, serial: "S1", assetId: "a1" } });
  });

  it("COMMAND notifications update mdmCommands via onOperation", async () => {
    const { ctx, scheduled } = stubCtx();
    const op = { name: "enterprises/e/devices/d1/operations/o1", done: true, error: { code: 3, message: "bad" } };
    expect((await handlePubsub(ctx, req(await sign(), push("COMMAND", op)), { jwks, env })).status).toBe(200);
    expect(scheduled).toEqual([{ fn: "mdm/commands:onOperation", args: { operation: op.name, done: true, error: "bad" } }]);
  });

  it("acks USAGE_LOGS and malformed bodies after valid auth", async () => {
    const { ctx, scheduled } = stubCtx();
    expect((await handlePubsub(ctx, req(await sign(), push("USAGE_LOGS", { x: 1 })), { jwks, env })).status).toBe(200);
    const bad = new Request("https://x", { method: "POST", headers: { authorization: `Bearer ${await sign()}` }, body: "{{{" });
    expect((await handlePubsub(ctx, bad, { jwks, env })).status).toBe(200);
    expect(scheduled).toHaveLength(0);
  });
});
