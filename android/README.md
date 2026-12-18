# Moonlit Agent (Android)

Device-owner (DPC) app for Moonlit's own Android tablets. Package `company.moonlit.agent`, Kotlin, minSdk 28,
target/compile SDK 35, no Google Play Services. The binding spec is [`docs/AGENT.md`](../docs/AGENT.md).

**Status: built and unit-tested on the JVM only. It has never run on a device or emulator.** Everything that touches
DevicePolicyManager, Keystore, PackageInstaller, lock task, provisioning and location is unverified until you try it on a
spare tablet (see "Testing on one spare tablet").

## Layout (`app/src/main/java/company/moonlit/agent`)

| Package | What |
|---|---|
| `admin` | `MoonlitAdminReceiver`, provisioning trampolines (`GET_PROVISIONING_MODE`, `ADMIN_POLICY_COMPLIANCE`), `Dpm` helper |
| `identity` | `DeviceKey` (Keystore ES256, StrongBox then TEE), `AgentAuth` (`Authorization: Agent <jwt>`), DER to JOSE conversion |
| `net` | `DmsClient` (register, heartbeat, commands, ack, policy, app download) |
| `telemetry` | `Collector`, `HardwareInfo`, `LocationHelper` (LocationManager only) |
| `policy` | `Policy` model, `RestrictionMapper`, `PolicyApplier` |
| `kiosk` | `HomeActivity` (Setup screen, Device panel, unlocked home screen, startup splash), `NoticeActivity`, exit codes, lost mode, message screen, corner-tap overlay, `AgentLogic` (pure, unit-tested decisions) |
| `commands` | `CommandProcessor` (idempotency), `DeviceCommandExecutor` (every command), `AppInstaller` |
| `sync` | `AgentService` (foreground, heartbeat/poll loops), `SyncEngine`, boot receiver, WorkManager watchdog |
| `setup` | `EnrollActivity` (ADB fallback, QR scan), `ProvisioningParser`, `Enroller` |

## Build

Needs JDK 17 and the Android SDK (platform 35, build-tools 35.0.1). On a Mac:

```sh
brew install openjdk@17
brew install --cask android-commandlinetools
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
yes | sdkmanager --sdk_root=$ANDROID_HOME --licenses
sdkmanager --sdk_root=$ANDROID_HOME "platform-tools" "platforms;android-35" "build-tools;35.0.1"
echo "sdk.dir=$ANDROID_HOME" > android/local.properties   # gitignored
```

Debug (signed with the default debug keystore; test tablets only):

```sh
cd android
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

Release (founder step, see "Release signing"):

```sh
cd android && ./gradlew :app:assembleRelease -PmoonlitDmsHosts=nautical-seahorse-233.convex.site
# APK: app/build/outputs/apk/release/app-release.apk
```

Without signing material `assembleRelease` produces an **unsigned** APK that cannot be installed or provisioned.

### `moonlitDmsHosts` (server host allowlist)

The agent only ever enrolls with, and talks to, moonlitdms hosts listed at build time in `BuildConfig.DMS_HOSTS`. The
Gradle property `moonlitDmsHosts` is a comma-separated list of bare host names (no scheme, port or path):

- **Debug** builds default to `nautical-seahorse-233.convex.site`. Override with `-PmoonlitDmsHosts=10.0.2.2` etc. for a dev server.
- **Release** builds **fail** (`checkMoonlitDmsHosts`) unless the property is set. There is no silent default for release.

A `dmsUrl` whose host is not on the list is rejected everywhere it can arrive: the QR scan, the system-delivered
provisioning extras, and `Enroller` itself. It must also be `https` (debug builds may allow `http`), with no credentials,
path, query or fragment. A tablet with a stolen or tampered QR therefore cannot be pointed at an attacker's server.

## Release signing (founder step)

The release keystore is **not** in this repo and is **not** created by the build. Create it once, outside any repo:

```sh
mkdir -p ~/.moonlit-secrets/android && chmod 700 ~/.moonlit-secrets/android
keytool -genkeypair -v -keystore ~/.moonlit-secrets/android/moonlit-agent.jks \
  -alias moonlit-agent -keyalg RSA -keysize 4096 -validity 36500
