# Pre-release audit

Review of **localagent-box** ahead of open-sourcing and public discussion. Identifies areas to fix or clean up before release. Does not include implemented changes — use this as a checklist.

**Status key:** Open · Partial · Done  
**Last verified:** 2026-07-10 against current `main`

---

## Critical — fix before announcing

### 1. No `LICENSE` file — Done

MIT `LICENSE` is present (Copyright 2026 Damian Karzon), matching `package.json` `"license": "MIT"`.

---

### 2. Security model is underspecified and risky if exposed — Open

The server listens on **`0.0.0.0`** and many sensitive endpoints require **no authentication**:

| Unauthenticated access | What leaks |
|------------------------|------------|
| `GET /api/v1/config` | GitHub App ID, installation ID, Ollama URL, webhook URL |
| `GET /api/v1/agents`, `GET /agents/:id` | All agent metadata, prompts, branches |
| `GET /agents/:id/logs`, `/messages`, `/events` (SSE) | Full transcripts, tool output, code context |
| `GET /agents/:id/git-status` | Changed file paths |
| `GET /agents/:id/pull-request` | Can refresh PR state from GitHub |

Mutations (create agent, finish, delete, config changes) require Bearer auth, but **reads are wide open** — likely for UI/SSE convenience (`EventSource` cannot send headers; see `client/src/hooks/useAgentEvents.ts`).

Additional concerns:

- **Default token** `localagent-box` is baked into Dockerfile, docker-compose, UI (`client/src/hooks/useApiToken.tsx`), and README.
- Production guard only fires when `NODE_ENV=production`; Docker does **not** set that, so the default token can ship in “production” containers.
- Agent IDs are **12 hex chars** (`crypto.randomUUID().replace(/-/g, '').slice(0, 12)` in `agent.service.ts`) — guessable if the service is reachable.
- No `SECURITY.md`.

**Why it matters:** Anyone on the LAN (or internet, if port-forwarded) can read agent work, prompts, and repo metadata without a token. Needs a clear **threat model** (“trusted local network only”) and ideally hardening: auth on reads, SSE ticket endpoint, fail startup without `API_TOKEN` in Docker, document reverse-proxy requirements.

**Suggested changes:**

- Add `SECURITY.md` documenting deployment assumptions and hardening options.
- Require non-default `API_TOKEN` in Docker (or set `NODE_ENV=production` in the image).
- Consider SSE auth via short-lived ticket endpoint instead of fully open reads.
- Document that the service must not be exposed to the public internet without a reverse proxy and additional auth.

---

### 3. GitHub App setup is undocumented — Done

Added [`docs/github-app-setup.md`](./github-app-setup.md) with step-by-step app creation, permission scoping, installation, private key generation, and config wiring, linked from the README's new "GitHub App setup" section.

Original problem statement, kept for context: README used to end with an unchecked item: “Document Github App install process.” No `docs/github-app-setup.md`. The API and Settings UI assume operators know how to create an app, install it, and paste a PEM key — but there was no step-by-step guide (permissions, webhook settings, org vs user install, etc.).

**Why it matters:** This is the main setup friction; without docs, first-run failure is likely and public posts will generate support noise.

**Suggested changes:**

- Add `docs/github-app-setup.md` (or a README section) covering app creation, required permissions, installation, and config fields.

---

### 4. Personal / dev artifacts committed to the repo — Partial

| Path | Issue | Status |
|------|--------|--------|
| `.opencode/opencode.json` | Referenced `@tarquinen/opencode-dcp@latest` and the skills directory — author-specific dev config | **Done** (plugin and skills entries removed) |
| `.localagent-box/loop-plan.md` | Internal planning note | **Done** (removed) |
| `client/src/pages/RepositoriesPage.tsx` | Placeholder `dkarzon` | **Done** (now `your-org`) |
| `client/src/pages/AgentSessionsPage.tsx` | Example `dkarzon/localagent-box` | **Done** (now `your-org/your-repo`) |

**Why it matters:** First impressions; new users may think ponytail plugins/skills are required. Personal placeholders look unfinished.

**Suggested changes:**

- Remove or gitignore dev-only OpenCode config; ship a neutral `config/opencode.default.json` only.
- Replace personal placeholders with generic examples (`your-org`, `your-repo`).
- Move internal planning notes out of the tracked tree or into `docs/` with clear “historical” labeling.

