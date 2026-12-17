import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/lib/crypto";
import { admin, type T } from "./mdmSetup";

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Throwaway device keys, generated per test. Nothing here is a real secret.
export async function newDeviceKey() {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  return { priv: pair.privateKey, jwk: { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! } };
}
export type DeviceKey = Awaited<ReturnType<typeof newDeviceKey>>;

type Opts = { iat?: number; ttl?: number; jti?: string; bh?: string; aud?: string; iss?: string; signWith?: KeyLike };

export async function agentToken(key: DeviceKey, agentDeviceId: string, body: string, o: Opts = {}) {
  const iat = o.iat ?? Math.floor(Date.now() / 1000);
  const bh = o.bh ?? b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
  return new SignJWT({ bh })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(o.iss ?? agentDeviceId)
    .setAudience(o.aud ?? "moonlitdms-agent")
    .setIssuedAt(iat)
    .setExpirationTime(iat + (o.ttl ?? 60))
    .setJti(o.jti ?? b64url(crypto.getRandomValues(new Uint8Array(16))))
    .sign(o.signWith ?? key.priv);
}

/** Calls an /agent/v1 endpoint the way the app does. `bodyOverride` sends a different body than the one that was signed. */
export async function agentCall(
  t: T,
  method: "GET" | "POST",
  path: string,
  key: DeviceKey,
  agentDeviceId: string,
  body?: unknown,
  o: Opts & { bodyOverride?: string; noAuth?: boolean } = {},
) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const token = await agentToken(key, agentDeviceId, raw, o);
  const res = await t.fetch(path, {
    method,
    headers: { ...(raw ? { "content-type": "application/json" } : {}), ...(o.noAuth ? {} : { authorization: `Agent ${token}` }) },
    ...(method === "POST" ? { body: o.bodyOverride ?? raw } : {}),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
}

export async function register(t: T, token: string, key: DeviceKey, hardware: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const res = await t.fetch("/agent/v1/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enrollToken: token, publicKeyJwk: key.jwk, agentVersion: "1.0.0 (1)", hardware, ...extra }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

/** Inserts an enrollment row for a known token (the real flow is agent.enroll.create, which needs a published release). */
export async function mkEnrollment(t: T, o: { deviceId?: Id<"devices">; purpose?: string; policyKey?: string; expiresAt?: number; usedAt?: number } = {}) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  await t.run((ctx) =>
    ctx.db.insert("agentEnrollments", {
      tokenHash,
      deviceId: o.deviceId,
      purpose: o.purpose ?? "passport_kiosk",
      policyKey: o.policyKey ?? "passport-kiosk-agent-v1",
      expiresAt: o.expiresAt ?? Date.now() + 3600_000,
      usedAt: o.usedAt,
      createdBySub: "sub_admin1",
      createdAt: Date.now(),
    }),
  );
  await t.mutation(internal.agent.policies.list, { actor: admin, args: {} }); // seeds passport-kiosk-agent-v1
  return token;
}

/** Registers a fresh device through /agent/v1/register and returns what the app would hold. */
export async function enrolledAgent(t: T, o: { deviceId?: Id<"devices">; serial?: string } = {}) {
  const key = await newDeviceKey();
  const token = await mkEnrollment(t, { deviceId: o.deviceId });
  const r = await register(t, token, key, { serial: o.serial ?? `HW${Math.floor(Math.random() * 1e9)}`, model: "Tab A9", brand: "samsung" });
  if (r.status !== 200) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
  return { key, agentDeviceId: r.json.agentDeviceId as string, deviceId: r.json.deviceId as Id<"devices">, assetTag: r.json.assetTag as string };
}
