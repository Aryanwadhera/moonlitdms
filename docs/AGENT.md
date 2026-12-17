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
| `safe` | `sync_now`, `refresh_telemetry`, `ring`, `show_message`, `locate` | admin or owner | portal, or an API key with scope `commands:safe` | none |
| `standard` | `reboot`, `restart_kiosk_app`, `install_app` / `update_app` (**catalog apps only**) | admin or owner | portal, or an API key with scope `commands:standard` | portal: typed asset tag |
| `protective` | `lock`, `start_lost_mode`, `stop_lost_mode` | admin or owner | **portal only** | typed asset tag and a reason. There is no second person, because these are emergency actions and reversible. |
| `destructive` | `wipe`, `release` (remove device owner / unenroll), `clear_app_data`, `uninstall_app`, `policy_change` (also covers exiting the kiosk, changing the kiosk app, and loosening restrictions), `reset_unlock_pin` | requested by an admin or owner | **portal only** | **approval by a different admin or owner** within 60 minutes. The requester types `WIPE <assetTag>` or `<COMMAND> <assetTag>`, and the approver types the asset tag. |

**Owner self-approval (break-glass).** An owner's destructive request may be self-approved only when MyMoonlit attests that no other active admin exists (`soleAdmin: true` in the signed request). Even then:
- there is a **15-minute hold** after the request;
- the owner must type a second reason;
- the audit entry is `approval.self`.

This keeps things working while the founder is the only admin, and disappears automatically once a second admin exists.

**Enforcement is server-side in moonlitdms**, not only in the UI:
- RPC tokens from MyMoonlit carry `via: "portal"`.
- The API-key route (section 6) rejects `protective` and `destructive` ops outright.
- Approval checks `approver.sub != requester.sub` (except for break-glass) and requires the approver's role to be `staff_owner` or `staff_admin`.
- Each command executes only from the `approved` state. The wipe guard from `docs/MDM.md` still applies.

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

**Enroll tokens** are created by `agent.enroll.create` in the portal (admin). They are 32 random bytes, valid for **1 hour** and **one use**. Only their SHA-256 is stored, and the QR is shown once.

## 4. Device identity and request signing

- On first run, the agent creates an **ES256 key pair in Android Keystore** (non-exportable, StrongBox when available).
- **Register:** `POST /agent/v1/register` (no auth header; the enroll token is the credential), with body:
  ```json
  { "enrollToken": "...", "publicKeyJwk": {...}, "agentVersion": "1.0.0 (1)",
    "hardware": { "serial": "...", "imei": "...", "imei2": "...", "wifiMac": "...", "brand": "...", "manufacturer": "...", "model": "...",
                  "androidVersion": "14", "sdk": 34, "securityPatch": "2026-11-01" } }
  ```
  It returns `{ agentDeviceId, deviceId, assetTag, pollSeconds, heartbeatSeconds }`.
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
- The server verifies with the stored public key. A **revoked or released** agent gets 401, and the app then shows "This device is not managed" and stops.
- **Clock skew:** 120 seconds of leeway (tablets drift). The server returns `serverTime` in every response, and the agent corrects its offset.

## 5. Agent endpoints (HTTP routes, all `no-store`, all JSON, no CORS)

- **`POST /agent/v1/heartbeat`**, every `heartbeatSeconds` (default 60):
  - body: `{ telemetry }` (below)
  - returns `{ serverTime, policyVersion, commands: Command[] }`
- **`GET /agent/v1/commands`**, every `pollSeconds` (default 15), but only while the screen is on or charging; otherwise it follows the heartbeat. Returns `{ serverTime, commands: Command[] }`, holding only `approved` / `pending` commands for this device.
  - `Command` = `{ id, type, params, issuedAt, expiresAt }`.
- **`POST /agent/v1/commands/ack`**:
  - body: `{ id, status: "received" | "running" | "done" | "failed", result?, error? }`
  - Idempotent: a `done` command never runs twice, and the agent stores the ids it has executed.
- **`GET /agent/v1/policy`** returns `{ version, policy }`, where `policy` is described in section 7.
- **`GET /agent/v1/apps/{appId}/{versionCode}`** returns `{ url, sha256, versionCode, packageName, signingCertSha256 }`.
  - The agent downloads the APK and **verifies the SHA-256 and the signing cert** before a silent install with PackageInstaller. It refuses any package not in the catalog.
- **Telemetry** (all optional; the agent sends what it can):
  - **Power:** `battery { pct, charging, plugged, health, tempC }`
  - **Storage and memory:** `storage { freeBytes, totalBytes }`, `memory { availBytes, totalBytes }`
  - **System:** `os { androidVersion, sdk, securityPatch, buildId }`, `uptimeMs`, `bootAt`
  - **Network:** `network { type: wifi|cellular|ethernet|none, ssid?, rssi?, ip?, carrier?, signalLevel? }`
  - **SIMs:** `sims [{ slot, iccid?, carrier?, phoneNumber? }]`. ICCIDs are used **only** to match data plans and are stored sealed.
  - **Kiosk:** `kiosk { package, inLockTask, foreground, lastForegroundAt }`
  - **Apps:** `apps [{ package, versionName, versionCode }]` for catalog apps only
  - **Screen:** `screenOn`
  - **Location:** `location { lat, lng, accuracyM, at }`, only when the policy has `reportLocation: true`. The default is false, and `locate` asks for a one-off fix.
  - **Agent:** `agentVersion`, `policyVersionApplied`, `errors [{ code, at }]`