---

## High — polish before public launch

### 5. README quality and structure — Done

- Internal build checklist moved to [`docs/pre-release-checklist.md`](./pre-release-checklist.md); README no longer contains it.
- Tagline no longer references “Cursor Cloud Agent” — reworded to neutral, self-hosted-tool language, plus an explicit "What this is (and isn't)" section noting it's an independent project.
- Added **Architecture**, **Security**, **GitHub App setup**, and **Troubleshooting** sections to the README (Security and GitHub App sections link out to `SECURITY.md` and `docs/github-app-setup.md` respectively for full detail).

---

### 6. No test or lint CI — Open

There are **14 server test files** (`npm test`) and a Docker publish workflow (`.github/workflows/docker-publish.yml`), but **no workflow runs tests on PRs**. No ESLint/Prettier config. No `.github/workflows/ci.yml`.

**Why it matters:** External contributors cannot tell if PRs are safe; regressions will slip through.

**Suggested changes:**

- Add `.github/workflows/ci.yml` running `npm run build`, `npm test`, and optionally `npm run build:ui`.
- Add ESLint + Prettier (or document intentional omission).

---

### 7. Stale internal documentation — Done

`docs/architecture-recommendations.md` is **gone** (was stale: “zero tests,” “no graceful shutdown,” etc.).

Added [`docs/README.md`](./README.md) as an index that separates **user docs** (GitHub App setup, repo config, security, main README) from **design history** (this audit, the pre-release checklist, and the remaining `*.plan.md` files), so the plan files are now clearly labeled as historical rather than left to read like undifferentiated sprint notes.

---

### 8. Hidden / undocumented config behavior — Done

`autoCreatePullRequest` was already present in server `PublicConfig` (this item was stale on that point) but was missing from the client entirely; `systemPrompt` was missing from the client as well. Both are now wired end-to-end:

- Added `systemPrompt` and `autoCreatePullRequest` to client `AppConfig` and `CONFIG_FIELDS` (`client/src/api/types.ts`).
- Added a **Default System Prompt** field to the Settings **OpenCode** card, and an **Auto-create pull request when an agent completes** checkbox in a renamed **Pull requests & review** card (previously "Code review") in `client/src/pages/SettingsPage.tsx`, both wired to load/save through `PUT /api/v1/config`.
- Documented every `PublicConfig` field in the README's [Config fields](../README.md#config-fields) table, including the previously-undocumented `autoCreatePullRequest`, `autoReviewPullRequests`, and `reviewModel`, plus the per-agent `autoCreatePullRequest` override in [Create-agent body](../README.md#create-agent-body).

---

### 9. Duplicated code between client and server — Open

`resolve-tool-call-id.ts` is still **byte-for-byte identical** in `src/lib/` and `client/src/lib/`. Client and server also maintain **parallel type definitions** (`AppConfig`, agent types) that already drift (e.g. client `AppConfig` omits `systemPrompt`).

**Why it matters:** Bug fixes must be applied twice; types will keep diverging.

**Suggested changes:**

- Extract shared types/utilities to a small `shared/` package, or generate client types from server OpenAPI/schema.
- At minimum, add a comment linking the duplicate files and a CI check that they stay in sync.

---

## Medium — maintainability and ops

### 10. JSON file persistence without concurrency safety — Open

State lives in `config.json`, `repos.json`, `agents.json` via synchronous read/write (`src/lib/json-store.ts`). Main process and worker child processes both update agent records (`src/domains/agents/worker/agent-state-writer.ts`). No file locking or atomic rename writes.

**Why it matters:** Under concurrent agents or crash mid-write, corruption is possible.

**Suggested changes:**

- Document as a v1 limitation in README/SECURITY, or implement atomic writes (write temp + rename) and optional file locking.

---

### 11. Deprecated shims still exported — Open

- `src/domains/agents/agent.service.ts` — `@deprecated Use createAgentService` (`createAgentManager`)
- `src/domains/repos/repo.service.ts` — `@deprecated Use createRepoService` (`createRepoManager`)
- `src/integrations/opencode/event-mapper.ts` — deprecated mapper function
- `src/workers/agent-worker.ts` — re-export shim for entrypoint

**Why it matters:** Public repos benefit from clean public APIs; dead aliases confuse new contributors.

**Suggested changes:**

- Remove deprecated exports or schedule removal in a changelog before v1.0.

