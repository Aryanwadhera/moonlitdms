# moonlitdms

Moonlit's internal device management backend (Convex). No UI: MyMoonlit is the only dashboard.
- Contract: [docs/API.md](docs/API.md)
- Agent rules: [CLAUDE.md](CLAUDE.md)
- Env var names: [.env.example](.env.example) (values live only in the Convex env)

Dev: `pnpm install && pnpm dev` (`CONVEX_AGENT_MODE=anonymous` gives a local deployment). Tests: `pnpm typecheck && pnpm test`.
