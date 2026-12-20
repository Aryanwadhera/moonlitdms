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
| `via` | `"portal"` (optional; required for protective and destructive ops and for approvals) |
| `soleAdmin` | boolean (optional; only `true` counts, see section 4) |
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
| `AGENT_REVOKED` | 401 (device endpoints `/agent/v1/*` only; `docs/AGENT.md` section 4) |
| `FORBIDDEN` | 403 |
| `BAD_REQUEST`, `VALIDATION` | 400 |
| `NOT_FOUND` | 404 |
| `CONFLICT` | 409 (duplicates: serial, asset tag, IMEI, ICCID, Passport id) |
| `RATE_LIMITED` | 429 (`/api/v1/ext` only: 120 requests per minute per key, with `Retry-After`) |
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
  - args: `{ status?, type?, purpose?, locationId?, assigneeSub?, clientId?, search?, includeRetired?, cursor?, limit? }`. `search` matches asset tag, serial, name, IMEI or phone number.
  - returns: `{ items: DeviceSummary[], cursor?: string }`
  - `DeviceSummary` fields:
    - `_id`, `assetTag`, `name`, `type`, `make?`, `model?`, `serial`, `status`, `purpose`, `location?: {_id,name}`, `assigneeName?`, `assigneeTeam?`, `clientId?`, `clientName?`, `warrantyEnd?`
    - `insurance?: { insurer, status, endDate? }` (active row only)
    - `dataPlan?: { provider, phoneNumber?, status }` (first active data plan)
    - `mdm?: { lastSeenAt?, policyCompliant?, batteryPct? }` (Phase 2)
- **`devices.get`**
  - args: `{ deviceId }`
  - returns `DeviceDetail`: every device field, plus `location?`, `insurance: Insurance[]` (newest first, `policyNumberLast4` only), `claims: Claim[]`, `connections: Connection[]` (`iccidLast4` only), `files: FileMeta[]`, `mdm?: Snapshot`, and `passport?`. It also returns `openHelpRequests` (number of open `help.*` requests from this device), `clientId?` and `clientName?` (the assigned MyMoonlit client), `supportPinSet` (boolean: the live agent has a device-specific support PIN; the hash is never returned), `exitCodeCount` (the device's location's store exit codes), and `awaitingReenrollUntil?` (epoch ms): set by an approved `reenroll`, it is the end of the 24-hour window in which a new agent may enroll for this device. It also returns `fullUnlock` (boolean, always present; true only while Full unlock is on, see `devices.setFullUnlock`).
- **`devices.create`**
  - args: device fields. **Required:** `name`, `type`, `serial`, `purpose`. Optional: `status` (default `in_stock`), `make`, `model`, `imei`, `imei2`, `wifiMac`, `ethernetMac`, `osName`, `locationId`, `assigneeSub`, `assigneeName`, `assigneeTeam`, `clientId`, `clientName`, `purposeNote`, the purchase and warranty fields, and `notes`.
  - **Client assignment.** `clientId` is a MyMoonlit client id (1 to 64 letters or digits, `/^[a-z0-9]+$/i`); `clientName` is its display snapshot (up to 120 characters) and needs a `clientId` (`VALIDATION` otherwise, also when an update would leave a name without an id). Team members keep using `assigneeSub`. `devices.update` clears them with `null` (clear both together). Audit `meta.fields` lists the field names only.
  - Generates `assetTag` (`ML-0001`, …). Returns `{ deviceId, assetTag }`.
  - Fails with `CONFLICT` if the serial or IMEI belongs to a non-retired device.
- **`devices.update`**
  - args: `{ deviceId, patch }`, using the same fields as create except `assetTag`. `null` clears a field.
- **`devices.setFullUnlock`** (agent >= 1.5.0, protective)
  - args: `{ deviceId, enabled, reason }`. **Portal only** (`actor.via === "portal"`, admin or owner; an API key gets `FORBIDDEN`, and the op is not in the `/api/v1/ext` allowlist). `reason` is required (up to 200 characters).
  - Enabling is `VALIDATION` unless the device `purpose` is `demo`. Disabling is always allowed.
  - Sets `devices.fullUnlock` and moves that device's policy version (the same per-device counter as the support PIN and the exit codes), so the tablet refetches `GET /agent/v1/policy`, which then carries `fullUnlock: true` (only while the flag is on **and** the purpose is `demo`; the key is omitted otherwise). Returns `{ ok: true, fullUnlock }`.
  - Audit `device.fullUnlock.set` with `meta { enabled, reason }`.
  - Changing the device `purpose` away from `demo` (through `devices.update`, portal or key) clears the flag in the same mutation, bumps the policy version and writes the same audit entry with `meta { enabled: false, reason: "purpose changed" }`.
  - With the flag on, only the device PIN opens Full unlock on the tablet (docs/AGENT.md section 7); store unlock codes keep opening the timed session. MyMoonlit shows the toggle on demo devices only and "Unlocked (full)" when `mdm.supportSession.full` is true.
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