---

### 12. OpenCode version pinning inconsistency — Done

README's local-dev prerequisites now pin `opencode-ai@v1.18.18`, matching the Dockerfile. Still no documented upgrade policy for bumping this version in both places together.

---

### 13. Manual verification scripts undocumented — Open

`scripts/verify-event-mapper.ts`, `verify-tool-call-id.ts`, `verify-transcript-history.ts` are not wired into `package.json` or CI.

**Suggested changes:**

- Add npm scripts or fold into the test suite; mention in CONTRIBUTING.

---

### 14. Large design artifact in repo — Open

`docs/designs.pen` is still ~9,750 lines (~516 KB).

**Suggested changes:**

- Consider gitignoring, LFS, or hosting design files outside the main repo if they bloat clones.

---

### 15. Ponytail agent skills in the repo — Done

Six ponytail skills used to live in the repo, referenced from `.opencode/opencode.json`. They were **internal agent tooling**, not product features. The skills directory is gone and the `skills.paths` entry was removed from `.opencode/opencode.json` (v1 7.3).

**Why it matters:** OSS visitors may think they need ponytail to run the project.

**Suggested changes:**

- Document as maintainer-only dev tooling, or move to a separate repo / `.gitignore`.

---

## Lower — nice to have for OSS maturity

| Item | Status | Notes |
|------|--------|--------|
| **CONTRIBUTING.md** | Open | Missing; was listed as TODO in pre-release checklist (file itself also missing) |
| **SECURITY.md** | Open | Document threat model, how to report issues, deployment guidance |
| **CODE_OF_CONDUCT** | Open | Standard for community projects |
| **`package.json` metadata** | Open | Missing `repository`, `author`, `homepage`, `bugs` |
| **Client tests** | Open | None in project source (only dependency tests under `node_modules`) |
| **Webhook SSRF** | Open | Operator-set `webhookUrl` can POST to internal URLs; document or restrict |
| **Docker metadata tags** | Open | Workflow sets both `latest` and run-number tags — document image tagging policy |

---

## What already looks solid

Worth calling out so the public narrative stays balanced:

- **Secret hygiene:** GitHub keys masked in GET config; `redactSecrets` on error paths.
- **Input validation:** Branch names, repo names, URLs validated in `src/lib/validation.ts`.
- **Factory-based DI:** Services are testable with injected `fs`/`spawn`.
- **Test coverage:** Meaningful unit tests for agent flows, loop config, PR generation, OpenCode config (14 server test files).
- **Docker basics:** Multi-stage build, non-root user, volume-backed data.
- **README API reference:** Thorough curl examples for the batch and review modes (written when the interactive and loop modes still existed; both were removed in v1).
- **Production token guard:** Exists when `NODE_ENV=production` (needs Docker alignment).
- **Graceful shutdown:** Implemented in `server.ts` (SIGTERM/SIGINT).
- **License:** Root `LICENSE` (MIT) present and aligned with `package.json`.
- **Dev artifact cleanup (partial):** `.localagent-box/loop-plan.md` and stale `architecture-recommendations.md` removed.

---

## Suggested pre-release order

1. Add **`SECURITY.md`** (done), GitHub App setup guide (done); remove remaining dev artifacts (`.opencode/opencode.json` done) — personal placeholders in client pages fixed. (`LICENSE` done.)
2. Decide and document the **auth/threat model** (done via `SECURITY.md`); align Docker with production token requirements (still open — Docker doesn't set `NODE_ENV=production`).
3. Clean **README** — done (internal checklist removed; Security, Architecture, GitHub App, and Troubleshooting sections added).
4. Add **CI test job** (still open); `docs/README.md` index for remaining plan files — done.
5. Expose or document hidden config (`autoCreatePullRequest`, `systemPrompt` in UI) — done; dedupe shared client/server code when practical (still open).

---

## Related docs

- [README.md](./README.md) — docs index (user docs vs. design history)
- [github-app-setup.md](./github-app-setup.md) — GitHub App creation and configuration guide
- [pre-release-checklist.md](./pre-release-checklist.md) — original internal build checklist, moved out of the main README
- [DESIGN.md](./DESIGN.md) — UI/design tokens
- Plan / history notes still in-tree: `initial-build.plan.md`, `loop-verb-models.plan.md`, `pr-code-review.plan.md`, `one-shot-batch-options.md`