chmod 600 ~/.moonlit-secrets/android/moonlit-agent.jks
```

The build reads, in this order, the environment variables or `~/.moonlit-secrets/android/keystore.properties`:

| Env var | properties key |
|---|---|
| `MOONLIT_AGENT_KEYSTORE` (path) | `storeFile` |
| `MOONLIT_AGENT_KEYSTORE_PASSWORD` | `storePassword` |
| `MOONLIT_AGENT_KEY_ALIAS` | `keyAlias` |
| `MOONLIT_AGENT_KEY_PASSWORD` | `keyPassword` |

Never commit a keystore or password (`*.jks`, `*.keystore`, `keystore.properties` and `local.properties` are gitignored).
Back the keystore and passwords up in the password manager.

> **WARNING: if the release key is lost, every deployed tablet is stuck on the version it has.** Android only installs an
> update signed with the same key, and the provisioning QR pins the key's certificate. Recovery means factory-resetting and
> re-provisioning every tablet with a build signed by a new key. Back it up before the first tablet is enrolled.

## Signing-cert SHA-256 for the provisioning QR

The QR field `android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM` is the base64url (no padding) SHA-256 of the
APK's signing certificate. Compute it from the built APK:

```sh
BT=$ANDROID_HOME/build-tools/35.0.1
$BT/apksigner verify --print-certs android/app/build/outputs/apk/release/app-release.apk | grep "SHA-256 digest"
# Signer #1 certificate SHA-256 digest: 3f5a...   (hex)
echo 3f5a... | xxd -r -p | base64 | tr '+/' '-_' | tr -d '='
```

The same hex digest (or its base64url form) is what the catalog stores as `signingCertSha256` for this app; the agent
accepts either hex (colons allowed) or base64/base64url when comparing. The checksum differs between debug and release
builds, so regenerate it for whichever APK the QR points at.

## QR provisioning (primary)

1. Factory reset the tablet.
2. On the welcome screen tap 6 times, then scan the QR shown by MyMoonlit (`agent.enroll.create`). It contains the APK
   download URL, the signature checksum and the admin extras `{ dmsUrl, enrollToken }`.
3. Enter Wi-Fi when asked (no Wi-Fi passwords are stored anywhere). Android downloads the agent, makes it device owner,
   and calls `MoonlitAdminReceiver`, which stashes the extras; `AgentService` then registers and starts syncing.

Enroll tokens last 1 hour and are single use. A rejected token is dropped and the tablet shows "Not enrolled yet".

## ADB fallback

On a freshly reset device with **no accounts** (skip all account sign-in in setup):

```sh
adb install android/app/build/outputs/apk/debug/app-debug.apk
adb shell dpm set-device-owner company.moonlit.agent/.admin.MoonlitAdminReceiver
```

Then press Home (or `adb shell am start -a android.intent.action.MAIN -c android.intent.category.HOME`), tap **Enroll this
device**, then **Scan enrollment QR**, and scan the same QR from MyMoonlit. The app reads `dmsUrl` and `enrollToken` from
the provisioning JSON (or the bare admin extras), registers, and shows the asset tag. Release builds refuse to enroll
when the app is not device owner; debug builds allow it (and plain `http://` URLs) for development.

`EnrollActivity` is **not exported** and has no launcher entry. The ADB fallback does not need one: the exported HOME
activity (`HomeActivity`) offers "Enroll this device" on an unregistered device-owner tablet, so no other app can start it.

## Re-enrollment, revoked agents and the `reenroll` flow

An agent is **never** left unmanaged by a 401:

- **Transient 401** (`UNAUTHENTICATED`, clock skew, a middlebox): the client resyncs its clock offset from `serverTime`,
  then retries with exponential backoff (15 s doubling, capped at 30 minutes) forever. The kiosk keeps running with the last applied policy.
- **`401 AGENT_REVOKED`** (the agent was revoked, released or retired server-side): the agent keeps enforcing the
  **last applied policy and the kiosk** (restrictions and lock task are never dropped), stops polling commands, retries the
  heartbeat every 6 hours, and shows **"Needs re-enrollment"** in the support screen only. The only ways out of
  management are the `release` command or a factory reset. The boot receiver and service always start.

A device that already stores an `agentDeviceId` (even a revoked one) **refuses enrollment**; scanning a QR on it does
nothing. After an approved server-side `reenroll` there are exactly two ways back:

1. **Provisioning extras**: factory reset and provision again (the normal path), or
2. only when the stored agent got `AGENT_REVOKED`: open the unlocked screen (Exit kiosk with an exit code, or the corner gesture), tap
   **Re-enroll this device**, and scan the new QR. This works only while the kiosk is unlocked.

## Exit codes (v1.2.0)

