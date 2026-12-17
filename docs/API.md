# moonlitdms API contract (v1)

The contract between **MyMoonlit** (the only UI) and **moonlitdms** (this Convex backend).
Both sides build against this document. Change it only by PR in this repo, and tell the MyMoonlit thread.

Base URL: the moonlitdms Convex **site** URL, `https://<deployment>.convex.site`. It is stored in MyMoonlit's Convex env as `DMS_URL`.

## 1. Trust model

- MyMoonlit authenticates staff with Moonlit One and checks that they are an admin: `isStaffAdmin(role)`, which means `staff_owner` or `staff_admin`.
- MyMoonlit's **Convex backend** (never the browser) then signs a short-lived JWT and calls moonlitdms.
- **Keys:** ES256 (P-256).
  - MyMoonlit holds the private JWK in its Convex env as `DMS_SIGNING_PRIVATE_JWK` and the key id as `DMS_SIGNING_KID`.
  - moonlitdms holds only the public JWK, `MYMOONLIT_PUBLIC_JWK`. moonlitdms cannot mint requests.
- moonlitdms re-checks the role on every request. It never trusts a role claim that isn't `staff_owner` or `staff_admin`.

### RPC token (header `Authorization: Bearer <jwt>`)

Protected header: `{ "alg": "ES256", "kid": "<DMS_SIGNING_KID>", "typ": "JWT" }`

| claim | value |
|---|---|
| `iss` | `"mymoonlit"` |
| `aud` | `"moonlitdms"` |
| `sub` | the admin's Moonlit One `sub` |
| `name` | display name (for the audit log) |
| `role` | `"staff_owner"` or `"staff_admin"` |
| `iat` / `exp` | `exp - iat <= 60` seconds |
| `jti` | random 128-bit, base64url; single use (moonlitdms stores it until `exp`) |
| `bh` | base64url(SHA-256(raw request body bytes)) |

moonlitdms rejects the request with **401** if:
- the signature is bad, or `iss`/`aud` don't match;
- the token is expired, or `exp - iat > 60`, with a clock-skew allowance of 30 seconds;
- the `jti` was already used;
- `bh` doesn't match the body.

It rejects with **403** if the role isn't an admin role.

## 2. RPC endpoint

`POST /api/v1/rpc`, `Content-Type: application/json`

Request:
```json
{ "op": "devices.list", "args": { } }
```

Response: always JSON, with `Cache-Control: no-store`.
```json
{ "ok": true, "data": { } }
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "Device not found" } }
```

| Error code | HTTP |
|---|---|
| `UNAUTHENTICATED` | 401 |
| `FORBIDDEN` | 403 |
| `BAD_REQUEST`, `VALIDATION` | 400 |
| `NOT_FOUND` | 404 |
| `CONFLICT` | 409 (duplicates: serial, asset tag, IMEI, ICCID, Passport id) |
| `MDM_UNAVAILABLE` | 503 |
| `INTERNAL` | 500 (no details) |

Conventions:
- Ids are Convex ids, as strings.
- Dates are epoch ms, money is integer cents plus ISO `currency`, and optional fields are omitted rather than set to null.
- A patch uses `null` to clear a field.
- `notes` is limited to 5000 characters and short text to 200.

`GET /api/v1/health` returns `{ "ok": true, "version": "1", "mdmProvider": "fake" | "amapi" }`. It needs no auth and holds no data.

## 3. Operations (Phase 1)

### Devices

- **`devices.list`**
  - args: `{ status?, type?, purpose?, locationId?, assigneeSub?, search?, includeRetired?, cursor?, limit? }`. `search` matches asset tag, serial, name, IMEI or phone number.
  - returns: `{ items: DeviceSummary[], cursor?: string }`
  - `DeviceSummary` fields:
    - `_id`, `assetTag`, `name`, `type`, `make?`, `model?`, `serial`, `status`, `purpose`, `location?: {_id,name}`, `assigneeName?`, `assigneeTeam?`, `warrantyEnd?`
    - `insurance?: { insurer, status, endDate? }` (active row only)
    - `dataPlan?: { provider, phoneNumber?, status }` (first active data plan)
    - `mdm?: { lastSeenAt?, policyCompliant?, batteryPct? }` (Phase 2)
- **`devices.get`**
  - args: `{ deviceId }`
  - returns `DeviceDetail`: every device field, plus `location?`, `insurance: Insurance[]` (newest first, `policyNumberLast4` only), `claims: Claim[]`, `connections: Connection[]` (`iccidLast4` only), `files: FileMeta[]`, `mdm?: Snapshot`, and `passport?`.
