# moonlitdms: rules for agents

This is Moonlit's **internal** device management backend: inventory, per-device insurance, data plans, files and MDM. It is a Convex project with **no UI**. **MyMoonlit is the only dashboard**; it calls this backend through `docs/API.md`. The full plan is at `~/.moonlit-brain/device-management-plan.md`.

## Non-negotiables
- **No secrets in git, PRs, chat or docs.** Env var NAMES only (`.env.example`). Never print env values, keys, tokens, policy numbers, ICCIDs or file contents to logs.
- **Every RPC op** goes through `convex/http.ts` → `lib/auth.ts` (`verifyRpc`), which checks the ES256 JWT, the `jti` replay check, the body hash and an admin role. It then dispatches to an `internal*` function that takes `actor: { sub, name, role }`. There are no public queries or mutations: everything is `internalQuery`, `internalMutation` or `internalAction`.
- **Every write and every sensitive read** (reveal, download) calls `audit(ctx, …)`. `meta` holds field NAMES only, never values of sensitive fields.
- **Sensitive fields** (policy numbers, ICCIDs) are stored sealed with `lib/crypto.ts`. Responses return only the last 4 characters, except for the explicit `reveal*` ops.
- **Files** are encrypted before storage. Never call `ctx.storage.getUrl` for device files.
- People are keyed on the Moonlit One `sub`, never email. Money is integer cents plus a currency. Dates are epoch ms. Enums are defined once in `convex/shared.ts`.
- Uniqueness (asset tag, serial, IMEI, ICCID, Passport id, MDM device name) is enforced in mutations among non-retired rows.
- Errors are thrown as `ConvexError({ code, message })` using codes from `docs/API.md`. Messages must be safe to show to the admin.
- **MDM**: all engine calls go through `convex/mdm/provider.ts` (the `MdmProvider` interface). Dev, preview and tests use the `fake` provider. `amapi` is only used when `MDM_PROVIDER=amapi`, which is prod only. Commands have tiers (`convex/mdm/catalog.ts`): protective and destructive ones need `actor.via === "portal"`, and destructive ones need approval by a different admin within 60 minutes (`docs/AGENT.md` section 2). API keys (`/api/v1/ext`) never reach protective or destructive ops.
- Do not change the Passport or MyMoonlit repos from here.

## Layout
- `convex/schema.ts`: core tables. `convex/mdm/schema.ts`: MDM tables, spread into the schema.
- `convex/shared.ts`: enums, `LIMITS`, the mime allowlist.
- `convex/lib/`: `auth.ts` (RPC verification), `crypto.ts` (seal, open, file encryption, HMAC), `audit.ts`, `errors.ts`, `tickets.ts`.
- `convex/http.ts`: `/api/v1/health`, `/api/v1/rpc`, `/files/upload`, `/files/download`, `/mdm/pubsub`.
- `convex/rpc.ts`: the op → handler dispatch table.
- `convex/devices.ts`, `locations.ts`, `insurance.ts`, `connections.ts`, `files.ts`, `audit.ts`, `reports.ts`, `crons.ts`.
- `convex/agent/*`: the Moonlit Agent provider (device endpoints, catalog, policies, enroll). `convex/apiKeys.ts` and `convex/ext.ts`: API keys.
- `convex/mdm/*`: `catalog.ts` (command tiers), `provider.ts`, `fake.ts`, `amapi.ts`, `enroll.ts`, `commands.ts`, `sync.ts`, `policies.ts`, `pubsub.ts`, `rpc.ts` (MDM ops, registered into the main dispatch).
- `tests/`: `convex-test` plus vitest (edge-runtime).

## Before every PR
`pnpm typecheck && pnpm test`, then `npx convex dev --once` against **dev** to confirm that the schema and functions deploy. **Never** `convex deploy` to prod without the founder's OK.
