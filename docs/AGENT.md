# Moonlit Agent: device app, control model and protocol (v1)

Decided 2026-12-17 by the planning thread, which the founder authorized to make the call ("I recommend admin").
This document is binding for three workstreams: the Android app (`android/`), the moonlitdms backend (`convex/agent/**` and the approvals code), and the MyMoonlit UI.

## 1. What the app is

- **Moonlit Agent**, package `company.moonlit.agent`, written in Kotlin with no Google Play Services dependency. The minimum is Android 9 (API 28); it targets the current stable SDK.
- It is the **device owner (DPC)** on every Moonlit tablet, so it does not depend on Google's AMAPI quota. It is "auto-installed" because provisioning installs it: the QR code downloads it during factory setup.
- What it does:
  - runs and locks the kiosk app;
  - applies restrictions;
  - silently installs and updates approved apps (such as Passport Counter) from the Moonlit catalog;
  - executes commands;
  - reports telemetry.
- If AMAPI is approved later, the same app can run as a companion instead; for that mode, see section 9. A device has exactly one owner: either Moonlit Agent or Google's Android Device Policy.
- In MyMoonlit the provider is `agent`, chosen per device through `devices.mdmProvider = "agent"`. It sits alongside `fake` and `amapi`.

## 2. Roles and the approval rule

Roles come from MyMoonlit (`STAFF_ROLES`): `staff_owner` (master), `staff_admin`, and `staff`. Plain `staff` have no device access at all.

| Tier | Commands | Who | Where | Extra step |
|---|---|---|---|---|
| `safe` | `sync_now`, `refresh_telemetry`, `ring`, `show_message`, `locate`, `relock` | admin or owner | portal, or an API key with scope `commands:safe` | none |
| `standard` | `reboot`, `restart_kiosk_app`, `install_app` / `update_app` (**catalog apps only**), `agent.enroll.create` (**portal only**; for a specific asset the admin types the asset tag), `agent.policy.assign` while the device is fresh (section 7) | admin or owner | portal, or an API key with scope `commands:standard` (commands only) | portal: typed asset tag |
| `protective` | `lock`, `start_lost_mode`, `stop_lost_mode`, `support_session` (agent only), `devices.setFullUnlock` (portal RPC, demo devices) | admin or owner | **portal only** | typed asset tag and a reason. There is no second person, because these are emergency actions and reversible. |
| `destructive` | `wipe`, `release` (remove device owner / unenroll), `clear_app_data`, `uninstall_app`, `policy_change` (also covers exiting the kiosk, changing the kiosk app, loosening restrictions, and `mdm.policies.update` for the AMAPI policy), `reset_unlock_pin`, **`reenroll`** | requested by an admin or owner | **portal only** | **approval by a different admin or owner** within 60 minutes. The requester types `WIPE <assetTag>` or `<COMMAND> <assetTag>`, and the approver types the asset tag. |

**Owner self-approval (break-glass).** An owner's destructive request may be self-approved only when MyMoonlit attests that no other active admin exists (`soleAdmin: true` in the signed request). Even then:
- it is available immediately (founder decision 2026-12-17: the earlier 15-minute hold was removed);
- the owner must type a second reason;
- the audit entry is `approval.self`.

This keeps things working while the founder is the only admin, and disappears automatically once a second admin exists.

**Enforcement is server-side in moonlitdms**, not only in the UI:
- RPC tokens from MyMoonlit carry `via: "portal"`.
- The API-key route (section 6) rejects `protective` and `destructive` ops outright.
- Approval checks `approver.sub != requester.sub` (except for break-glass) and requires the approver's role to be `staff_owner` or `staff_admin`.
- Each command executes only from the `approved` state. The wipe guard from `docs/MDM.md` still applies.
- **Replacing a live agent (`reenroll`).** `register` refuses (CONFLICT) to bind any device that already has a non-revoked agent, whatever its `lastSeenAt` and however long ago it registered, whether the token names the asset or the serial matches. The only way to replace it is the destructive, server-side command `reenroll` (phrase `REENROLL <assetTag>`, a second admin approves). On approval the server revokes the current agent (its next call gets `AGENT_REVOKED`), marks the device `awaitingReenroll` for **24 hours**, and ends the command `done`. The agent never receives `reenroll`. During the window a register with a valid token may bind; outside it, register is CONFLICT (request another `reenroll`).
- **Server-side commands.** `reenroll` and `reset_unlock_pin` are completed by moonlitdms when they are approved. They are never delivered to the agent.

## 3. Provisioning (how a tablet gets the agent)