- **`devices.create`**
  - args: device fields. **Required:** `name`, `type`, `serial`, `purpose`. Optional: `status` (default `in_stock`), `make`, `model`, `imei`, `imei2`, `wifiMac`, `ethernetMac`, `osName`, `locationId`, `assigneeSub`, `assigneeName`, `assigneeTeam`, `purposeNote`, the purchase and warranty fields, and `notes`.
  - Generates `assetTag` (`ML-0001`, …). Returns `{ deviceId, assetTag }`.
  - Fails with `CONFLICT` if the serial or IMEI belongs to a non-retired device.
- **`devices.update`**
  - args: `{ deviceId, patch }`, using the same fields as create except `assetTag`. `null` clears a field.
- **`devices.setStatus`**
  - args: `{ deviceId, status, note? }`. `retired` sets `retiredAt`. The trimmed `note` (up to 5000 characters) is kept in the audit entry. Reactivating a retired device re-checks serial, IMEI, Passport id and MDM device name against non-retired devices (`CONFLICT`).
  - `devices.list` and `reports.summary` scan the whole fleet, and fail with `INTERNAL` rather than drop rows if it grows past the scan cap.
- **`devices.linkPassport`**
  - args: `{ deviceId, passportStoreDeviceId, passportBusinessId?, passportLocationId?, passportLabel? }`. Fails with `CONFLICT` if the Passport id is linked to another device.
- **`devices.unlinkPassport`**
  - args: `{ deviceId }`.
- **`devices.importCsv`**
  - args: `{ rows: DeviceCreateArgs[], dryRun: boolean }`, at most 500 rows.
  - returns `{ created: number, errors: {row, code, message}[] }`. `row` is **1-based** (the first row is 1). With `dryRun`, it only validates.
  - IMEIs are normalized to digits only before they are stored and compared.

### Locations

- **`locations.list`**: args `{ includeArchived? }`. Each item includes `deviceCount`.
- **`locations.create`**: args `{ name, kind, address?, passportBusinessId?, passportLocationId?, notes? }`.
- **`locations.update`**: args `{ locationId, patch }`.
- **`locations.archive`**: args `{ locationId }`. Fails with `CONFLICT` if non-retired devices are still there.

### Insurance (per device)

- **`insurance.create`**
  - args: `{ deviceId, insurer, policyNumber?, coverageType?, coverageLimitCents?, deductibleCents?, premiumCents?, premiumPeriod?, currency, startDate, endDate?, brokerContact?, notes? }`
  - If the device already has an `active` row, that row becomes `expired`, or `cancelled` when `replaceAs` is `"cancelled"`. Returns `{ insuranceId }`.
- **`insurance.update`**: args `{ insuranceId, patch }`.
- **`insurance.setStatus`**: args `{ insuranceId, status }`.
- **`insurance.revealPolicyNumber`**: args `{ insuranceId }`, returns `{ policyNumber }`. **Audited.**
- **`claims.create`**: args `{ insuranceId, status?, incidentDate, filedDate?, claimNumber?, amountClaimedCents?, amountPaidCents?, currency, notes? }`.
- **`claims.update`**: args `{ claimId, patch }`.

### Connections (data plans and other linked services)

- **`connections.create`**
  - args: `{ deviceId, kind, provider, label?, iccid?, eid?, phoneNumber?, planName?, dataAllowance?, monthlyCostCents?, currency?, renewalDate?, accountRef?, notes?, status?, startedAt? }`
  - `iccid` is sealed. Fails with `CONFLICT` if the same ICCID is active on another device.
  - Never send passwords, PINs or PUKs: the server rejects fields named like them.
- **`connections.update`**: args `{ connectionId, patch }`.
- **`connections.end`**: args `{ connectionId, endedAt?, status: "cancelled" | "suspended" }`.
- **`connections.revealIccid`**: args `{ connectionId }`, returns `{ iccid }`. **Audited.**

### Files (certificates, photos, receipts, policy documents)

The browser sends and receives file bytes directly to and from moonlitdms, using a one-use ticket that MyMoonlit's backend obtained over RPC. The browser never holds the signing key.

- **`files.createUploadTicket`**
  - args: `{ deviceId, ownerType, ownerId, kind, fileName, mime, size }`
  - `fileName` may be up to 1000 characters. The stored name is truncated to 200 characters, keeping the extension.
  - returns `{ uploadUrl, expiresAt }`. `uploadUrl` is `${DMS_URL}/files/upload?t=<ticket>`.
  - `mime` must be in the allowlist (pdf, jpeg, png, heic, webp, txt) and `size` at most 15 MB.