`GET /agent/v1/policy` returns `supportPins: [{ id, label, alg: "pbkdf2-sha256", iterations, salt: b64url, hash: b64url(32 bytes) }]`:
the device PIN (id `device`) plus the store's exit codes. If `supportPins` is absent the agent falls back to the legacy single
`supportPin` (id `device`, label "Device PIN"). The agent derives PBKDF2-HMAC-SHA256 from the typed code (UTF-8) and compares
in constant time against **every** entry (no early exit, off the UI thread). Entries with another `alg` or `iterations` below
100000 are dropped. With no valid entry the exit is disabled and the screens say "No exit code set for this tablet. Ask your
Moonlit admin to add a store exit code in MyMoonlit." `reset_unlock_pin` and `policy_change` just trigger a policy refetch.

Lockout (persisted, survives reboots, one counter shared by all codes): the first 4 wrong codes are free; the 5th locks for
1 minute, and every further wrong code doubles the wait (2 min, 4 min, ...) up to 24 hours. A correct code resets the counter.

## Kiosk app, Setup screen and no WebView (v1.1.0)

There is **no WebView** in the agent. The kiosk is the separate native Passport OS app (`co.passportos.counter`),
installed automatically. `kiosk.fallbackUrl` in the policy is deprecated and ignored.

`GET /agent/v1/policy` returns `kioskApp { appId, packageName, versionCode, versionName }` (the catalog's stable release of
`policy.kiosk.package`) and heartbeat responses may add `kioskAppVersionCode`. When the app is missing, or the heartbeat's
version differs from the installed one, the agent refetches the policy and installs or updates through the existing
verified catalog download (SHA-256 and signing-cert checks, then a silent PackageInstaller session), retrying with backoff
(5 s doubling to 2 min). It never downgrades. A fresh install or update sends Home straight to the kiosk.

While the app is missing the tablet shows the **Setup screen**: #111111, the Moonlit dot, "Setting up your Moonlit Device",
live status ("Waiting for Passport OS to be approved in MyMoonlit", "Downloading Passport OS... 42%", "Installing Passport
OS...", "Needs confirmation on this tablet", "Install failed (code) - retrying in Ns" with a **Retry now** button), **Exit
kiosk** and **Device info** buttons (the same support entry points as the Device panel) and a compact device-info block.
Error codes are short (`SHA256_MISMATCH`, `CERT_MISMATCH`, `NETWORK`, `HTTP_404`, `INSTALL_<status>`, `install_timeout` ...)
and never include URLs or file contents.

### Install robustness (v1.2.1)

- A 1.2.0 field bug: `withTimeout` in `AppInstaller` threw `TimeoutCancellationException` (a `CancellationException`), which
  was rethrown as if the scope were cancelled, so the kiosk loop died silently on "Installing". Now a timeout (10 minutes)
  abandons the session and fails with `install_timeout`; only a really cancelled scope is rethrown
  (`rethrowIfScopeCancelled`), and the kiosk loop always retries with backoff.
- `STATUS_PENDING_USER_ACTION` launches the system's confirmation intent (new task) for a person at the tablet and reports
  `needs_user_action`; the install keeps waiting for the final status.
- Likely root cause of the hang (unverified): Play Protect's verification UI blocked by lock task. During an install the
  installed ones of `com.android.vending`, `com.google.android.gms`, `com.google.android.packageinstaller`,
  `com.android.packageinstaller`, `com.android.permissioncontroller` are added to the lock-task allowlist (reference
  counted), then the policy allowlist is restored in `finally`, and again on service start. `USER_ACTION_NOT_REQUIRED` stays.
- Heartbeat telemetry `install { package, versionCode, state, pct?, code?, message?, at }` while pending and once after the
  end (docs/AGENT.md section 5); `apps` now lists the kiosk and catalog packages with their installed versions.
- Setup + unlocked: `HomeRouter` now checks the unlocked session before "kiosk not installed", so Exit kiosk and a remote
  `support_session` show the unlocked grid and the Setup route does not re-enter lock task.
- A self-update through `update_app` stores the command id before committing and acks it on the next start (`done` if the
  installed versionCode reached the target, else `failed`).

## Action notices

Each command except `sync_now` / `refresh_telemetry` shows a translucent, non-focusable banner at the top
(`NoticeActivity`, started with the lock-task `ActivityOptions`; the agent package is lock-task permitted): the command's
`label` plus "- requested by <name> in MyMoonlit" when `requestedByName` is present. `reboot` counts down 10 s then reboots;
`wipe` shows a 15 s red warning and then still runs the ack/status re-check before `wipeData`; installs show "Installing
<app>..." then "<app> updated"; `lock` and `start_lost_mode` show 2 s before their own screens; everything else about 5 s.
Afterwards focus goes back to the kiosk app.

## Device panel (no code)

Lock task now allows the Home button (`LOCK_TASK_FEATURE_HOME`; notifications and global actions stay off). Because the agent
is the HOME app, a Home press while the kiosk runs shows the read-only **Device panel** instead of relaunching the kiosk
(a kiosk that exits within 3 s of launch is treated as a crash and relaunched; the agent's own internal relaunches skip the
panel). It shows asset tag and device name (from registration), serial, model, Android version and patch, agent version,
Passport OS version, Wi-Fi SSID/signal/IP, battery, free storage, last successful sync and the managed state. Never ICCIDs
or secrets. **Back to Passport OS** (also automatic after 60 s idle), **Sync now**, **Exit kiosk**. The panel itself needs no code.

## Exit kiosk (unlocked mode)

*Exit kiosk* (or the 7-tap corner gesture) asks for an exit code (see above). After a correct code the person picks **15
minutes, 1 hour or 4 hours**. The remote `support_session` command (`minutes: 5..240`) does the same without a code and is
labelled "MyMoonlit admin".

While unlocked the person can use the normal Android OS. Lock task is off (the lock-task allowlist is emptied and
`stopLockTask` is called), the status bar and notifications are enabled, and a persistent notification says **"Kiosk unlocked
by <label> — relocks at HH:MM"** with **Lock now** and **Extend** (adds the same duration again, capped at 4 hours from now; no
code needed while unlocked).

