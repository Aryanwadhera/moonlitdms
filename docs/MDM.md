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
- **Connected** means: `amapi`, the settings row has an `enterpriseName`; `fake`, a settings row exists. Every op except `mdm.status`, `mdm.connect.*` and the read-only `mdm.policies.list/get` throws `MDM_UNAVAILABLE` until then.
- **Policies.** `passport-kiosk-v1` is a template in `policies.ts` (`buildKioskPolicy`), seeded on first use. `mdm.policies.update` is two-step: the caller sends `confirm.assetTagOrKey === key` plus a reason. The engine validates, patches the provider, then bumps the version and audits `mdm.policy.update` with the changed top-level key NAMES only. A provider failure changes nothing. Concurrent edits are detected by version (`CONFLICT`).
- **Kiosk app.** `params.kioskPackage` picks the app (default placeholder `co.passportos.counter`). For the managed Google Play **web app** option (plan K1), create the web app at AMAPI (`enterprises.webApps.create`), pass its package as `kioskPackage` with `webApp: true`, and Chrome is added as `FORCE_INSTALLED`. Which option is used is still a founder decision (plan question 5).
- **Enrollment.** `mdm.enroll.create` needs an existing, non-retired device. It creates a one-time token (at most 60 minutes) with `additionalData={"assetId": <devices._id>}` and returns `qrPayload` and `expiresAt` once. `mdmEnrollments` keeps only metadata (policy, token resource name, expiry, creator). The token value and the QR are never stored, logged or audited. `mdm.enroll.revoke` deletes the token at the provider.
- **Commands.** `request` creates `awaiting_confirm` (deadline now + 2 min, phrase = asset tag, or `WIPE <assetTag>`). `confirm` needs the same `sub`, before the deadline, with the exact phrase. It then schedules `commands.execute` (an internal action that calls the provider) and the row goes `pending`, then `done` or `failed`. A wrong phrase or user does not consume the request. An expired request shows as `expired` immediately and is swept by `commands.expireStale`.
  - **Wipe guard.** Refused if the snapshot's `lastStatusReportAt` is within 10 minutes and the device status is not `lost`, unless `params.storeClosedOrLost === true`. It is checked at request and again at confirm. A successful wipe sets the device status to `params.afterStatus` (`retired` sets `retiredAt`) and clears the stale `mdmDeviceName`.
  - **Wipe revert (choice: revert, not apply-on-confirm).** AMAPI wipe (`devices.delete`) is accepted synchronously and a COMMAND notification may never arrive, so waiting for confirmation could leave a wiped device unretired forever. Instead the change applies when the command is marked `done`, and `finish` stores `prevStatus` and `prevMdmDeviceName` in the command `params`. If a later COMMAND error flips a `done` wipe to `failed`, `onOperation` restores the previous status and binding (the binding is skipped if another live device took that name, and nothing is reverted if the device was changed since) and audits `mdm.command.wipe.reverted`.
  - For AMAPI, `done` means the provider accepted the command. A later COMMAND Pub/Sub notification carrying an error flips it to `failed`.
  - Audited: `mdm.command.request`, `.confirm`, `.result`, `.cancel`.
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

`MDM_PROVIDER` is `fake` (default) or `amapi`. Anything else is treated as `fake`.

| | `fake` | `amapi` |
|---|---|---|
| Use | dev, preview, tests | prod only |
| State | in memory in `fake.ts` (`seedFakeDevice`, `simulateFakeEnrollment`, `fakeState.failNext`, `resetFake`) | Google |
| Connected when | an `mdmSettings` row exists for `fake` | the row has an `enterpriseName` |

State of the fake lives in one isolate, so a deployed dev backend has no devices of its own. It is meant for tests and for exercising the flow.

**amapi** env vars (names only): `AMAPI_SERVICE_ACCOUNT_JSON` (base64 of the key JSON), `AMAPI_PROJECT_ID` (optional, defaults to `project_id` in the key), `AMAPI_PUBSUB_TOPIC` (optional, enables notifications on enterprise create), `AMAPI_PUBSUB_AUDIENCE`, `AMAPI_PUBSUB_SERVICE_ACCOUNT`, `AMAPI_KEY_CREATED_AT` (optional). Shared: `MYMOONLIT_ORIGIN`, optional `MDM_KIOSK_PACKAGE` (the package used when seeding the policy).