- **`files.createDownloadTicket`**
  - args: `{ fileId, disposition?: "inline" | "attachment" }`
  - returns `{ url, expiresAt }`, valid for 60 seconds and one use. **Audited** as `file.download`.
- **`files.delete`**: args `{ fileId }`. A soft delete, so the blob is kept for 30 days, then purged by a cron.

Ticket redemption, called by the browser:
- **`POST /files/upload?t=…`**
  - The body is the raw file bytes, and `Content-Type` must match the ticket.
  - moonlitdms checks the ticket (HS256, `DMS_TICKET_SECRET`, unused, not expired) and that the size and mime match. It then encrypts with AES-256-GCM (`DMS_FILES_KEY`), stores the blob, and creates the `deviceFiles` row and an audit entry.
  - Returns `{ ok: true, fileId }`.
- **`GET /files/download?t=…`** streams the decrypted file with `Content-Type`, `Content-Disposition`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **CORS:** both routes allow only `MYMOONLIT_ORIGIN` (and an `OPTIONS` preflight). `/api/v1/rpc` sends **no** CORS headers, because it is server to server only.

### Audit and reports

- **`audit.list`**: args `{ deviceId?, cursor?, limit? }`, newest first.
- **`reports.expiring`**
  - args: `{ withinDays }`, default 30.
  - returns `{ warranties: [...], insurance: [...], dataPlans: [...] }`. Each item is `{ deviceId, assetTag, name, date, label }`.
- **`reports.summary`**: returns counts by status, type, purpose and location, plus the number of devices without active insurance.

## 4. Operations (Phase 2+: MDM; these return `MDM_UNAVAILABLE` while the provider isn't connected)

- **`mdm.status`**: returns `{ provider, connected, enterpriseName?, lastReconcileAt?, lastReconcileError?, keyAgeDays? }`.
- **`mdm.connect.start`**
  - args: `{ callbackUrl, reconnect? }`, returns `{ signupUrl }`.
  - Fails with `CONFLICT` if an enterprise is already connected, unless `reconnect` is `true`.
  - `callbackUrl` must be on `MYMOONLIT_ORIGIN`.
- **`mdm.connect.finish`**: args `{ enterpriseToken, reconnect? }`, returns `{ enterpriseName }`. Fails with `CONFLICT` if already connected, unless `reconnect` is `true`.
- **`mdm.policies.list`** / **`mdm.policies.get`** (args `{ key }`).
- **`mdm.policies.update`**: args `{ key, body, reason, confirm: { assetTagOrKey: string } }`. Audited, and bumps the version.
- **`mdm.enroll.create`**
  - args: `{ deviceId, policyKey, durationMinutes? }`, where `durationMinutes` is at most 60.
  - returns `{ qrPayload: string, expiresAt }`. The payload is **not stored**: the UI renders it once and then discards it.
- **`mdm.enroll.revoke`**: args `{ enrollmentId }`.
- **`mdm.snapshot.get`**: args `{ deviceId }`.
- **`mdm.unmatched.list`** / **`mdm.unmatched.resolve`**: args `{ id, deviceId | "ignore" }`.
- **Commands (every provider: `agent`, `amapi`, `fake`).** The tiers and the approval rule are in `docs/AGENT.md` section 2, and the server enforces them.
  - **`mdm.command.request`**
    - args: `{ deviceId, type, reason, params?, phrase? }`
    - `safe`: queued at once and returns `{ commandId, status: "pending" }`.
    - `standard` and `protective`: `phrase` must equal the asset tag. Returns `{ commandId, status: "pending" }`.
    - `destructive`: `phrase` must equal `"<TYPE> <assetTag>"` (for example `WIPE ML-0007`). Returns `{ commandId, status: "awaiting_approval", approvalDeadline }`.
  - **`mdm.command.approve`**
    - args: `{ commandId, phrase, selfApproveReason? }`
    - `phrase` = the asset tag. The approver must be a **different** admin or owner.
    - Break-glass self-approval: only when the requester is `staff_owner`, the token carries `soleAdmin: true`, 15 minutes have passed since the request, and `selfApproveReason` is given.
  - **`mdm.command.reject`**: args `{ commandId, reason }`.
  - **`mdm.command.cancel`**: args `{ commandId }`, for the requester or any admin.
  - **`mdm.command.list`**: args `{ deviceId?, status?, cursor? }`.
  - **`mdm.approvals.pending`**: returns the destructive requests waiting for approval, with device, requester, reason and deadline.
  - The old `mdm.command.confirm` is **removed**. Approval replaces it.