**A. QR provisioning (primary).**
1. Factory reset the tablet.
2. On the welcome screen, tap 6 times to open the QR reader, and scan the QR that MyMoonlit shows from `agent.enroll.create`.
3. The QR payload (Android's standard DPC provisioning JSON) contains:
   - `android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME`: `company.moonlit.agent/.admin.MoonlitAdminReceiver`
   - `…PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION`: the HTTPS URL of the current agent APK, from the moonlitdms catalog
   - `…PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM`: the base64url SHA-256 of the agent's signing certificate
   - `…PROVISIONING_SKIP_ENCRYPTION`: false
   - `…PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED`: true
   - `…PROVISIONING_ADMIN_EXTRAS_BUNDLE`: `{ "dmsUrl": "...", "enrollToken": "<one-time>" }`
4. Wi-Fi is entered on the device. No Wi-Fi passwords are stored.

**B. Fallback, over ADB.** On a freshly reset device with no accounts, run `adb install agent.apk`, then `adb shell dpm set-device-owner company.moonlit.agent/.admin.MoonlitAdminReceiver`. Then open the agent and scan the same QR. It reads `dmsUrl` and `enrollToken` from the JSON.

**Risk:** Google Play Protect may warn about or block a sideloaded DPC (Headwind MDM reports blocks of custom builds since 2026). This is unverified for our app. Test it first on one spare tablet. Mitigation: register the app in a Google Play Console (a one-time $25 developer account) for Play Protect verification. That is a founder decision.

**Enroll tokens** are created by `agent.enroll.create` in the portal (admin). They are 32 random bytes, valid for **1 hour** and **one use**. Only their SHA-256 is stored, and the QR is shown once. `agent.enroll.create` is `standard` tier and portal only: with a `deviceId` the admin types the asset tag, and an optional `supportPin` (section 7) sets the device's initial support PIN. A token never replaces a live agent (section 2, `reenroll`).

## 4. Device identity and request signing

- On first run, the agent creates an **ES256 key pair in Android Keystore** (non-exportable, StrongBox when available).
- **Register:** `POST /agent/v1/register` (no auth header; the enroll token is the credential), with body:
  ```json
  { "enrollToken": "...", "publicKeyJwk": {...}, "agentVersion": "1.0.0 (1)",
    "hardware": { "serial": "...", "imei": "...", "imei2": "...", "wifiMac": "...", "brand": "...", "manufacturer": "...", "model": "...",
                  "androidVersion": "14", "sdk": 34, "securityPatch": "2026-11-01" } }
  ```
  It returns `{ agentDeviceId, deviceId, assetTag, pollSeconds, heartbeatSeconds }`, or CONFLICT when the device already has a live agent (section 2).
- **Binding rules** (the same spirit as MDM binding):
  - When the token was created for an asset, the device binds to that asset. A hardware serial that differs from the asset's serial is recorded as `identityMismatch`, never overwritten.
  - When the token has no asset, the device is matched by `serialNorm`.
  - When nothing matches, a new device is created with status `deployed`, purpose from the token (default `passport_kiosk`), name `"<model> <serial-last4>"`, and audit `agent.autocreate`.
  - A serial that already belongs to another non-retired device gives CONFLICT, and the device goes to the unmatched queue.
- **Every later call** carries `Authorization: Agent <jwt>`, an ES256 token signed by the device key, with these claims:
  - `iss` = agentDeviceId
  - `aud` = `"moonlitdms-agent"`
  - `iat`, and `exp`, where `exp - iat` is at most 60 seconds
  - `jti` (single use, stored in `requestNonces`)
  - `bh` = base64url SHA-256 of the raw body (the empty string for GET)
- The server verifies with the stored public key.
  - A **revoked, released or retired** agent gets 401 `{ "ok": false, "error": { "code": "AGENT_REVOKED", "message": "..." }, "serverTime": ... }`, and the app then shows "This device is not managed" and stops. Only a request with a valid signature over its body learns this.
  - **Every other** authentication failure (unknown id, bad signature, wrong audience, replayed `jti`, stale token, body-hash mismatch) is 401 `UNAUTHENTICATED`. The agent must **not** treat it as revoked (a clock problem looks like this).
- **Clock skew:** 120 seconds of leeway (tablets drift). The server returns `serverTime` in every response, and the agent corrects its offset.

## 5. Agent endpoints (HTTP routes, all `no-store`, all JSON, no CORS)

- **`POST /agent/v1/heartbeat`**, every `heartbeatSeconds` (default 60):
  - body: `{ telemetry }` (below)
  - returns `{ serverTime, policyVersion, kioskAppVersionCode?, liveUntil?, commands: Command[] }`. `liveUntil` (epoch ms) is present only while live mode is on (see below). `kioskAppVersionCode` is the versionCode of the **stable** active catalog version of the policy's `kiosk.package` (omitted when there is none), so the agent notices a new stable release without a policy change.
- **`GET /agent/v1/commands`**, every `pollSeconds` (default 15), but only while the screen is on or charging; otherwise it follows the heartbeat. Returns `{ serverTime, liveUntil?, commands: Command[] }`, holding only `approved` / `pending` commands for this device. `liveUntil` is present only while it is in the future.
  - **Live mode (agent >= 1.4.0).** `agentDevices.liveUntil` is set by the RPC `mdm.live.start` (now + 10 min, never shortened; MyMoonlit calls it when a device page opens) and by every command request for the device (at least now + 3 min). While `liveUntil > serverTime` the agent **polls `/agent/v1/commands` every 2 seconds and heartbeats every 10 seconds** (regardless of the screen state), then returns to `pollSeconds` / `heartbeatSeconds`. `mdm.live.start` is audited at most once per 10 minutes per device.
  - `Command` = `{ id, type, label, params, requestedByName?, issuedAt, expiresAt }`. `label` is short human text for the command ("Restart", "Lock", "Install Passport OS 1.2" for installs, from the catalog app's package and `versionName`). `requestedByName` is the requester's display name and is omitted for system-issued commands.
- **`POST /agent/v1/commands/ack`**:
  - body: `{ id, status: "received" | "running" | "done" | "failed", result?, error? }`
  - Idempotent: a `done` command never runs twice, and the agent stores the ids it has executed.
  - **The response always carries the command's current server `status`:** `{ id, status, serverTime }`. The agent must abort (not start, or stop) when `status` is `cancelled` or `expired`; `done` / `failed` mean the server already settled it. A stored `approved` / `pending` command that is past its delivery deadline reads as `expired` at once, before the cron persists it. A stale ack changes nothing and just returns the status. An ack for a command that is `awaiting_approval` is CONFLICT.
- **`GET /agent/v1/policy`** returns `{ version, policy, supportPins, supportPin?, wifiNetworks, support?, kioskApp?, device?, fullUnlock?, serverTime }`, where `policy` is described in section 7.
  - `wifiNetworks` = `[{ ssid, security: "open" | "wpa2" | "wpa3", hidden, password? }]`: the Wi-Fi of the device's current location (section 7), `[]` when none. `password` is opened from its seal for this response only (TLS, device-signed request) and is absent for `open` networks. It is never logged or audited, and no RPC returns it. A secured network whose seal cannot be opened is left out rather than failing the policy.
  - `device` = `{ id, assetTag, serial }` (agent >= 1.4.1): the MyMoonlit device id (`devices._id`), asset tag and serial of the calling agent's own device. The agent uses it for the kiosk app's managed config ("Integration with the kiosk app", section 7). The serial is the same one `/device-info` already returns to the tablet. Omitted only if the device row is gone.
  - `fullUnlock` (agent >= 1.5.0) is `true` only when the device's `fullUnlock` flag is on **and** its purpose is `demo`; otherwise the key is omitted. The flag is set by the portal RPC `devices.setFullUnlock` (docs/API.md section 3), which also moves this device's policy version so the tablet refetches. See "Full unlock" in section 7.
  - `support` = `{ email?, phone? }` from the optional env `DMS_SUPPORT_EMAIL` / `DMS_SUPPORT_PHONE`, shown on the tablet's "Contact Moonlit" screen. The key is omitted when neither is set. `supportPins` is `[{ id, label, alg, iterations, salt, hash }]`: this device's own PIN (`id: "device"`, `label: "Device PIN"`, omitted when none is set) followed by the exit codes of the device's current location (section 7). It is `[]` when there are none, which disables the support exit. `supportPin` (the device PIN alone) is still returned for agent < 1.2.
  - `kioskApp` = `{ appId, packageName, versionCode, versionName }` is the **stable** active catalog version of `kiosk.package` (omitted when there is none). Releasing a new stable version needs no policy change and no approval (a new package still goes through `catalog_publish`). `kiosk.fallbackUrl` is **deprecated**: still accepted and validated, but ignored by agent >= 1.1.0; new seeds do not include it.
  - `version` is the policy version plus a per-device counter that moves when the device's support PIN is reset, when its location's exit codes change, or when the device moves to another location, when its location's Wi-Fi networks change, so it changes whenever the policy **or** any accepted PIN changes. The heartbeat's `policyVersion` is the same number; the agent refetches whenever it differs from what it applied.
- **`GET /agent/v1/device-info`** (agent >= 1.3.0, shown on the tablet only while it is unlocked) returns the calling agent's own device and nothing else: `{ serverTime, device, location?, assignment, purchase, warranty, insurance?, dataPlans, passport? }`. Auth, `jti` replay check and `AGENT_REVOKED` are exactly as for `/policy`.
  - `device` = `{ assetTag, name, type, make?, model?, serial, imeiLast4?, status, purpose }`; `location` = `{ name, address? }` (omitted when the device has no location); `assignment` = `{ assigneeName?, assigneeTeam?, clientName? }` (`clientName` is the assigned MyMoonlit client's display name); `purchase` = `{ purchaseDate?, vendor? }`; `warranty` = `{ warrantyEnd?, warrantyProvider? }`; `passport` = `{ label }` (omitted when unset). Dates are epoch ms.
  - `insurance` (the **active** row only, omitted when none) = `{ insurer, coverageType?, startDate, endDate?, status, policyNumberLast4?, brokerContact?, openClaims }`, where `openClaims` counts claims in `draft`, `filed` or `approved`.
  - `dataPlans` = the **active** connections of kind `data_plan`, `[{ provider, label?, planName?, phoneNumber?, dataAllowance?, renewalDate?, status, iccidLast4? }]` (`[]` when none).
  - **Never returned:** full policy numbers, ICCIDs or IMEIs, any money field (price, premium, limits, deductible, monthly cost), notes, files, `accountRef`, or anything sealed.
  - Audit: `agent.deviceInfo.view` (actor: the agent, on the device timeline), at most once per 10 minutes per device (`agentDevices.deviceInfoViewedAt`); `meta` holds section names only.
- **`POST /agent/v1/help`** (agent >= 1.4.0, "Contact Moonlit"). Same device JWT auth, `jti` replay check and `AGENT_REVOKED` as `/policy`.
  - body: `{ category: "device" | "app" | "network" | "other", message?: string (<= 500), contactName?: string (<= 80), contactPhone?: string (<= 40) }`. Anything else is `VALIDATION` (text is trimmed; empty strings are dropped).
  - returns `{ id, serverTime }`. Rate limit: **5 per device per rolling hour**, then `RATE_LIMITED` (429).
  - Stored in `deviceHelpRequests` (`status: "open"`); MyMoonlit lists them with `help.list` and closes them with `help.resolve` (docs/API.md section 4). Audit `agent.help.request` (actor: the agent, on the device timeline; `meta { category }` only, never the text or contact details).
- **`GET /agent/v1/apps/{appId}/{versionCode}`** returns `{ url, sha256, versionCode, packageName, signingCertSha256 }`.
  - The agent downloads the APK and **verifies the SHA-256 and the signing cert** before a silent install with PackageInstaller. It refuses any package not in the catalog.
- **Telemetry** (all optional; the agent sends what it can):
  - **Power:** `battery { pct, charging, plugged, health, tempC }`
  - **Storage and memory:** `storage { freeBytes, totalBytes }`, `memory { availBytes, totalBytes }`
  - **System:** `os { androidVersion, sdk, securityPatch, buildId }`, `uptimeMs`, `bootAt`
  - **Network:** `network { type: wifi|cellular|ethernet|none, ssid?, rssi?, ip?, carrier?, signalLevel?, state?, weak? }`. `state` (agent >= 1.4.1) is `"online"` (default network validated), `"no_internet"` (connected, not validated), `"captive"` (`NET_CAPABILITY_CAPTIVE_PORTAL`, takes precedence over `no_internet`) or `"offline"` (no network), from the agent's NetworkMonitor rules. `weak` (agent >= 1.4.1, Wi-Fi only) is true when the Wi-Fi signal level is 1 or less of 4. Both are optional and tolerant: an unknown `state` or a non-boolean `weak` is dropped and the rest of `network` is kept. They are stored on `mdmSnapshots.network` and come back wherever the snapshot's network does (`devices.get` -> `mdm.network`, `mdm.snapshot.get` -> `network`).
  - **SIMs:** `sims [{ slot, iccid?, carrier?, phoneNumber? }]`. ICCIDs are used **only** to match data plans and are stored sealed.
  - **Kiosk:** `kiosk { package, inLockTask, foreground, lastForegroundAt }`
  - **Apps:** `apps [{ package, versionName, versionCode }]`: the installed versionName and versionCode of the kiosk package and of every catalog package the agent resolved or installed (agent >= 1.2.1; earlier agents sent an empty list until something was installed through the catalog)
  - **Install:** `install { package, versionCode?, state: "downloading" | "verifying" | "installing" | "needs_user_action" | "installed" | "failed", pct?, code?, message?, at }` (agent >= 1.2.1). Sent on every heartbeat while an install is pending and once after it ends. `message` is PackageInstaller's `EXTRA_STATUS_MESSAGE`, at most 200 characters; `code` is short (`install_timeout`, `INSTALL_<status>`, `SHA256_MISMATCH`, ...); `at` changes only when the state changes. Optional and tolerant: anything malformed is dropped. It is stored on the snapshot as `mdmSnapshots.install` (the latest report stays until the next one). When the state is `failed` or `needs_user_action`, the audit entry `agent.install.<state>` is written once per `at` (actor: the agent, on the device timeline) with meta `{ package, versionCode?, code? }`; the status message is never audited.
  - **Screen:** `screenOn`
  - **Support session:** `supportSession { startedAt, until, by: "pin" | "remote", codeId?, codeLabel?, full? }` while the support screen is open, stored on the snapshot (`codeId` and `codeLabel` say which PIN opened it, only with `by: "pin"`). A new `startedAt` with `by: "pin"` writes the audit entry `agent.support.pin` (actor: the agent) once, on the device timeline, with meta `{ codeLabel, minutes }` (plus `startedAt` and `until`). **Full unlock** (agent >= 1.5.0) sends `full: true` (with `by: "pin"`, `codeId: "device"`, and `until` equal to `startedAt`, since there is no timer) on **every** heartbeat while it lasts; a new `startedAt` with `full: true` writes the audit entry `agent.support.full` once (actor: the agent, on the device timeline, `meta { startedAt }`) **instead of** `agent.support.pin`. `full` is stored on the snapshot's `supportSession`.
  - **Location:** `location { lat, lng, accuracyM, at }`, only when the policy has `reportLocation: true`. The default is false, and `locate` asks for a one-off fix.
  - **Agent:** `agentVersion`, `policyVersionApplied`, `errors [{ code, at }]`
- These fill `mdmSnapshots`, with `provider = "agent"`. **"Kiosk app running" becomes a real signal here**: `inLockTask && foreground` within the last 3 minutes.

## 6. API keys (automation, never destructive)

- Admins create keys in the portal through the RPC ops `apiKeys.create`, `apiKeys.list` and `apiKeys.revoke`.
- Each key has a `name` and `scopes ⊆ { devices:read, telemetry:read, inventory:write, commands:safe, commands:standard }`, and optionally `expiresAt`.
- A key looks like `mdk_<prefix>_<secret>`. The secret is shown **once**. Only `prefix` and an HMAC of the secret are stored (key: `DMS_APIKEY_HMAC_KEY`).
- **Route:** `POST /api/v1/ext` with header `Authorization: Bearer mdk_…` and body `{ op, args }`.
  - Allowed ops: `devices.list`, `devices.get`, `reports.*`, `mdm.snapshot.get`, `mdm.live.start` (`commands:safe`), `agent.command.issue` (safe and standard tiers only, by scope), and `devices.create` / `devices.update` (`inventory:write`).
  - **`inventory:write` is field-limited.** `devices.update` may patch only `name`, `make`, `model`, `locationId`, `assigneeSub`, `assigneeName`, `assigneeTeam`, `clientId`, `clientName`, `purpose`, `purposeNote`, `notes` and the purchase and warranty fields (`purchaseDate`, `vendor`, `priceCents`, `currency`, `orderRef`, `warrantyEnd`, `warrantyProvider`, `warrantyNotes`). `status`, `serial`, `imei`, `imei2`, `wifiMac`, `ethernetMac`, `type`, `osName` and any `mdm*` or `passport*` field give `FORBIDDEN` (the whole call is refused). `devices.create` always sets `status: "in_stock"`.
  - Insurance reveals, ICCID reveals, files, approvals, and protective or destructive commands are **never** available through a key.
- The key's `lastUsedAt` is recorded, along with a rate limit of 120 requests per minute per key. Every call is audited with actor `apikey:<prefix>`.

## 7. Policy (owned by moonlitdms, applied by the agent)

```json
{
  "kiosk": { "mode": "single_app", "package": "co.passportos.counter" },
  "requiredApps": [{ "appId": "...", "minVersionCode": 12 }],
  "restrictions": ["no_factory_reset", "no_safe_boot", "no_usb_file_transfer", "no_add_user", "no_debugging",
                   "no_install_unknown_sources", "no_config_date_time"],
  "keyguardDisabled": true, "statusBarDisabled": true, "stayOnWhilePluggedIn": true,
  "systemUpdate": { "type": "windowed", "startMinutes": 120, "endMinutes": 300 },
  "reportLocation": false, "heartbeatSeconds": 60, "pollSeconds": 15,
  "apps": { "mode": "allowlist", "allow": [], "removeUnlisted": true },
  "moonlitWallpaper": true
}
```

**New fields (agent >= 1.4.0).**
- `apps: { mode: "allowlist" | "open", allow?: string[] (<= 100 package names, each `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$`), removeUnlisted?: boolean }`. With `allowlist`, every launchable package not in `allow` plus the catalog packages, the agent, the kiosk package, Settings and the current keyboard is **suspended** (`setPackagesSuspended`, not hidden, so Google Play services and WebView keep auto-updating); `removeUnlisted` also silently uninstalls non-system third-party apps. `open` leaves apps alone. Unknown keys inside `apps` are refused.
- `moonlitWallpaper: boolean`: the agent sets the Moonlit wallpaper on the home and lock screens.
- Two seeded policies. **`passport-kiosk-agent-v1`** is **Store Lock** (the body above, `apps` allowlist with `allow: []` and `removeUnlisted: true`, wallpaper on). **`moonlit-demo-agent-v1`** ("Demo (open)") has no `kiosk`: `{ apps: { mode: "open" }, moonlitWallpaper: true, statusBarDisabled: false, keyguardDisabled: true, stayOnWhilePluggedIn: true, restrictions: ["no_factory_reset", "no_add_user", "no_install_unknown_sources"], heartbeatSeconds: 60, pollSeconds: 15 }`; the agent home is the app grid. A third seed, **`passport-demo-lock-v1`** ("Store Lock (Preview)"), is identical to the store policy seed except `kiosk.package = "co.passportos.counter.demo"` (the Passport demo build); it is seeded idempotently with the others and is assigned to the founder's demo unit with `agent.policy.assign`. Seeds only affect new installs; the already-seeded store policy gets the two new keys from the one-time internal mutation `agent/migrations:addLockdownFields` (audit `agent.policy.migrate`, actor `system`), run once by the founder.
- **Which policy a device gets.** `agent.enroll.create` defaults `policyKey` to the demo policy when `purpose` is `demo`. On register, a device whose `purpose` is `demo` and that has no policy yet gets `moonlit-demo-agent-v1`; every other device keeps the enrollment's policy (default `passport-kiosk-agent-v1`).

**Naming.** The lock is called **Store Lock** (Android lock task mode). Leaving it uses an **unlock code**: a per-location store code (up to 5, set in MyMoonlit) or the per-device Moonlit PIN. The tablet UI says "Unlock", not "Exit kiosk" (the API and `exit code` terms below are unchanged).

**Store Wi-Fi.** Each location can hold up to 5 networks (`deviceLocations.wifiNetworks[]`: `id`, `ssid` 1..32, `security`, `hidden`, sealed `password`), set in MyMoonlit with `locations.wifi.set` / `locations.wifi.remove` (portal only, admin; docs/API.md section 3). They reach a tablet only in its `/policy` response as `wifiNetworks` (section 5); the agent adds them with `WifiManager` as device owner. Changing them bumps the policy version of the location's tablets.

The policy body carries **no PIN** (`adminUnlockPinHash` is gone: it is refused on propose and stripped on read). `kiosk.fallbackUrl` is **deprecated and ignored by the agent** (v1.1.0 has no WebView; the kiosk is always the native Passport OS app).

**Exit codes.** `GET /agent/v1/policy` returns `supportPins: [{ id, label, alg: "pbkdf2-sha256", iterations: >= 100000, salt: "<b64url, 16 bytes>", hash: "<b64url, 32 bytes>" }]`, PBKDF2-HMAC-SHA256 over the code, computed by MyMoonlit (a plaintext code never reaches moonlitdms or the logs). It holds the device PIN (id `device`, set first by `agent.enroll.create` and changed by the destructive `reset_unlock_pin` command, section 8) and the store's exit codes. If `supportPins` is absent the agent falls back to the legacy single `supportPin` (same shape, treated as id `device`, label "Device PIN"). The agent checks a typed code against every entry; unknown `alg` or fewer than 100000 iterations is refused. No valid entry means the exit is disabled and the tablet says "No exit code set for this tablet. Ask your Moonlit admin to add a store exit code in MyMoonlit."

- **Applying it.** The agent uses DevicePolicyManager to set the lock-task packages, start lock task, and apply each user restriction. It also sets the keyguard and status bar, the system update policy, the HOME activity as a persistent preferred activity, and grants the kiosk app's runtime permissions.
- **The kiosk.** The agent's own HOME activity launches the kiosk app (`co.passportos.counter`, a separate native app) in lock task and relaunches it if it exits. There is **no WebView and no web page** in the agent.
- **Installing the kiosk app.** `GET /agent/v1/policy` also returns `kioskApp: { appId, packageName, versionCode, versionName }` (the catalog's stable release of `kiosk.package`), and the heartbeat response may carry `kioskAppVersionCode`. When the app is missing, or the heartbeat's version differs from the installed one, the agent refetches the policy and installs or updates it through the verified catalog download (`/agent/v1/apps/{appId}/{versionCode}`: SHA-256 and signing cert are checked, then a silent PackageInstaller session), retrying with backoff. It never downgrades. Until the app is installed the tablet shows a branded **Setup screen** titled "Setting up your Moonlit Device", with live status ("Waiting for Passport OS to be approved in MyMoonlit", "Downloading Passport OS… 42%", "Installing Passport OS…", "Needs confirmation on this tablet", or "Install failed (code) — retrying in Ns" with a **Retry now** button), the same **Exit kiosk** and **Device info** buttons as the Device panel, and a compact device-info block. The kiosk launches as soon as it is installed. The screen never shows a raw error page.
- **Install robustness (agent >= 1.2.1).** An install that exceeds its 10-minute timeout is a normal failure (`install_timeout`, session abandoned), never a silent end of the retry loop: the kiosk loop always retries with backoff and the Setup screen shows the code. A system confirmation (`STATUS_PENDING_USER_ACTION`, for example Play Protect or a verifier) is shown on the tablet and reported as `needs_user_action`. While a kiosk-app or catalog install runs, the installed ones of `com.android.vending`, `com.google.android.gms`, `com.google.android.packageinstaller`, `com.android.packageinstaller` and `com.android.permissioncontroller` are temporarily added to the lock-task allowlist (so Play Protect can show its UI inside lock task), and the policy allowlist is restored in a `finally` and again when the service starts. The session keeps `USER_ACTION_NOT_REQUIRED`.
- **Support on the Setup screen.** Unlocked mode wins over Setup: with no kiosk app yet, **Exit kiosk** (code, then 15 min / 1 h / 4 h) or a remote `support_session` stops lock task and shows the unlocked grid, and Setup does not re-enter lock task until the session ends.
- **Startup splash.** On the first agent start after each boot, a full-screen splash (#111111 with `res/drawable-nodpi/boot_logo.png` centred, at most 40% of the width and 50% of the height, aspect kept) shows for 2.5 seconds, then the agent routes normally.
- **Device panel (no code, read-only).** Lock task allows the Home button (`LOCK_TASK_FEATURE_HOME`; notifications and global actions stay off). The agent is the HOME app, so a Home press while the kiosk runs shows the Device panel instead of relaunching the kiosk: asset tag and device name, serial, model, Android version and patch, agent version, Passport OS version, Wi-Fi SSID/signal/IP, battery and charging, free storage, last successful sync, and the managed state. Never ICCIDs or other secrets. It has a big **Back to Passport OS** button (it also returns by itself after 60 seconds idle), **Sync now**, and **Exit kiosk**. The panel needs no code.
- **Exit kiosk (unlocked mode).** *Exit kiosk* asks for an exit code (checked against every `supportPins` entry, with the persisted escalating lockout shared across all codes); with no codes it shows the "No exit code set..." message. The 7-tap corner gesture opens the same prompt. After a correct code the person picks **15 minutes, 1 hour or 4 hours**. The remote `support_session` command (`{ minutes: 5..240 }`) unlocks without a code, labelled "MyMoonlit admin". While unlocked **lock task is off** (the lock-task allowlist is emptied), the status bar and notifications are enabled, and the person can use the normal Android OS. The agent stays the preferred HOME and, while unlocked, its HOME shows a banner "Kiosk unlocked by <label> — relocks at HH:MM", **Lock now**, **Extend** (adds the same duration again, capped at 4 hours from now, no code needed) and a grid of all launchable apps (stock launcher, Settings, other apps). A persistent notification shows the same text with **Lock now** and **Extend**. **User restrictions (no factory reset, no add user, no debugging and so on) stay on and this mode cannot unenroll, release or factory reset.** It ends on timeout, **Lock now**, a reboot, or a remote `policy_change` or `lock`; the agent then re-applies the lock-task allowlist and the preferred HOME, restarts lock task and relaunches the kiosk app. Each session is audited locally and reported once as heartbeat telemetry `supportSession: { startedAt, until, by: "pin" | "remote", codeId?, codeLabel? }` (`until` is updated if extended; `codeLabel` is "MyMoonlit admin" for remote).
- **Store exit codes (per location).** Store managers and owners leave kiosk mode with a code to use the tablet's Android OS. Each location holds up to 5 codes `{ id, label, pin: { alg: "pbkdf2-sha256", iterations >= 100000, salt (16 bytes b64url), hash (32 bytes b64url) }, createdAt, createdBySub }`, set in MyMoonlit with `locations.exitCodes.set` (protective: portal only, phrase = the location name). MyMoonlit computes the hash; the server never sees plaintext and refuses any other shape. The agent accepts the device PIN **or** any code in `supportPins`, verifies each with its own `iterations`, and reports which one opened the session in `supportSession.codeId` and `codeLabel`. Changing a location's codes, or moving a device to another location, bumps the policy version so tablets refetch. Exit codes are the routine way to give managers access; `reset_unlock_pin` stays destructive. **Restrictions (factory reset, add user, debugging, unknown sources) stay on during an exit.**
- Policy changes are `destructive` (two-person rule). Assigning an *existing, unchanged* policy to a newly enrolled device is not, but only while the device is **fresh**, which the server decides itself: no policy was ever assigned to that device **and** its agent registered less than 30 minutes ago. Anything else (including whatever the device reports as `policyVersionApplied`) makes `agent.policy.assign` destructive.

### Full unlock (agent >= 1.5.0)

The founder's demo tablet behaves exactly like a production Store Lock tablet while locked (policy `passport-demo-lock-v1`). Only the founder can fully unlock it into a normal Android tablet (Google sign-in, YouTube, Chrome, Play, notifications, no timer). Only devices with `purpose = "demo"` and the per-device flag `fullUnlock` get this: the flag is set by the protective RPC `devices.setFullUnlock` (portal only, audited `device.fullUnlock.set`) and reaches the tablet as `fullUnlock: true` in `GET /agent/v1/policy`.

- **Entering.** On the unlock screen, a correct **device PIN** (code id `"device"`) opens Full unlock directly when the last policy had `fullUnlock: true`. Store unlock codes, and the device PIN when the flag is off, keep opening the normal timed session (15 min / 1 h / 4 h).
- **State.** A persisted flag in the agent store; `supportUntil` is not used and no expiry logic can end it. While full: lock task is off (empty allowlist), the status bar and notifications are on, keyguard unchanged, and the agent Home is the unlocked app grid (no kiosk relaunch or redirect, no "Back to Passport OS"). A notification offers **Lock**. The 7-tap corner target is off.
- **Restrictions.** The policy's restrictions stay on, except that the temporary full unlock lifts `no_modify_accounts` and `no_install_apps` if the policy has them. `no_factory_reset`, `no_safe_boot`, `no_debugging_features`, `no_usb_file_transfer` and `no_install_unknown_sources` are never lifted. Ending the session puts the lifted ones back.
- **Apps.** The app lockdown unsuspends every package the agent suspended, and skips enforcement and uninstalls while full (including the PACKAGE_ADDED trigger, so apps installed from Play are kept). On relock the lockdown runs again and **suspends** everything outside the allowlist, Play apps included. When the policy has `fullUnlock`, `removeUnlisted` never uninstalls anything (the agent suspends instead); a device without `fullUnlock` keeps the existing `removeUnlisted` uninstall behaviour.
- **Ending.** The switcher's **Lock** button, the notification's **Lock**, the `relock` command (section 8; it also ends a normal timed session), a reboot (the agent compares the boot id recorded at start, as for timed sessions), or a policy arriving without `fullUnlock`. Ending re-applies the restrictions, the lockdown, the lock-task allowlist and the status bar, then relaunches the kiosk.
- **Moonlit switcher (full unlock only).** A small handle on the right edge (a system overlay, like the corner target), draggable vertically. A tap or a swipe towards the screen opens a panel: **Recent** (the last 8 apps launched through the agent's grid or the switcher, tracked by the agent), **All apps** (launchable, non-suspended apps), and the buttons **Home** and **Lock**. It is #111111 with the #1AA2F8 accent, short labels only, and is removed whenever the session is not full.
- **Telemetry.** `supportSession { ..., full: true }` (section 5).
- **Home (agent >= 1.6.0).** While full, the tablet's own launcher (the system HOME activity, never Settings' FallbackHome or a setup wizard) is the persistent preferred HOME, so Home is the real Android home screen; the switcher's **Home** goes there too. Ending the session clears that preference and makes the agent HOME again (it always brings the agent's Home to the front after a full session, also at boot). With no stock launcher the agent's app grid stays Home.

### Moonlit drawer and pinning (agent >= 1.6.0)

On a locked tablet whose kiosk app is installed, Home is the **Moonlit drawer** instead of an automatic jump into the kiosk app: the time, and in the middle a small card with the tablet's Moonlit apps (the kiosk app first, then every catalog app the agent installed and the policy's `apps.allow`, launchable and not suspended; never the agent itself, Settings, Play or the keyboard) plus a **Device** tile. A tap opens the app in lock task; every drawer app is on the lock-task allowlist. From 1.6.4 the way back is the code-protected **Leave Store Lock** screen (see Store Lock exits). Notifications, the status bar and global actions stay off as before. The agent's own "go back" intents (relock, kiosk update, lost mode off) land on the drawer; `restart_kiosk_app` reopens the kiosk app.

- **Pinning ("Lock in").** Touch and hold an app in the drawer to lock it in. The pin is stored on the tablet and survives reboots; Home then behaves like the single-app kiosk did (straight back into the pinned app, a Home press shows the Device page). **Show all apps** on the Device page unpins it after any valid unlock code (device PIN or store code, same lockout). A pin on an app that is no longer installed or no longer a Moonlit app is ignored. `kiosk.mode` in the policy is not used for this.
- **Device page.** No PIN, read-only: the device name and asset tag with a drawn tablet in the top-right corner showing the app it runs (and a LOCKED IN badge), connection cards (MyMoonlit check-in, Wi-Fi with signal bars, each Moonlit app with its version and state) and the tablet's numbers (battery, storage, Android, model, serial, agent). Buttons: Back, Sync now, Unlock, Show all apps (only while pinned), Contact Moonlit.
- **Notification lockdown (Android 13+).** On a tablet with an `apps` allowlist and without `fullUnlock`, every app outside the keep set (and outside core packages: system UI, Settings, permission controller, package installer, phone, shell, core uids) has POST_NOTIFICATIONS denied. The agent records what it denied and gives back exactly that when the rule stops applying, and on release. It runs with the app lockdown (policy apply, PACKAGE_ADDED, the app-check cycle).
- **Assistant block (agent >= 1.6.1).** On every managed tablet (full unlock included) the agent hides Gemini (`com.google.android.apps.bard`), the Google app (`com.google.android.googlequicksearchbox`), the Assistant shortcut and, from 1.6.3, Entertainment Space (`com.google.android.apps.mediahome.launcher`) with `setApplicationHidden`, so the power-button double press or long press no longer opens Gemini's sign-in prompt. It re-hides them after an OTA or Play update, never touches a Moonlit app, and unhides only what it hid on release.
- **Navigation (agent >= 1.6.2).** The app lockdown never suspends the system recents component (`config_recentsComponentName`, normally the stock launcher) or any system HOME app: they run the swipe-up and Home gestures even while the agent is Home, and suspending them left a black screen for several seconds after every gesture. A launcher an older agent suspended is released. The drawer enters lock task only when the tablet is not in it yet.
- **Moonlit icon (agent >= 1.6.3).** The agent has a **Moonlit** launcher icon (never shown in the drawer or the agent's grid). On the stock home screen during an unlock it offers **Lock and go to the drawer** (ends the session like the Lock button) or **Stay unlocked**; while locked it just opens the agent's Home. It never unlocks anything.
- **Store Lock gestures (agent >= 1.6.4).** While locked, lock task runs with **no** features (no HOME, no OVERVIEW): Android's swipe-up, Home and recents gestures do nothing, so the launcher's recents ("No recent items") never opens. A thin transparent strip along the bottom edge (agent overlay, locked only) catches a swipe up. From 1.7.0 a swipe up from an app goes **straight to the Moonlit drawer**, with no code, unless an app is locked in or swipe up is turned off in **Store Lock settings**. On the agent's own screens it does nothing. Backing out of an app also lands on the drawer.
- **Codes (agent >= 1.7.0).** Two kinds, both PBKDF2 hashes in `supportPins` with a `role`:
  - **Store code** (role `"store"`, a location's exit codes): **Unlock this device** (opened by the kiosk app's `company.moonlit.agent.action.UNLOCK`, and by the Device page while an app is locked in) releases a locked-in app and goes to the drawer. It also opens **Store Lock settings** (the swipe-up switch). It never opens the Android OS.
  - **Moonlit staff code** (role `"staff"`: the global staff code set with `agent.staffCode.set`, default set by Moonlit for every tablet, plus the device PIN): **Moonlit staff** on the agent's own Device page (and the drawer's hidden 7-tap corner) opens the Android OS: Full unlock on a demo unit with it enabled, otherwise the timed 15 min / 1 h / 4 h. The kiosk app cannot reach this screen.
  - Every code screen is the agent's own keypad (Moonlit dot, title, digit dots, round keys) and shares one lockout.
- **Look (agent >= 1.7.1).** The drawer, the Device page and the code screens follow the Moonlit design system (mymoonlit `docs/design-system.md`): light canvas, white cards with a hairline, Quicksand (bundled), Moonlit blue, sentence case. The Device page's top bar shows the Moonlit Asset Management logo (1.7.2). The drawer's footer shows the full Passport logo and "A product of" The Moonlit Company logo (1.7.4). A brightness slider on the drawer's top bar and on the Device page sets the whole tablet's brightness with `setSystemSetting` (manual mode), no code (1.7.3). Store Lock settings show **Store Lock on/off**: on keeps people in the app that is open (no swipe up to the home screen, no switching apps). The agent's activities are not resizeable, so Android's window handle (split screen, floating, minimise) does not appear on them; the kiosk apps must declare the same for their own screens.
- **Boot logo.** The Lenovo logo and Android boot animation come from signed firmware partitions; a device owner cannot change them. The first screen the agent controls is its startup splash (the Moonlit logo, once per boot), then the drawer.

### Integration with the kiosk app (agent >= 1.4.1)

Passport OS (`co.passportos.counter`, and the demo build `co.passportos.counter.demo`) is a separate app. The agent and the kiosk talk through three small, non-sensitive channels.

- **Managed config (agent to Passport).** After every policy sync, on service start and after a kiosk install, the device owner calls `DevicePolicyManager.setApplicationRestrictions` for both Passport packages (and for the policy kiosk package when it is a different one) with these string keys: `moonlitDeviceId`, `assetTag`, `serial`, `profile` (`"store"` when the policy has a `kiosk`, else `"demo"`) and `deviceUrl` (`https://www.mymoonlit.com/staff/devices/<moonlitDeviceId>`). The values come from the register response and `GET /agent/v1/policy` `device`. The write is skipped when a stored hash of the map and package list is unchanged, and it is harmless when a package is not installed yet. Passport reads it with `RestrictionsManager.getApplicationRestrictions()`. Nothing secret is in it.
- **Intents (Passport to agent).** Two exported activities, both started with `startActivity` (they work inside lock task because the agent's own screens are lock-task allowed): `company.moonlit.agent.action.UNLOCK` opens the Store Lock unlock-code screen (the screen the hidden corner tap opens), and `company.moonlit.agent.action.CONTACT` opens the Contact Moonlit form. They take no extras and only show screens; unlocking still needs a valid code. Each is a thin trampoline that starts the real screen and finishes.
- **Issue screen (Passport to agent).** While Passport shows its native "Can't reach Passport" screen, it sends the broadcast `co.passportos.counter.action.ISSUE_SCREEN` with `setPackage("company.moonlit.agent")` and a boolean extra `showing` (true when the screen appears, false when it goes). The agent stores the last value and its arrival time (memory and `AgentStore`) and hides its own offline banner only while **all** hold: the last `showing` is true, it arrived within 10 minutes, it arrived after the current network problem began, and a Passport package is the foreground kiosk app. If the network has been down for 10 seconds and no `showing=true` arrived since it went down (older Passport builds), the banner shows as in 1.4.0. `showing=false`, or the network coming back, clears the hide. Before API 34 the sender of a broadcast cannot be verified, so a `showing=true` is ignored unless a Passport package is in the foreground; a rogue sender can at worst hide an offline banner, which is acceptable. A `showing=false` is always accepted since it only brings the banner back.

## 8. Commands, as executed by the agent

Every delivered command carries `label` (short human text, e.g. "Restart") and an optional `requestedByName`. Except `sync_now` and `refresh_telemetry`, each one first shows an **on-screen notice** at the top of the screen (a translucent, non-focusable agent activity started with the lock-task options, so it works inside lock task): the `label`, plus "— requested by <name> in MyMoonlit" when present, then focus returns to the kiosk app. Durations: `reboot` a 10-second countdown ("Restarting in 10…"), then the reboot; `wipe` a 15-second red warning ("This tablet will be erased in 15…"), after which the usual ack and live-status re-check still gate `wipeData`; `install_app` / `update_app` "Installing <app>…" then "<app> updated"; `lock` and `start_lost_mode` 2 seconds before their own screens; everything else about 5 seconds.

| Command | Agent action |
|---|---|
| `sync_now` / `refresh_telemetry` | send a heartbeat now (no notice) |
| `ring` | play the alarm at maximum volume for `params.seconds` (≤ 60) |
| `show_message` | full-screen dialog with `params.text` (≤ 300 chars), dismissible |
| `locate` | one-off location fix (LocationManager, no Play Services). `result: { lat, lng, accuracyM }` |
| `reboot` | `DevicePolicyManager.reboot` |
| `restart_kiosk_app` | stop lock task, kill and relaunch the kiosk app, then resume lock task |
| `install_app` / `update_app` | catalog download, then verify, then a silent PackageInstaller session (10-minute timeout; progress reported as telemetry `install`, section 5). When the target is the agent itself, the command id is persisted before the commit: the process is replaced, and on the next start the agent acks it `done` if the installed versionCode reached the target, otherwise `failed` |
| `lock` | `lockNow()`; if the kiosk is unlocked (timed or full), relock it |
| `relock` | label "Lock now". Ends any unlocked session, timed or full, and returns the tablet to Store Lock (restrictions, lockdown, lock-task allowlist, status bar, kiosk relaunch). Does nothing when already locked. Safe tier: it only increases security |
| `support_session` | unlock the kiosk remotely for `params.minutes` (integer 5 to 240), no code needed; report it in telemetry as `supportSession { by: "remote", codeLabel: "MyMoonlit admin" }`. Protective: portal only, typed asset tag and reason |
| `start_lost_mode` / `stop_lost_mode` | the agent's own full-screen lock-task lost screen with `params.message` / `params.phone`. Location is reported every 5 minutes while lost. |
| `clear_app_data` | `clearApplicationUserData(params.packageName)` (`params: { packageName: string }`) |
| `uninstall_app` | PackageInstaller uninstall of `params.packageName` (`{ packageName: string }`; not the agent itself) |
| `reset_unlock_pin` | **server-side only, never delivered.** Stays destructive: it replaces the device-specific PIN; store exit codes (section 7) are the routine way to give managers access. Params `{ pin: { alg, iterations, salt, hash } }` from MyMoonlit. On approval the server sets the device's `supportPin` and bumps its policy version, so the agent refetches `/policy` and gets the new `supportPins` |
| `reenroll` | **server-side only, never delivered.** On approval the current agent is revoked (`AGENT_REVOKED`) and the device accepts a new registration for 24 hours (section 2) |
| `policy_change` | fetch the policy and apply it; if the kiosk is unlocked (timed or full), relock it |
| `wipe` | `wipeData(WIPE_RESET_PROTECTION_DATA off by default; params.wipeExternal)`. Ack `running` **before** wiping; the server marks it `done` when the agent goes silent and the wipe guard rules allow. |
| `release` | clear restrictions, stop lock task, `clearDeviceOwnerApp`, ack `done`, then uninstall itself |

## 9. Later: AMAPI companion mode

If Google grants quota and the founder chooses AMAPI, Android Device Policy becomes the owner and force-installs Moonlit Agent through a private managed-Play app. The agent then reports telemetry only (the kiosk running signal, SIMs, network), and commands go through AMAPI. This is not built now.

## 10. Secrets

- **The agent's release signing keystore and password live outside every repo**, in the founder's password manager and in `~/.moonlit-secrets/android/` (mode 600) on the build Mac. **Losing them means existing devices can't be updated, and every tablet must be reset.** The founder backs them up.
- Debug builds use a separate debug keystore and are only for test tablets.
- `DMS_APIKEY_HMAC_KEY` and the enroll-token hashes stay in the Convex env and database. The device private keys never leave the Keystore.