- These fill `mdmSnapshots`, with `provider = "agent"`. **"Kiosk app running" becomes a real signal here**: `inLockTask && foreground` within the last 3 minutes.

## 6. API keys (automation, never destructive)

- Admins create keys in the portal through the RPC ops `apiKeys.create`, `apiKeys.list` and `apiKeys.revoke`.
- Each key has a `name` and `scopes ⊆ { devices:read, telemetry:read, inventory:write, commands:safe, commands:standard }`, and optionally `expiresAt`.
- A key looks like `mdk_<prefix>_<secret>`. The secret is shown **once**. Only `prefix` and an HMAC of the secret are stored (key: `DMS_APIKEY_HMAC_KEY`).
- **Route:** `POST /api/v1/ext` with header `Authorization: Bearer mdk_…` and body `{ op, args }`.
  - Allowed ops: `devices.list`, `devices.get`, `reports.*`, `mdm.snapshot.get`, `agent.command.issue` (safe and standard tiers only, by scope), and `devices.create` / `devices.update` (`inventory:write`).
  - Insurance reveals, ICCID reveals, files, approvals, and protective or destructive commands are **never** available through a key.
- The key's `lastUsedAt` is recorded, along with a rate limit of 120 requests per minute per key. Every call is audited with actor `apikey:<prefix>`.

## 7. Policy (owned by moonlitdms, applied by the agent)

```json
{
  "kiosk": { "mode": "single_app", "package": "co.passportos.counter", "fallbackUrl": "https://app.passportos.co/device" },
  "requiredApps": [{ "appId": "...", "minVersionCode": 12 }],
  "restrictions": ["no_factory_reset", "no_safe_boot", "no_usb_file_transfer", "no_add_user", "no_debugging",
                   "no_install_unknown_sources", "no_config_date_time"],
  "keyguardDisabled": true, "statusBarDisabled": true, "stayOnWhilePluggedIn": true,
  "systemUpdate": { "type": "windowed", "startMinutes": 120, "endMinutes": 300 },
  "reportLocation": false, "heartbeatSeconds": 60, "pollSeconds": 15,
  "adminUnlockPinHash": "<argon2/sha256 of a support PIN set via policy_change>"
}
```

- **Applying it.** The agent uses DevicePolicyManager to set the lock-task packages, start lock task, and apply each user restriction. It also sets the keyguard and status bar, the system update policy, the HOME activity as a persistent preferred activity, and grants the kiosk app's runtime permissions.
- **The kiosk.** The agent's own HOME activity launches the kiosk app and relaunches it if it exits. If the kiosk app isn't installed, it shows `fallbackUrl` in a full-screen WebView.
- **Support exit from the kiosk.** On the device, tap the corner 7 times and enter the support PIN. This opens the agent's support screen (status, Wi-Fi settings, re-sync) for 5 minutes, then the kiosk resumes. **It cannot unenroll, factory reset or disable the kiosk.**
- Policy changes are `destructive` (two-person rule). Assigning an *existing, unchanged* policy to a newly enrolled device is not.

## 8. Commands, as executed by the agent

| Command | Agent action |
|---|---|
| `sync_now` / `refresh_telemetry` | send a heartbeat now |
| `ring` | play the alarm at maximum volume for `params.seconds` (≤ 60) |
| `show_message` | full-screen dialog with `params.text` (≤ 300 chars), dismissible |
| `locate` | one-off location fix (LocationManager, no Play Services). `result: { lat, lng, accuracyM }` |
| `reboot` | `DevicePolicyManager.reboot` |
| `restart_kiosk_app` | stop lock task, kill and relaunch the kiosk app, then resume lock task |
| `install_app` / `update_app` | catalog download, then verify, then a silent PackageInstaller session |
| `lock` | `lockNow()` |
| `start_lost_mode` / `stop_lost_mode` | the agent's own full-screen lock-task lost screen with `params.message` / `params.phone`. Location is reported every 5 minutes while lost. |
| `clear_app_data` | `clearApplicationUserData(package)` |
| `uninstall_app` | PackageInstaller uninstall (not the agent itself) |
| `reset_unlock_pin` | set a new support PIN (the hash is pushed by the policy) |
| `policy_change` | fetch the policy and apply it |
| `wipe` | `wipeData(WIPE_RESET_PROTECTION_DATA off by default; params.wipeExternal)`. Ack `running` **before** wiping; the server marks it `done` when the agent goes silent and the wipe guard rules allow. |
| `release` | clear restrictions, stop lock task, `clearDeviceOwnerApp`, ack `done`, then uninstall itself |

## 9. Later: AMAPI companion mode

If Google grants quota and the founder chooses AMAPI, Android Device Policy becomes the owner and force-installs Moonlit Agent through a private managed-Play app. The agent then reports telemetry only (the kiosk running signal, SIMs, network), and commands go through AMAPI. This is not built now.

## 10. Secrets

- **The agent's release signing keystore and password live outside every repo**, in the founder's password manager and in `~/.moonlit-secrets/android/` (mode 600) on the build Mac. **Losing them means existing devices can't be updated, and every tablet must be reset.** The founder backs them up.
- Debug builds use a separate debug keystore and are only for test tablets.
- `DMS_APIKEY_HMAC_KEY` and the enroll-token hashes stay in the Convex env and database. The device private keys never leave the Keystore.
