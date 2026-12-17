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
| `kiosk` | `HomeActivity`, support PIN/screen, lost mode, message screen, corner-tap overlay |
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
2. only when the stored agent got `AGENT_REVOKED`: open the support screen (corner gesture + support PIN), tap
   **Re-enroll this device**, and scan the new QR. This works only inside the 5-minute support session.

## Support PIN

The corner gesture (7 taps, bottom right) only does anything when the server has sent a support PIN. `GET
/agent/v1/policy` returns `supportPin = { alg: "pbkdf2-sha256", iterations, salt: b64url, hash: b64url(32 bytes) }` next to the
policy. The agent derives PBKDF2-HMAC-SHA256 from the typed PIN (UTF-8) and compares in constant time. It **refuses** any other `alg` and any
`iterations` below 100000 (such a verifier counts as "no PIN"). With no (valid) `supportPin`, the support exit is disabled.
`reset_unlock_pin` just triggers a policy refetch; the new PIN arrives as the new `supportPin`.

Lockout (persisted, survives reboots): the first 4 wrong PINs are free; the 5th locks for 1 minute, and every further
wrong PIN doubles the wait (2 min, 4 min, ...) up to 24 hours. A correct PIN resets the counter.

## Commands

- `clear_app_data` and `uninstall_app` take `{ "packageName": "<pkg>" }`. The agent refuses its own package, and
  `uninstall_app` also refuses system packages.
- After sending `received` and `running`, the agent reads the `status` in the ack response and aborts without executing if it is
  `cancelled` or `expired`. `wipe` is stricter: it needs a `running` ack response whose status is `running`, `approved`
  or `pending` before it calls `wipeData` (a missing status, an unreachable server or anything else means no wipe).
- The kiosk fallback WebView (`fallbackUrl`, https only) blocks navigation to any other host, has file and content access
  disabled, no JavaScript interface, and remote debugging only in debug builds.

## Testing on one spare tablet

Do this before touching any production tablet, and in this order:

1. Debug APK, ADB fallback, against a **dev** moonlitdms deployment. Confirm registration, asset tag, heartbeats in
   `mdmSnapshots` with `provider = "agent"`.
2. Push a policy and check each piece separately: lock task, restrictions, keyguard/status bar, stay-awake,
   HOME preference, kiosk launch and relaunch after the kiosk exits, `fallbackUrl` when the kiosk app is absent.
3. Run each safe/standard command, then `lock`, lost mode and stop lost mode.
4. Try the support exit: 7 taps in the bottom-right corner, PIN, 5-minute window, Wi-Fi settings, return to kiosk.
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

## Known gaps and things not verified without hardware

- Nothing has been run on a device. All Android-framework behavior below is written from the API docs only.
- Provisioning flow (`GET_PROVISIONING_MODE`, `ADMIN_POLICY_COMPLIANCE`, admin extras delivery) on real Android 10 to 15.
- Silent PackageInstaller install, self-update, and uninstall; `release` self-uninstall will ask the user to confirm
  because the app is no longer device owner by then.
- The 7-tap gesture over the kiosk relies on a transparent overlay window (`SYSTEM_ALERT_WINDOW`), which the agent tries to
  grant itself as device owner. If the system refuses, the gesture works only on agent screens (home/fallback WebView).
- "Kiosk app running" (`kiosk.foreground`): uses UsageStats when the agent has usage access; otherwise it is an inference
  (lock task active, no agent screen visible, kiosk launched by the agent).
- `show_message` and lost mode start activities from a service; Android's background-activity-start rules may block this
  on some versions.
- Support PIN: PBKDF2-HMAC-SHA256 verifier from `supportPin` only (see above); the old `adminUnlockPinHash` policy field
  is gone. PBKDF2 at 100000+ iterations runs on a background thread; its latency on a real tablet is unmeasured.
- The `AGENT_REVOKED` re-enrollment path through the support screen, and re-provisioning extras arriving on an already
  registered device, are covered by JVM tests of the gate logic only.
- Location in the background depends on the location permissions being granted by device-owner policy and on location
  being enabled on the device.