- **`locations.list`**: args `{ includeArchived? }`. Each item includes `deviceCount`, `exitCodeCount` and `wifiNetworks: [{ id, ssid, security, hidden, hasPassword }]` (never a password).
- **`locations.get`**: args `{ locationId }`. Same shape as one `locations.list` item.
- **`locations.create`**: args `{ name, kind, address?, passportBusinessId?, passportLocationId?, notes? }`.
- **`locations.update`**: args `{ locationId, patch }`.
- **`locations.archive`**: args `{ locationId }`. Fails with `CONFLICT` if non-retired devices are still there.
- **`locations.exitCodes.list`**: args `{ locationId }`. Returns `[{ id, label, createdAt }]`, never salt or hash. (`locations.list` items carry only `exitCodeCount`.)
- **`locations.exitCodes.set`**: args `{ locationId, label, pin, phrase }`. **Protective**: portal only, admin; `phrase` must equal the location's name exactly. `label` is 1..40 characters; `pin` is `{ alg: "pbkdf2-sha256", iterations >= 100000, salt, hash }` (salt 16 bytes, hash 32 bytes, base64url without padding), computed by MyMoonlit; any other shape fails with `VALIDATION`. Adds a code, or replaces the one with the same label (case-insensitive, keeps its `id`). A 6th code fails with `CONFLICT`. Returns `{ id, replaced }`. Audit `location.exitCode.set` (label only).
- **`locations.exitCodes.remove`**: args `{ locationId, id, phrase }`. Protective, same rules. Audit `location.exitCode.remove`. Both set and remove bump the policy version of every non-retired agent device at the location.
- **`locations.wifi.set`**: args `{ locationId, id?, ssid, security: "open" | "wpa2" | "wpa3", hidden?, password? }`. **Protective-like**: portal only (`via: "portal"`, an API key gets `FORBIDDEN`), admin. Adds a network, or replaces the one with that `id` (`NOT_FOUND` for an unknown id). `ssid` is 1..32 characters and unique within the location (`CONFLICT`). `password` is 8..63 characters and required for `wpa2` / `wpa3`, except when replacing a secured network (by `id`) with no new password: the stored one is kept. An `open` network refuses a password (`VALIDATION`). Maximum 5 networks per location (`CONFLICT`). Passwords are stored **sealed** (like policy numbers) and no RPC returns them. Returns `{ id, replaced }`. Audit `location.wifi.set` with `meta { ssid, security, hidden, passwordChanged, replaced }` (never the password). Bumps the policy version of every non-retired agent device at the location, so tablets refetch.
- **`locations.wifi.remove`**: args `{ locationId, id }`. Same tier. Audit `location.wifi.remove` (`meta { ssid }`); bumps the policy version. Returns `{ ok: true }`.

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
- **`mdm.policies.update`**: args `{ key, body, reason, confirm: { assetTagOrKey: string } }` (`confirm.assetTagOrKey` is the policy key). It no longer patches anything directly: it is **portal only** and creates a destructive `policy_change` approval request (like `agent.policy.propose`) and returns `{ commandId, status: "awaiting_approval", approvalDeadline }`. A different admin approves it with `mdm.command.approve` (phrase = the policy key). Only on approval does moonlitdms patch the provider policy and bump the version (the command is `approved`, then `done`, or `failed` with the provider's error and no version change). Approval fails if the policy changed after the request. The pending list shows the policy key and the changed key names, never the body.
- **`mdm.enroll.create`**
  - args: `{ deviceId, policyKey, durationMinutes? }`, where `durationMinutes` is at most 60.
  - returns `{ qrPayload: string, expiresAt }`. The payload is **not stored**: the UI renders it once and then discards it.
- **`mdm.enroll.revoke`**: args `{ enrollmentId }`.
- **`mdm.snapshot.get`**: args `{ deviceId }`. Returns the snapshot row. Its `network` is `{ type, ssid?, rssi?, ip?, carrier?, signalLevel?, state?, weak? }`: `state` is `"online" | "no_internet" | "captive" | "offline"` and `weak` is true for a Wi-Fi signal of level 1 or less of 4 (both agent >= 1.4.1, optional; see docs/AGENT.md section 5). `devices.get` returns the same object as `mdm.network`.
- **`mdm.live.start`**: args `{ deviceId }`. **Safe tier** (any staff admin, portal or an API key with `commands:safe`). Sets the agent's `liveUntil = max(liveUntil, now + 10 min)` and returns `{ liveUntil }` (epoch ms). `CONFLICT` for a device without a live agent or a retired one. Audit `mdm.live.start`, at most once per 10 minutes per device. MyMoonlit calls it when a device page opens (and again about every 5 minutes while it stays open). Every `mdm.command.request` for a device also raises `liveUntil` to at least now + 3 min. While live, the agent polls `/agent/v1/commands` every 2 s and heartbeats every 10 s (docs/AGENT.md section 5).
- **`help.list`**: args `{ status?: "open" | "resolved", deviceId?, limit? }` (limit 1..100, default 50). Returns `{ items }`, newest first: `{ _id, _creationTime, deviceId, assetTag, locationName?, category: "device" | "app" | "network" | "other", message?, contactName?, contactPhone?, status, createdAt, resolvedAt?, resolvedBySub?, resolvedByName?, resolveNote? }`.
- **`help.resolve`**: args `{ id, note? }` (note up to 200 characters). Any staff admin. `CONFLICT` when already resolved. Audit `help.resolve` on the device timeline (`meta { category, hasNote }`).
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
    - Break-glass self-approval: only when the requester is `staff_owner`, the token carries `soleAdmin: true`, and `selfApproveReason` is given. There is no waiting period (founder decision 2026-12-17).
  - **`mdm.command.reject`**: args `{ commandId, reason }`.
  - **`mdm.command.cancel`**: args `{ commandId }`, for the requester or any admin. Allowed while the command is `awaiting_approval`, `approved`, `pending` or `received`; once the device reports `running`, it returns CONFLICT. A cancelled `received` command never runs, because the agent's `running` ack gets `cancelled` back and aborts.
  - **`mdm.command.list`**: args `{ deviceId?, status?, cursor? }`. Each row carries `label`, the same short human text the tablet shows (e.g. "Restart", "Open support mode").
  - **`mdm.approvals.pending`**: returns the destructive requests waiting for approval, with device, requester, reason and deadline.
  - The old `mdm.command.confirm` is **removed**. Approval replaces it.
  - **Precision (implementation).**
    - `request` returns `{ commandId, status: "pending" }` or `{ commandId, status: "awaiting_approval", approvalDeadline }`. An API key never types a phrase for `standard`.
    - `approve` returns `{ commandId, status: "approved" }` (an agent or provider will run it), or `"done"` for the server-completed `policy_change` (a proposal), `catalog_publish`, `reenroll` and `reset_unlock_pin`. An approved `mdm.policies.update` returns `"approved"` and becomes `done` (or `failed`) once the provider patch ran. A wrong phrase, wrong user or expired window does not consume the request.
    - The approver's phrase is the asset tag for a device command, the policy key for `agent.policy.propose`, and the package name for a catalog publish.
    - Statuses: `awaiting_approval`, `approved`, `pending`, `received`, `running`, `done`, `failed`, `expired`, `rejected`, `cancelled`. An unapproved request past its deadline reads as `expired` immediately. The rejection reason is returned as `rejectReason`.
    - `mdm.command.list` returns `{ items, cursor? }` (50 per page, newest first; `status` filters within the page). `mdm.approvals.pending` returns `{ items }`, each with `device?`, `approvalDeadline` and `selfApprovableAt`.
    - Commands also exist for `agent` devices only: `sync_now`, `refresh_telemetry`, `ring`, `show_message`, `locate`, `relock` (safe, no phrase, label "Lock now": ends any unlocked session, timed or full, and returns the tablet to Store Lock; a portal or an API key with `commands:safe` may send it), `restart_kiosk_app`, `support_session` (protective, portal only; `{ minutes: 5..240 }`), `install_app`, `update_app`, `release`, `uninstall_app`, `reenroll` and `reset_unlock_pin` (both completed by the server on approval, never delivered to the agent; see below). `install_app` / `update_app` take `{ appId, versionCode? }` (the catalog app id; without `versionCode` the stable release is used). `amapi` and `fake` accept `lock`, `reboot`, `start_lost_mode`, `stop_lost_mode`, `clear_app_data`, `wipe` only.
    - `clear_app_data` and `uninstall_app` take `params: { packageName: string }` (one package; `uninstall_app` refuses the agent's own package).
    - **`reenroll`** (destructive, `agent` devices, phrase `REENROLL <assetTag>`, params none) is the only way to replace a live agent. On approval the server revokes the current agent (it then gets `AGENT_REVOKED`) and sets `awaitingReenrollUntil` on the device for 24 hours; a valid enroll token may bind a new agent during that window only. The command ends as `done` at once. A device whose window closed without a new agent can be given another `reenroll` request.
    - **`reset_unlock_pin`** (destructive, `agent` devices, phrase `RESET_UNLOCK_PIN <assetTag>`): `params: { pin: { alg: "pbkdf2-sha256", iterations: 210000, salt, hash } }`, with `salt` 16 bytes and `hash` 32 bytes, both base64url without padding. **MyMoonlit computes it** (PBKDF2-SHA256, 210000 iterations); a plaintext PIN is never sent and anything else is `VALIDATION`. On approval the server stores it as that device's `supportPin`, bumps that device's policy version (so the agent refetches) and ends the command as `done`. The hash is dropped from the command; lists show `params: { pinSet: true }`.
    - `wipe` params: `{ afterStatus: "retired" | "in_stock", storeClosedOrLost?, wipeExternal? }`.
- **Agent enrollment and catalog** (provider `agent`):
  - **`agent.enroll.create`**
    - args: `{ deviceId?, purpose?, policyKey?, supportPin?, phrase? }` (`policyKey` defaults to `moonlit-demo-agent-v1` when `purpose` is `demo`, else to `passport-kiosk-agent-v1`; `purpose` defaults to `passport_kiosk`).
    - **Tier `standard`, portal only** (`via: "portal"`, else `FORBIDDEN`): a token can bind a device. When `deviceId` is given, `phrase` must equal the asset tag (`VALIDATION` otherwise). A token for an asset that already has a live agent still cannot replace it (see `reenroll`).
    - `supportPin` is the device's initial support PIN, `{ alg, iterations, salt, hash }` as for `reset_unlock_pin`. Without it the device's support exit is disabled.
    - returns `{ enrollmentId, qrPayload, adbSteps, expiresAt }`. `qrPayload` is a JSON string (docs/AGENT.md section 3). Shown once and never stored; only a hash of the token is kept. `VALIDATION` when no stable agent release exists.
  - **`agent.enroll.revoke`**: args `{ enrollmentId }`.
  - **`agent.staffCode.get`**: args `{}`. Returns `{ set: false }` or `{ set: true, updatedAt, updatedBySub }`. Never the hash.
  - **`agent.staffCode.set`**: args `{ pin, phrase }`. **Protective**: portal only, admin; `phrase` must be `"staff code"` (case-insensitive). `pin` has the exit-code shape (`{ alg: "pbkdf2-sha256", iterations >= 100000, salt, hash }`, computed by MyMoonlit). One **Moonlit staff code** for every tablet: it reaches each agent as `supportPins` entry `{ id: "staff", label: "Moonlit staff", role: "staff", ... }` and bumps every live agent's policy version. Agent >= 1.7.0: a staff code (or the device PIN) opens the Android OS from the agent's own screens; store exit codes (role `"store"`) only return the tablet to the Moonlit drawer. Returns `{ ok, replaced }`. Audit `agent.staffCode.set` (no hash).
  - **`agent.catalog.list`**: returns `{ items, pendingPackages }`. `items` are apps (an app row exists only once a version was activated), with their versions. `pendingPackages` are versions of packages that have no app yet, grouped by `packageName`.
  - **`agent.catalog.createUpload`**
    - args: `{ packageName, versionCode, versionName, sha256, signingCertSha256, isAgent? }`. `sha256` and `signingCertSha256` are accepted as 64 hex or 43 base64url characters and are stored as lowercase hex.
    - returns `{ uploadId, uploadUrl, expiresAt, maxBytes }`. `uploadUrl` is a Convex storage upload URL (POST the raw APK; the response carries `storageId`). `finalize` rejects files over 100 MB.
  - **`agent.catalog.finalize`**
    - args: `{ uploadId, storageId }`
    - The server re-hashes the stored blob. It rejects the APK on a SHA-256 mismatch, a file that is not a zip, or when the signing cert differs from that package's earlier versions (`CONFLICT`; the blob is deleted). The cert is the declared value: the APK is not parsed.
    - Returns `{ versionId, appId?, status: "active" }`, or for a new package or an agent cert change `{ ..., status: "pending_approval", commandId, approvalDeadline }` (portal only; approve with the package name). New versions start on channel `test`. `appId` is absent while the package has no app row.
    - **The `agentApps` row is created only on approval** (activation). An upload needs approval when the package has no ACTIVE version (so a second upload of a package that is still pending also waits) or when, for the agent, the declared cert differs from the active versions' cert. A normal package with a different cert is `CONFLICT`. Rejecting, cancelling or expiring the only pending version leaves no app row.
  - **`agent.catalog.setRelease`**: args `{ appId?, packageName?, versionCode, channel: "stable" | "test" }` (one of `appId` / `packageName`). A version that is waiting for approval is `CONFLICT`; `install_app` / `update_app` only see active versions.
  - Uploading, finalizing and releasing a **new version of an app that has an active version** is `standard`. **Adding a new package**, or changing the agent's own signing cert, is `destructive`, so it goes through approval.
- **Policies** (agent):
  - **`agent.policy.list`** / **`agent.policy.get`**: args `{ key }`.
  - **`agent.policy.propose`**: args `{ key, body, reason }`. Creates a destructive `policy_change` request that waits for approval (portal only). Approving it bumps the version; every device on that policy sees the new `policyVersion` on its next heartbeat. Unknown top-level body fields are refused, and so is `adminUnlockPinHash`: the support PIN is per device, not part of a policy. `kiosk.fallbackUrl` is deprecated (ignored by agent >= 1.1.0, not in new seeds) but still accepted: it must be `https` with a host in `AGENT_KIOSK_URL_HOSTS` (comma-separated, default `app.passportos.co`), else `VALIDATION`. `agent.policy.list` / `get` never return a PIN. A new key is allowed (version 1 on approval). Two policies are seeded: `passport-kiosk-agent-v1` (Store Lock) and `moonlit-demo-agent-v1` ("Demo (open)"); the body fields `apps` and `moonlitWallpaper` are described in `docs/AGENT.md` section 7. The one-time internal mutation `agent/migrations:addLockdownFields` adds `apps` and `moonlitWallpaper` to an already-seeded store policy and bumps its version (audit `agent.policy.migrate`, actor `system`).
  - **`agent.policy.assign`**: args `{ deviceId, key }`. `standard` (returns `{ status: "done" }`) only while the device is **fresh**, decided on the server: no policy was ever assigned to it **and** its agent registered less than 30 minutes ago (what the device reports, such as `policyVersionApplied`, plays no part). Otherwise `destructive` (returns `awaiting_approval`; the approver types the asset tag).
- **API keys** (portal only):
  - **`apiKeys.create`**: args `{ name, scopes, expiresAt? }`. Returns `{ key }`, shown **once**.
  - **`apiKeys.list`** / **`apiKeys.revoke`**: args `{ keyId }`. `create` and `revoke` need `via: "portal"`. A key is `mdk_<8 hex>_<43 base64url>`.
  - Automation uses `POST /api/v1/ext` with `Authorization: Bearer mdk_...` and `{ op, args }` (allowlist in `docs/AGENT.md` section 6; `agent.command.issue` takes `{ deviceId, type, params?, reason? }`). Denied ops are `FORBIDDEN`.
  - **Field limits (`inventory:write`).** `devices.update` through a key may patch only: `name`, `make`, `model`, `locationId`, `assigneeSub`, `assigneeName`, `assigneeTeam`, `purpose`, `clientId`, `clientName`, `purposeNote`, `notes`, `purchaseDate`, `vendor`, `priceCents`, `currency`, `orderRef`, `warrantyEnd`, `warrantyProvider`, `warrantyNotes`. Any other field (`status`, `serial`, `imei`, `imei2`, `wifiMac`, `ethernetMac`, `type`, `osName`, any `mdm*` or `passport*`) is `FORBIDDEN` and nothing is applied. `devices.create` through a key always creates the device with `status: "in_stock"` (a given status is overridden) and refuses `mdm*` / `passport*` fields with `FORBIDDEN`. Portal calls are not limited.
- **RPC token additions** (section 1):
  - `via: "portal"` (required for protective and destructive ops and for approvals).
  - `soleAdmin?: boolean`: MyMoonlit sets it to true only when the actor is `staff_owner` and no other active `staff_owner` or `staff_admin` exists.

Device endpoints (`/agent/v1/*`) are not RPC: they are specified in `docs/AGENT.md` sections 4 and 5 (including `POST /agent/v1/help`, the tablet's "Contact Moonlit" request, and `GET /agent/v1/device-info`, the read-only, device-authenticated summary of the tablet's own record that agent >= 1.3.0 shows while unlocked: last-4 values only, no money, notes or files). Precision: `serverTime` is in every response, errors included; the app catalog route returns `sha256` and `signingCertSha256` as lowercase hex; a GET's `bh` is the hash of the empty string (an empty `bh` is also accepted).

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