- REST base `https://androidmanagement.googleapis.com/v1`. The access token (scope `androidmanagement`) is minted from an RS256 jwt-bearer assertion with `jose`, held in memory for one provider instance (one action run), and never stored or logged. Error messages carry only the HTTP status and Google's `error.message`.
- Endpoints: `signupUrls.create`, `enterprises.create`, `policies.patch`, `enrollmentTokens.create/delete`, `devices.list/get`, `devices.issueCommand` (LOCK, REBOOT, START_LOST_MODE, STOP_LOST_MODE, CLEAR_APP_DATA), and `devices.delete` for wipe (the AMAPI wipe).
- `normalizeDevice`, `commandBody`, `enrollmentTokenBody`, `wipeQuery` are pure and covered by fixture tests. The client takes an injectable `fetch`.
- Pub/Sub: the Bearer OIDC token is verified with `jose` against `https://www.googleapis.com/oauth2/v3/certs` (iss `https://accounts.google.com` or `accounts.google.com`, aud `AMAPI_PUBSUB_AUDIENCE`, email `AMAPI_PUBSUB_SERVICE_ACCOUNT`, `email_verified`). Unconfigured env fails closed. 401 on any auth failure, 200 after valid auth even for unknown or malformed bodies. The JWKS source is injectable (`handlePubsub(ctx, req, { jwks, env })`) for tests.

## Integration

These go in core files owned by the core workstream. They are not applied on the `mdm-engine` branch.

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

`convex/rpc.ts`: spread `mdmOps` from `./mdm/ops` into the dispatch table. `policies.list/get` and `unmatched.resolve` are `mutation` entries, `status`, `snapshot.get`, `unmatched.list` and `command.list` are `query`, and `connect.*`, `policies.update`, `enroll.*` are `action`.

`convex/_generated/api.d.ts` is regenerated by `npx convex dev`. On this branch it was edited by hand to add the `mdm/*` modules.

Unrelated to the snippets: `devices.get` can read `mdmSnapshots` by `deviceId` for its `mdm` field.

## Adding a provider (`agent` or `headwind`)

1. Implement `MdmProvider` from `provider.ts` in a new file (e.g. `agent.ts`) and add the name to `ProviderName`, `providerName()` and `getProvider()`.
2. Map the vendor's device record to `NormalizedDevice`. Required: a stable `name`. Strongly wanted: `serial`, `lastStatusReportAt`, battery, storage, `apps` (with the kiosk package), and an `assetId` carried through enrollment so that binding rule 2 works.
3. Operation mapping:
   - `createSignupUrl` / `createEnterprise`: for providers without a cloud tenant, return a fixed enterprise name. Keep it stateless like the fake (a stored settings row means "connected" for non-amapi providers: extend `connectedEnterprise()` in `util.ts`).
   - `upsertPolicy`: translate the Moonlit policy body (the AMAPI-shaped JSON in `policies.ts`) into the vendor's configuration. The stored body stays the source of truth.
   - `createEnrollment`: return the payload to render as a QR, with the expiry. It must never be persisted by the engine.
   - `issueCommand` / `wipe`: lock, reboot, lost mode and app-data clear. `wipe` is a factory reset.
4. **`agent` (Moonlit device-owner app, `company.moonlit.agent`).** The app is the device owner (`dpm set-device-owner` or QR) and runs lock-task mode for the kiosk app. It posts status to a Convex HTTP route that calls `sync.ingest` (`provider: "agent"`), and polls or receives commands that `issueCommand` / `wipe` enqueue (`lockNow`, `reboot`, `wipeData`). `listDevices` reads the agent's registry table.
5. **`headwind`.** `listDevices` / `getDevice` map to its device REST API, `issueCommand` to its push messages (kiosk, lock, reboot and wipe need the Premium tier), and `createEnrollment` to its enrollment QR.
6. Add a fixture-based normalizer test and run the shared binding and command tests against the new provider's fake.
