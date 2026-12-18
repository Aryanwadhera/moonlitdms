# MDM engine (Phases 2 and 3)

Provider-neutral device management for Moonlit's tablets. All code is in `convex/mdm/`. The contract is `docs/API.md` section 4.
Nothing here is public: every op is an internal function that `convex/rpc.ts` dispatches (see `convex/mdm/ops.ts`).

## How it works

```
MyMoonlit -> /api/v1/rpc -> mdmOps (ops.ts) -> internal functions
                                                 |
   connect.ts  policies.ts  enroll.ts  commands.ts  status.ts      (admin actions, audited)
                                                 |
                                   provider.ts  MdmProvider interface
                                    |                         |
                                 fake.ts                   amapi.ts
Pub/Sub push -> /mdm/pubsub (pubsub.ts) --+
15 min cron  -> sync.reconcile -----------+--> sync.ingestDevice (binding rules) -> mdmSnapshots / mdmUnmatched
```

- **Connect.** `mdm.connect.start` checks that `callbackUrl` is on `MYMOONLIT_ORIGIN` (compared by origin, not by prefix) and returns the signup URL. `mdm.connect.finish` creates the enterprise from the `enterpriseToken` and stores `enterpriseName` in `mdmSettings`. It then seeds and pushes `passport-kiosk-v1`.
- **Connected** means: `amapi`, the settings row has an `enterpriseName`; `fake`, a settings row exists. Every `amapi`/`fake` op except `mdm.status`, `mdm.connect.*`, `mdm.unmatched.list` and the read-only `mdm.policies.list/get` throws `MDM_UNAVAILABLE` until then. `agent` devices need no connection (`mdm.snapshot.get`, commands and approvals work without it).
- **Policies.** `passport-kiosk-v1` is a template in `policies.ts` (`buildKioskPolicy`), seeded on first use. `mdm.policies.update` is a destructive `policy_change` request (portal only; the caller sends `confirm.assetTagOrKey === key` plus a reason): nothing changes until a different admin approves it. On approval the engine patches the provider, then bumps the version and audits `mdm.policy.update` with the changed top-level key NAMES only. A provider failure fails the command and changes nothing. A policy that changed after the request fails the approval (the request is marked `failed`).
- **Kiosk app.** `params.kioskPackage` picks the app (default placeholder `co.passportos.counter`). For the managed Google Play **web app** option (plan K1), create the web app at AMAPI (`enterprises.webApps.create`), pass its package as `kioskPackage` with `webApp: true`, and Chrome is added as `FORCE_INSTALLED`. Which option is used is still a founder decision (plan question 5).
- **Enrollment.** `mdm.enroll.create` needs an existing, non-retired device. It creates a one-time token (at most 60 minutes) with `additionalData={"assetId": <devices._id>}` and returns `qrPayload` and `expiresAt` once. `mdmEnrollments` keeps only metadata (policy, token resource name, expiry, creator). The token value and the QR are never stored, logged or audited. `mdm.enroll.revoke` deletes the token at the provider.
- **Commands (every provider).** Tiers, the typed phrase, the allowed params and the supported providers per command live in one catalog, `convex/mdm/catalog.ts` (source of truth: `docs/AGENT.md` sections 2 and 8). The approval model:
  - `safe` (`sync_now`, `refresh_telemetry`, `ring`, `show_message`, `locate`, `relock`): queued at once (`pending`), no phrase.
  - `standard` (`reboot`, `restart_kiosk_app`, `install_app`, `update_app`): `pending` at once; the portal types the asset tag (an API key does not).
  - `protective` (`lock`, `start_lost_mode`, `stop_lost_mode`): `pending` at once; asset tag; **portal only** (`actor.via === "portal"`).
  - `destructive` (`wipe`, `release`, `clear_app_data`, `uninstall_app`, `reset_unlock_pin`, `reenroll`, `policy_change`, which also covers `mdm.policies.update`): the requester types `<TYPE> <assetTag>` (portal only) and the row waits as `awaiting_approval` for 60 minutes. `mdm.command.approve` needs a **different** `staff_admin` or `staff_owner`, `via: "portal"`, and the asset tag. Approved commands run from `approved`.
  - **Break-glass.** The same sub may approve its own request only when the requester is `staff_owner`, the token carries `soleAdmin: true`, and `selfApproveReason` is given (no waiting period since 2026-12-17). It writes `mdm.command.approve` and `approval.self` to the audit log.
  - Statuses: `awaiting_approval`, `approved`, `pending`, `received`, `running`, `done`, `failed`, `expired`, `rejected`, `cancelled`. An unapproved request past its deadline, and a `pending` or `approved` command not delivered in time (15 minutes for `safe`, 24 hours otherwise), read as `expired` at once; `commands.expireStale` (every 10 minutes) persists it.
  - Execution follows `devices.mdmProvider`. `amapi` and `fake` schedule `commands.execute` (a provider call) when the row becomes `pending` or `approved`; only `lock`, `reboot`, `start_lost_mode`, `stop_lost_mode`, `clear_app_data` and `wipe` exist there. `agent` leaves the row queued: the device takes it on its next heartbeat or poll and acks it (see `docs/AGENT.md`).
  - `policy_change` and `catalog_publish` have no `mdm.command.request`: `agent.policy.propose`, `agent.policy.assign` and `agent.catalog.finalize` create them (the approver's phrase is then the policy key, the asset tag for an assignment, or the package name). The server completes them on approval.
  - **Wipe guard.** Refused if the snapshot's `lastStatusReportAt` is within 10 minutes and the device status is not `lost`, unless `params.storeClosedOrLost === true`. It is checked at request and again at approval. A successful wipe sets the device status to `params.afterStatus` (`retired` sets `retiredAt`), clears the stale `mdmDeviceName`, and revokes the device's agent key.
  - **Wipe revert (choice: revert, not apply-on-approval).** AMAPI wipe (`devices.delete`) is accepted synchronously and a COMMAND notification may never arrive, so waiting for confirmation could leave a wiped device unretired forever. Instead the change applies when the command is marked `done`, and the completion stores `prevStatus` and `prevMdmDeviceName` in the command `params`. If a later COMMAND error flips a `done` wipe to `failed`, `onOperation` restores the previous status and binding (the binding is skipped if another live device took that name, and nothing is reverted if the device was changed since) and audits `mdm.command.wipe.reverted`.
  - For AMAPI, `done` means the provider accepted the command. A later COMMAND Pub/Sub notification carrying an error flips it to `failed`.
  - Audited: `mdm.command.request`, `.approve`, `.reject`, `.cancel`, `.result`, `approval.self`, `agent.command.ack`.
- **Sync.** Two inputs feed the same `ingestDevice`: Pub/Sub pushes (ENROLLMENT, STATUS_REPORT) and `sync.reconcile` (lists all devices, paged, 25 per mutation; a no-op when not connected; records `lastReconcileAt` / `lastReconcileError`). Snapshots only move forward: an older `lastStatusReportAt` never replaces a newer one.

## Binding rules (`sync.ingestDevice`, plan section 6 step 4)

In order, the first hit wins:
1. `devices.mdmDeviceName === device.name`.
2. `enrollmentTokenData.assetId` (the `devices._id` carried through enrollment), if that asset is not retired. If the hardware serial belongs to a **different** non-retired asset, nothing is bound and the device goes to `mdmUnmatched` with a reason.
3. The hardware serial, normalized like `serialNorm`. Exactly one non-retired asset must match, and it must not already be bound to another MDM device (otherwise `mdmUnmatched`).
4. No match goes to `mdmUnmatched` (`mdm.unmatched.list`; resolved with `mdm.unmatched.resolve` to an asset or `"ignore"`; an ignored device is not re-queued).

On a bind, the engine fills **empty** `imei` and `wifiMac` on the asset (an IMEI owned by another non-retired asset is not copied). It never overwrites an identity field. Differences between the asset and the hardware (`serial`, `imei`, `wifiMac`) are recorded as names in `mdmSnapshots.identityMismatch`. The first bind is audited as `mdm.device.bind` and consumes the matching enrollment. `kioskAppInstalled` is true when the policy's KIOSK package is in `applicationReports`.

## Field caveats (plan section 8)

- **Lag.** AMAPI status reports are not real time and can lag by hours. Pub/Sub is faster than the 15-minute reconcile but still best effort. UIs should show `lastStatusReportAt` and "as of" times (`batteryAt`).
- **"Kiosk running" is not a signal.** AMAPI has no field for it. The engine exposes only `kioskAppInstalled` plus `policyCompliant`. Do not label this "running" until Phase 4 (the Passport heartbeat).
- **Web-app kiosk** shows Chrome's version in `appVersions`, not Passport's web build.
- Wi-Fi tablets have no IMEI. Battery and free storage come from the latest `BATTERY_LEVEL_COLLECTED` / `INTERNAL_STORAGE_MEASURED` event.
- `keyAgeDays` comes only from the optional `AMAPI_KEY_CREATED_AT` (ISO date), because service-account JSON keys carry no creation date.

## Providers

`devices.mdmProvider` says who executes a device's commands: `agent`, `amapi` or `fake`. `MDM_PROVIDER` (`fake`, default, or `amapi`) only selects the cloud provider for the `amapi`/`fake` devices. Anything else is treated as `fake`.

| | `fake` | `amapi` | `agent` |
|---|---|---|---|
| Use | dev, preview, tests | prod only | production tablets (Moonlit Agent, device owner) |
| State | in memory in `fake.ts` | Google | Convex tables `agentDevices`, `agentApps`, `agentAppVersions`, `agentPolicies`, `agentEnrollments` |
| Connected when | an `mdmSettings` row exists | the row has an `enterpriseName` | always (no cloud tenant; the `mdm.*` reads and commands work without `mdm.connect.*`) |
| Commands | `lock`, `reboot`, lost mode, `clear_app_data`, `wipe` | the same | all of `docs/AGENT.md` section 8 |
| Binding | `mdmDeviceName` = provider name | the same | `mdmDeviceName` = the `agentDevices` id; `mdmProvider = "agent"` |

State of the fake lives in one isolate, so a deployed dev backend has no devices of its own. It is meant for tests and for exercising the flow.

**agent.** Code in `convex/agent/**` (device endpoints `/agent/v1/*` in `http.ts`, device JWT in `auth.ts`, telemetry in `telemetry.ts`, binding and ack in `core.ts`, QR in `enroll.ts`, APK catalog in `catalog.ts`, policies in `policies.ts`). Notes:
- Agent policies live in their own table, `agentPolicies` (key, body, version). They are not in `mdmPolicies`, whose bodies are AMAPI-shaped and pushed to Google. `passport-kiosk-agent-v1` is seeded on first use from `util.ts` (`requiredApps` starts empty because catalog app ids do not exist yet; the support PIN is per device (`agentDevices.supportPin`), never in the policy).
- A heartbeat replaces the device's `mdmSnapshots` row (`provider: "agent"`), adding the agent fields (kiosk lock-task and foreground, network, SIMs, memory, uptime, location, errors). `mdm.snapshot.get` adds a derived `kioskRunning` (lock task and foreground, and a report within 3 minutes).
- SIM ICCIDs reported by the device are hashed (`DMS_ICCID_HMAC_KEY`) and matched against `deviceConnections.iccidHash` only. The snapshot keeps the last 4 digits and a `match` of `matched`, `other_device`, `unregistered` or `unknown`; `identityMismatch` gets `simIccid` for `other_device`, or for `unregistered` when the device has a registered plan. The full number is never stored.
- Location is stored only when the device sends it (and from a `locate` result); the last known value stays until a newer one arrives.
- Register binding is in `core.register`: token asset first (a differing hardware serial is `identityMismatch`, never overwritten), else the serial, else `agent.autocreate`. A serial that belongs to another asset returns CONFLICT, queues `mdmUnmatched` (`provider: "agent"`, dismiss only: enroll again after fixing it) and leaves the token unused.
- Wipe: the agent acks `running` first; the `agent settle wipes` cron (every 5 minutes) finishes it as `done` once the agent has been silent for 5 minutes. `release` is `done` on the agent's ack and unenrolls the device. Both end the agent key.
- The APK catalog trusts the declared signing-cert SHA-256 (the APK itself is not parsed); `finalize` re-hashes the blob in 1 MiB slices and checks the zip header. The enrollment QR needs a stable agent release.
- Env names: `DMS_APIKEY_HMAC_KEY` (API-key secrets). `CONVEX_SITE_URL` is set by Convex and goes into the QR as `dmsUrl`.

**amapi** env vars (names only): `AMAPI_SERVICE_ACCOUNT_JSON` (base64 of the key JSON), `AMAPI_PROJECT_ID` (optional, defaults to `project_id` in the key), `AMAPI_PUBSUB_TOPIC` (optional, enables notifications on enterprise create), `AMAPI_PUBSUB_AUDIENCE`, `AMAPI_PUBSUB_SERVICE_ACCOUNT`, `AMAPI_KEY_CREATED_AT` (optional). Shared: `MYMOONLIT_ORIGIN`, optional `MDM_KIOSK_PACKAGE` (the package used when seeding the policy).

- REST base `https://androidmanagement.googleapis.com/v1`. The access token (scope `androidmanagement`) is minted from an RS256 jwt-bearer assertion with `jose`, held in memory for one provider instance (one action run), and never stored or logged. Error messages carry only the HTTP status and Google's `error.message`.
- Endpoints: `signupUrls.create`, `enterprises.create`, `policies.patch`, `enrollmentTokens.create/delete`, `devices.list/get`, `devices.issueCommand` (LOCK, REBOOT, START_LOST_MODE, STOP_LOST_MODE, CLEAR_APP_DATA), and `devices.delete` for wipe (the AMAPI wipe).
- `normalizeDevice`, `commandBody`, `enrollmentTokenBody`, `wipeQuery` are pure and covered by fixture tests. The client takes an injectable `fetch`.
- Pub/Sub: the Bearer OIDC token is verified with `jose` against `https://www.googleapis.com/oauth2/v3/certs` (iss `https://accounts.google.com` or `accounts.google.com`, aud `AMAPI_PUBSUB_AUDIENCE`, email `AMAPI_PUBSUB_SERVICE_ACCOUNT`, `email_verified`). Unconfigured env fails closed. 401 on any auth failure, 200 after valid auth even for unknown or malformed bodies. The JWKS source is injectable (`handlePubsub(ctx, req, { jwks, env })`) for tests.

## Integration (historical)

These were the integration steps for the core files. They are all applied now (`http.ts`, `crons.ts`, `rpc.ts`); the cron also settles agent wipes.

`convex/http.ts` (next to the other routes):
```ts
import { mdmPubsub } from "./mdm/pubsub";
http.route({ path: "/mdm/pubsub", method: "POST", handler: mdmPubsub });
```

`convex/crons.ts`:
```ts
crons.interval("mdm reconcile", { minutes: 15 }, internal.mdm.sync.reconcile, {});
// optional: tidy unconfirmed command requests (the API already reports them as expired)
crons.interval("mdm expire commands", { minutes: 10 }, internal.mdm.commands.expireStale, {});
```

`convex/rpc.ts`: spread `mdmOps` from `./mdm/ops` into the dispatch table. `policies.list/get` and `unmatched.resolve` are `mutation` entries, `status`, `snapshot.get`, `unmatched.list` and `command.list` are `query`, and `connect.*` and `enroll.*` are `action`, and `policies.update` is a `mutation` (the provider patch runs in a scheduled action after approval).

`convex/_generated/api.d.ts` is regenerated by `npx convex dev`. On this branch it was edited by hand to add the `mdm/*` modules.

Unrelated to the snippets: `devices.get` can read `mdmSnapshots` by `deviceId` for its `mdm` field.

## Adding a provider (`headwind`)

1. Implement `MdmProvider` from `provider.ts` in a new file and add the name to `ProviderName`, `providerName()` and `getProvider()`. (`agent` does not use this interface: it is pull-based, see above.)
2. Map the vendor's device record to `NormalizedDevice`. Required: a stable `name`. Strongly wanted: `serial`, `lastStatusReportAt`, battery, storage, `apps` (with the kiosk package), and an `assetId` carried through enrollment so that binding rule 2 works.
3. Add the provider's command types to `providers` in `convex/mdm/catalog.ts`. `headwind`: `listDevices` / `getDevice` map to its device REST API, `issueCommand` to its push messages (kiosk, lock, reboot and wipe need the Premium tier), and `createEnrollment` to its enrollment QR.
4. Add a fixture-based normalizer test and run the shared binding and command tests against the new provider's fake.