**HOME while unlocked.** The agent stays the persistent preferred HOME the whole time, and its HOME shows an unlocked screen:
the banner and countdown, **Device details**, Lock now, Extend, Settings, Wi-Fi, Sync now, Return to kiosk, and a **grid of every launchable app**
(the stock launcher, Settings, browsers, other apps). Why not clear the HOME preference and fall back to the stock Lenovo
launcher: with no preferred HOME Android shows a "Select home app" chooser, and the stock launcher's package is not known or
guaranteed on every tablet, so Home could land on a chooser or nothing. A grid we draw always exists, needs no change to the
device-owner HOME policy (so nothing can be left cleared if the agent dies mid-session), and Home always reaches it. The cost is
that the stock launcher UI itself is not shown. Apps are listed from `PackageManager` (`QUERY_ALL_PACKAGES` is already declared).

**User restrictions stay on** (no factory reset, add user, debugging, unknown sources and so on); this mode cannot unenroll,
release or factory reset. **Relock** happens on timeout, **Lock now**, a reboot, or a remote `policy_change` or `lock`. Relocking
clears the session, re-applies the lock-task allowlist and features, re-asserts the preferred HOME, disables the status bar again
per policy, restarts lock task and relaunches the kiosk app. Each session is sent once as heartbeat telemetry
`supportSession { startedAt, until, by: "pin" | "remote", codeId?, codeLabel? }` (updated if extended).

## Startup splash and `boot_logo.png`

On the first `HomeActivity` start after each boot (and on `BOOT_COMPLETED`, which also starts Home), a full-screen splash
shows for 2.5 s: background #111111 with `app/src/main/res/drawable-nodpi/boot_logo.png` centred, scaled down (never up) to
at most 40% of the screen width and 50% of its height, aspect preserved. The boot is identified by `Settings.Global.BOOT_COUNT`.

