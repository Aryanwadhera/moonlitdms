import { convexTest } from "convex-test";
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import schema from "../convex/schema";

export const modules = import.meta.glob("../convex/**/*.*s");

export const KID = "test-kid";
const pair = await generateKeyPair("ES256", { extractable: true });
process.env.MYMOONLIT_PUBLIC_JWK = JSON.stringify({ ...(await exportJWK(pair.publicKey)), kid: KID });

export const newT = () => convexTest(schema, modules);
export type T = ReturnType<typeof newT>;

export const ADMIN = { sub: "sub_admin", name: "Ada Admin", role: "staff_admin" as const };

export async function generateOtherKey(): Promise<KeyLike> {
  return (await generateKeyPair("ES256")).privateKey;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

type TokenOpts = {
  sub?: string;
  name?: string;
  role?: string;
  iss?: string;
  aud?: string;
  iat?: number; // seconds
  ttl?: number; // exp - iat, seconds
  jti?: string;
  bh?: string;
  via?: string;
  soleAdmin?: boolean;
  key?: KeyLike;
};

export async function signToken(body: string, o: TokenOpts = {}): Promise<string> {
  const iat = o.iat ?? Math.floor(Date.now() / 1000);
  const bh = o.bh ?? b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
  return new SignJWT({ name: o.name ?? ADMIN.name, role: o.role ?? ADMIN.role, bh, ...(o.via ? { via: o.via } : {}), ...(o.soleAdmin !== undefined ? { soleAdmin: o.soleAdmin } : {}) })
    .setProtectedHeader({ alg: "ES256", kid: KID, typ: "JWT" })
    .setIssuer(o.iss ?? "mymoonlit")
    .setAudience(o.aud ?? "moonlitdms")
    .setSubject(o.sub ?? ADMIN.sub)
    .setIssuedAt(iat)
    .setExpirationTime(iat + (o.ttl ?? 60))
    .setJti(o.jti ?? b64url(crypto.getRandomValues(new Uint8Array(16))))
    .sign(o.key ?? pair.privateKey);
}

// Calls /api/v1/rpc like MyMoonlit does. `bodyOverride` sends a different body than the one that was signed.
export async function rpc(t: T, op: string, args: unknown = {}, o: TokenOpts & { bodyOverride?: string; noAuth?: boolean } = {}) {
  const body = JSON.stringify({ op, args });
  const token = await signToken(body, o);
  const res = await t.fetch("/api/v1/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", ...(o.noAuth ? {} : { authorization: `Bearer ${token}` }) },
    body: o.bodyOverride ?? body,
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
}

// Same, but expects success and returns the data.
export async function call(t: T, op: string, args: unknown = {}, o: TokenOpts = {}) {
  const r = await rpc(t, op, args, o);
  if (r.status !== 200) throw new Error(`${op} failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.data;
}

let n = 0;
export const newDevice = (over: Record<string, unknown> = {}) => ({
  name: `Tablet ${++n}`,
  type: "tablet",
  serial: `SN-${1000 + n}`,
  purpose: "passport_kiosk",
  ...over,
});

export const DAY = 24 * 60 * 60 * 1000;
