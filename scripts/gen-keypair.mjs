// Generates an ES256 (P-256) keypair for MyMoonlit -> moonlitdms RPC signing.
// Usage: node scripts/gen-keypair.mjs [output-dir]
// Writes priv.jwk and pub.jwk (mode 600). Prints file paths, the kid and next steps, never key material.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exportJWK, generateKeyPair } from "jose";

const dir = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "moonlit-dms-keys-"));
mkdirSync(dir, { recursive: true, mode: 0o700 });

const kid = `dms-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`;
const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
const priv = { ...(await exportJWK(privateKey)), kid, alg: "ES256", use: "sig" };
const pub = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };

const privPath = join(dir, "priv.jwk");
const pubPath = join(dir, "pub.jwk");
writeFileSync(privPath, JSON.stringify(priv), { mode: 0o600 });
writeFileSync(pubPath, JSON.stringify(pub), { mode: 0o600 });

console.log(`Private key: ${privPath}`);
console.log(`Public key:  ${pubPath}`);
console.log(`kid:         ${kid}`);
console.log(`
Next steps (add --prod to both commands for production):
  1. In MyMoonlit:  npx convex env set DMS_SIGNING_PRIVATE_JWK "$(cat ${privPath})"
                    npx convex env set DMS_SIGNING_KID ${kid}
  2. In moonlitdms: npx convex env set MYMOONLIT_PUBLIC_JWK "$(cat ${pubPath})"
  3. Delete both files:  rm -P ${privPath} ${pubPath}
`);