**To replace the logo**, overwrite `app/src/main/res/drawable-nodpi/boot_logo.png` (keep the name and the `drawable-nodpi`
folder) and rebuild. Recommended: a **1200x1200 transparent PNG**; any PNG up to 2944x1840 works. The committed file is a
placeholder (the Moonlit dot, #1AA2F8, 600 px, centred).

## Commands

- `clear_app_data` and `uninstall_app` take `{ "packageName": "<pkg>" }`. The agent refuses its own package, and
  `uninstall_app` also refuses system packages.
- After sending `received` and `running`, the agent reads the `status` in the ack response and aborts without executing if it is
  `cancelled` or `expired`. `wipe` is stricter: it needs a `running` ack response whose status is `running`, `approved`
  or `pending` before it calls `wipeData` (a missing status, an unreachable server or anything else means no wipe).
- Every command except `sync_now` and `refresh_telemetry` first shows an on-screen notice (see "Action notices").
- `support_session` (`{ minutes: 5..240 }`) unlocks the kiosk without a code (see "Exit kiosk").

## Testing on one spare tablet

Do this before touching any production tablet, and in this order:

1. Debug APK, ADB fallback, against a **dev** moonlitdms deployment. Confirm registration, asset tag, heartbeats in
   `mdmSnapshots` with `provider = "agent"`.
2. Push a policy and check each piece separately: lock task (including the Home button reaching the Device panel),
   restrictions, keyguard/status bar, stay-awake, HOME preference, kiosk launch and relaunch after the kiosk exits, and
   the Setup screen plus automatic kiosk install when the kiosk app is absent.
3. Run each safe/standard command, then `lock`, lost mode and stop lost mode.
4. Try the exit: Home, Exit kiosk, a device PIN and a store code, pick 15 minutes, open Settings and another app, press Home
   (the grid must appear), Extend, Lock now; also the remote `support_session` command, a remote `lock`/`policy_change` while
   unlocked, and a reboot while unlocked. Check the action notices for each command.
5. `install_app`/`update_app` with a catalog app, and with a deliberately wrong SHA-256 and a wrong signing cert
   (both must be refused).
6. Only then QR provisioning with a **release**-signed APK on a factory-reset tablet.
7. Last, on this spare tablet only: `release` and `wipe`.

Undo a test enrollment: `release` from the portal. If the tablet is wedged, `adb shell dpm remove-active-admin
company.moonlit.agent/.admin.MoonlitAdminReceiver` works only on debuggable builds, otherwise factory reset.

## Play Protect risk

Google Play Protect may warn about, or block, a sideloaded DPC. Headwind MDM reports blocks of custom builds in 2026.
This is **unverified for this app**, which is why step 1 above is mandatory on a spare tablet first. Mitigation if it
happens: register the app in a Google Play Console (one-time US$25) so Play Protect can verify it. That is a founder
decision.

## Device details (unlocked mode only, v1.3.0)

The unlocked home screen (after a correct exit code or a remote `support_session`) has a prominent **Device details** button.
It opens `DeviceDetailsActivity`, which fetches `GET /agent/v1/device-info` (device-signed like `/policy`) and shows
**Device**, **Store & assignment**, **Purchase & warranty** (warranty end with "Expires in N days" / "Expired"), **Insurance**
(insurer, coverage, dates, status, "Policy •••• 1234", broker, open claims) and **Data plans** (carrier, plan, number,
allowance, renewal, "SIM •••• 5678"), plus a live "This tablet, right now" block (battery, storage, Wi-Fi, Android, agent and
Passport OS versions). Missing fields read "Not recorded". There is a Refresh button, a loading state, and an error state
with Retry (friendly text, never a raw error; after a failed refresh the last good details stay on screen). The server never
sends full policy numbers, ICCIDs or IMEIs, money, notes or files, so none can be shown. The screen is not reachable from the
no-code Device panel; it checks the session every second and, once the session ends, closes itself and sends HOME to relock.
Calendar dates are shown as the stored UTC day. Formatting is unit-tested in `DeviceDetailsTest`.

## Agent 1.4.0: Store Lock, app lockdown, connectivity, live mode, Contact Moonlit

- **Naming:** the lock is "Store Lock"; staff press **Unlock** and enter a store unlock code ("Unlock this device", "Enter a store unlock code"). Internal identifiers keep their old names.
- **App lockdown** (`policy.apps`, `policy/AppLockdown.kt`, `AppLockdownRunner.kt`): with `mode: "allowlist"` every launchable app outside
  `allow` + catalog apps + the agent + the kiosk + Settings + the default keyboard is **suspended** (so the Play Store is suspended, not hidden).
  The agent tracks what it suspended (`suspendedPackages`) and only ever unsuspends those. `removeUnlisted` silently uninstalls non-system
  (no FLAG_SYSTEM / FLAG_UPDATED_SYSTEM_APP) apps outside the set. It re-runs on policy apply, on `PACKAGE_ADDED` (a receiver in the service)
  and on every app-check cycle. The unlocked app grid shows only allowed, non-suspended apps.
- **No `kiosk` in the policy (demo profile):** Home is the permanent app grid (`HomeRoute.OPEN_HOME`), there is no lock task and nothing to install.
- **Moonlit wallpaper** (`policy.moonlitWallpaper`): solid #111111 plus `boot_logo.png` at 40% width on home and lock, once per policy version.
- **Connectivity** (`net/NetworkMonitor.kt`): online (validated) / no_internet / offline. After 10 s not online, a Moonlit banner shows over the kiosk
  (in `CornerOverlay`) with "Wi-Fi" (the agent's own `WifiPanelActivity`) and "Try again"; "Back online" shows for 3 s. Setup has "Check now" and
  a "Wi-Fi" button. Pushed `wifiNetworks` are added with `WifiManager` (only networks the agent created are updated or removed; passwords are never stored).
- **Live mode** (`sync/LiveMode.kt`): `liveUntil` from heartbeat/commands responses; while live, poll every 2 s and heartbeat every 10 s, screen on or off.
- **Contact Moonlit** (`kiosk/HelpActivity.kt`, `help/HelpLogic.kt`): `POST /agent/v1/help`; queued in the Store when offline (max 3) and sent after the next good heartbeat.
- **Notices:** every banner and notice uses `Brand.cardBackground` (dark #111111 card, #1AA2F8 accent; red accent for warnings). Quicksand is not bundled as a font resource, so the system sans is used. A low-battery banner (15% or less, not charging) shows once per 15 minutes.

Not verified on hardware: suspension of the Play Store, silent uninstall, `WifiManager.addNetwork` under `no_config_wifi`, `WallpaperManager.setBitmap`
under `no_set_wallpaper`, banner windows over a locked kiosk, and the Wi-Fi panel inside lock task.

## Known gaps and things not verified without hardware

- Nothing has been run on a device. All Android-framework behavior below is written from the API docs only.
- The Device details screen (layout on a real tablet, the self-close on relock, and the live endpoint with real data) has not been run on a device; dates assume the server stores calendar days as UTC midnight.
- Provisioning flow (`GET_PROVISIONING_MODE`, `ADMIN_POLICY_COMPLIANCE`, admin extras delivery) on real Android 10 to 15.
- Everything in "Install robustness (v1.2.1)": whether adding the Play Protect packages to the lock-task allowlist is what
  unblocks the install, the confirmation intent while in lock task, and Exit kiosk from the Setup screen, are untested on hardware.
- Silent PackageInstaller install, self-update, and uninstall; `release` self-uninstall will ask the user to confirm
  because the app is no longer device owner by then.
- The 7-tap gesture over the kiosk relies on a transparent overlay window (`SYSTEM_ALERT_WINDOW`), which the agent tries to
  grant itself as device owner. If the system refuses, the gesture works only on agent screens (home, panel, setup).
- Home button in lock task (`LOCK_TASK_FEATURE_HOME`) reaching `HomeActivity` while the kiosk task is locked, and the panel
  heuristic (a kiosk older than 3 s when Home appears counts as a Home press), are untested on hardware.
- Emptying the lock-task allowlist ending lock task when unlocked, the status bar and notification being usable then, other
  apps launching from the grid and Home returning to the grid, and lock task re-entering at relock, are untested on hardware.
- The notice activity being allowed on top of a locked kiosk, staying non-focusable and not stealing touches, and the
  background activity-start rules for starting it from the service, are untested on hardware.
- Automatic kiosk install against the real catalog, `kioskApp` / `kioskAppVersionCode` field shapes (written to the shared
  contract only), progress percentages, and the splash timing and logo size on the 2944x1840 tablet.
- "Kiosk app running" (`kiosk.foreground`): uses UsageStats when the agent has usage access; otherwise it is an inference
  (lock task active, no agent screen visible, kiosk launched by the agent).
- `show_message` and lost mode start activities from a service; Android's background-activity-start rules may block this
  on some versions.
- Exit codes: PBKDF2-HMAC-SHA256 verifiers from `supportPins` (legacy `supportPin` fallback, see above); the old `adminUnlockPinHash` policy field
  is gone. PBKDF2 at 100000+ iterations runs once per code on a background thread; its latency on a real tablet with many codes is unmeasured.
- The `AGENT_REVOKED` re-enrollment path through the support screen, and re-provisioning extras arriving on an already
  registered device, are covered by JVM tests of the gate logic only.
- Location in the background depends on the location permissions being granted by device-owner policy and on location
  being enabled on the device.
- Agent 1.5.0 (Full unlock and the Moonlit switcher) has run on the JVM only (session, restriction, lockdown and switcher-list logic).
  Not verified on hardware: the right-edge handle and panel as TYPE_APPLICATION_OVERLAY windows over Chrome, YouTube and Play, Google sign-in
  once `no_modify_accounts` is lifted, Play installs once `no_install_apps` is lifted, unsuspending and re-suspending apps, and the
  reboot-while-unlocked path (boot id compare) coming back locked.