- **Agent enrollment and catalog** (provider `agent`):
  - **`agent.enroll.create`**
    - args: `{ deviceId?, purpose?, policyKey? }`
    - returns `{ qrPayload, adbSteps, expiresAt }`. Shown once and never stored; only a hash of the token is kept.
  - **`agent.enroll.revoke`**: args `{ enrollmentId }`.
  - **`agent.catalog.list`**: apps, with their versions.
  - **`agent.catalog.createUpload`**
    - args: `{ packageName, versionCode, versionName, sha256, signingCertSha256, isAgent? }`
    - returns `{ uploadUrl }`, a Convex storage upload URL that accepts APKs up to 100 MB.
  - **`agent.catalog.finalize`**
    - args: `{ uploadId, storageId }`
    - The server re-hashes the stored blob. It rejects the APK on a SHA-256 mismatch, or when the signing cert differs from that package's earlier versions.
  - **`agent.catalog.setRelease`**: args `{ appId, versionCode, channel: "stable" | "test" }`.
  - Uploading, finalizing and releasing a **new version of an existing catalog app** is `standard`. **Adding a new package**, or changing the agent's own signing cert, is `destructive`, so it goes through approval.
- **Policies** (agent):
  - **`agent.policy.list`** / **`agent.policy.get`**: args `{ key }`.
  - **`agent.policy.propose`**: args `{ key, body, reason }`. Creates a destructive `policy_change` request that waits for approval. Approving it bumps the version and pushes it to every device on that policy.
  - **`agent.policy.assign`**: args `{ deviceId, key }`. `standard` when the device has no policy yet, `destructive` otherwise.
- **API keys** (portal only):
  - **`apiKeys.create`**: args `{ name, scopes, expiresAt? }`. Returns `{ key }`, shown **once**.
  - **`apiKeys.list`** / **`apiKeys.revoke`**: args `{ keyId }`.
- **RPC token additions** (section 1):
  - `via: "portal"` (required for protective and destructive ops and for approvals).
  - `soleAdmin?: boolean`: MyMoonlit sets it to true only when the actor is `staff_owner` and no other active `staff_owner` or `staff_admin` exists.

MDM webhook (not part of the RPC): `POST /mdm/pubsub`. It accepts Google Pub/Sub push with a Google-signed OIDC token, whose audience is `AMAPI_PUBSUB_AUDIENCE` and whose email is `AMAPI_PUBSUB_SERVICE_ACCOUNT`.


## 5. Reference client (MyMoonlit side, Convex action)

```ts
import { SignJWT, importJWK } from "jose";

async function dmsCall(op: string, args: unknown, actor: { sub: string; name: string; role: string }) {
  const body = JSON.stringify({ op, args });
  const bh = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const key = await importJWK(JSON.parse(process.env.DMS_SIGNING_PRIVATE_JWK!), "ES256");
  const jwt = await new SignJWT({ name: actor.name, role: actor.role, bh })
    .setProtectedHeader({ alg: "ES256", kid: process.env.DMS_SIGNING_KID!, typ: "JWT" })
    .setIssuer("mymoonlit").setAudience("moonlitdms").setSubject(actor.sub)
    .setIssuedAt().setExpirationTime("60s").setJti(randomJti())
    .sign(key);
  const res = await fetch(`${process.env.DMS_URL}/api/v1/rpc`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body,
  });
  const json = await res.json();
  if (!json.ok) throw new ConvexError(json.error);
  return json.data;
}
```

## 6. Key setup (values never in git, chat or the brain)

- `scripts/gen-keypair.mjs` (in this repo) writes a P-256 keypair to two temporary files with mode 600 and prints **nothing secret**. The operator then:
  1. Runs `npx convex env set DMS_SIGNING_PRIVATE_JWK "$(cat priv.jwk)"` in MyMoonlit, and `npx convex env set MYMOONLIT_PUBLIC_JWK "$(cat pub.jwk)"` here. Add `--prod` for production.
  2. Deletes both files.
- **Rotation:** generate a new pair with a new `kid`. moonlitdms accepts `MYMOONLIT_PUBLIC_JWK` as either one JWK or a JWKS `{keys:[…]}`, so both keys are valid during the switch. Set the new private key in MyMoonlit, then remove the old public key.
- Dev, preview and prod each have their own keys. Prod keys are set by the founder or by an agent with the founder's OK, and are never printed.
