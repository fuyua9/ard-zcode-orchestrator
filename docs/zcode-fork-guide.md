# Forking ZCode into a headless, scriptable variant (`hmcode`)

> Bilingual technical guide. 中文为主、英文术语保留。
> Goal: turn the open-source **ZCode** desktop app into a **local fork (`hmcode`)** that a
> router can drive completely from the command line — no AX automation, no browser, no cloud relay,
> usable while the machine is locked.

The fork keeps upstream behavior intact and adds a thin control/locality layer. Three pieces make
`hmcode` headless-controllable:

1. a **`local-ctl` Unix socket RPC**,
2. **external read-only SQLite telemetry**, and
3. an **isolated data root with a single-source-of-truth (SSOT) `provider_config.json`**.

---

## 1. `local-ctl` Unix socket RPC

The upstream ZCode desktop exposes its agent runtime as an Electron host process with a
`desktop-continuous` V4 pipeline. The fork adds a local control socket so external processes can
call that pipeline directly:

- Socket file: `~/.hmcode/.zcode/local-ctl.sock`, permissions `0600` (owner-only).
- Transport: newline-delimited JSON requests/responses over a `node:net` Unix socket.
- No JWT, no OAuth handshake, no cloud round-trip — the request lands in the **already-running**
  `hmcode.app` host process and streams back in real time.

Core actions (see `skills/antigravity-command-hmcode/scripts/hmcode_ctl.mjs`):

| Action | Purpose |
|---|---|
| `createSession` | Open a new agent session with the routed model + prompt. |
| `sendMessage` | Append a turn to an existing session (also resumes old ZCode `sess_*` IDs). |
| `getSnapshot` | Read a live `ConversationSnapshot`: `phase`, `pendingInteractions`, `queue`, `workflowRuns`. |
| `approve` | 0-AX approval of a `CreateWorkflow` / permission card. |
| `stop` | Cancel/abort a running session or workflow. |
| `watch` | Stream until the session settles, with a **bounded multi-grace active window**. |

### The `watch` grace window (why it matters)

Long-reasoning models (e.g. GLM-5.4) can go silently quiet for minutes while "thinking". A naive
60-second stall cutoff would kill a perfectly healthy run. The fork's `watch` uses a **derived
active window** instead (`computeWatchActiveWindowMs`):

- The "still active" window **scales with `--stall-sec`**, clamped to `[60s, 240s]`.
- Each grace extension adds `+120s` up to a hard ceiling (`maxWatchSec`), so a genuinely dead
  session past the window — or past the ceiling — still ends and can be abandoned.
- `grace(150s/216s/239s) === true`, `grace(240s+) === false`: thinking gaps are covered, zombies
  are not. This is regression-locked by GT case `gt_hmcode_watch_grace_covers_glm_thinking_gap`.

```bash
HM=$HOME/.agents/skills/antigravity-command-hmcode/scripts/hmcode_ctl.mjs
node "$HM" ping                                   # ensure the local-ctl socket is up (auto-launches app)
node "$HM" create --prompt-file task.txt --tier core
node "$HM" snapshot <sessionId>                   # live phase / queue / workflowRuns
node "$HM" approve <sessionId>                     # 0-AX approve a blocked workflow card
node "$HM" watch <sessionId> --stall-sec 360 --out out.md --timeout 5400
```

---

## 2. External read-only SQLite telemetry

`hmcode` shares ZCode's underlying database (`~/.zcode/cli/db/db.sqlite`) so existing sessions are
visible and resumable with zero migration. The controller reads it **strictly read-only** so it can
never corrupt a live writer:

- Opened with `file:<db>?mode=ro` (URI read-only) — see `hmcode_ctl.mjs` around line 329.
- Read-only telemetry feeds capacity weighting: per-pool measured concurrency / error rate over the
  last ~30 minutes, cached in `~/.hmcode/.zcode/ard-capacity-profile.json` (v4, 15-minute TTL).
- When the DB has no live `-wal`/`-shm` sidecars it can be opened `immutable` for a fast, lock-free
  read.

### Peer task-index sharing

The fork adds a **peer task index import** layer (`session/peerTaskIndexImport.ts`,
`session/taskIndexRepo.ts` in the upstream tree), so the local variant can surface task indexes
produced by a peer ZCode-family app without copying sessions or mutating the other app's DB.
This is what lets a second variant app (e.g. an official ZCode next to `hmcode`) show up as a
*read-only* index source rather than a competing writer.

> In short: read the DB read-only, cache derived metrics locally, never write to the shared
> `db.sqlite` from the telemetry path.

---

## 3. Isolated data root + SSOT `provider_config.json`

The fork uses its **own data root** so it never collides with the official app:

| App | Data root |
|---|---|
| official ZCode | `~/.zcode/` |
| `hmcode` (this fork) | `~/.hmcode/` |

But the *provider/model configuration* must stay consistent across both. Instead of hand-editing
two files, the fork treats a single machine-readable config as the **SSOT** and **compiles** it into
both `provider_config.json` files:

- SSOT: `backends.json` → `modelPolicy` block (providers, model priority, plan bindings).
- Projection targets (both):
  - `~/.hmcode/.zcode/v2/provider_config.json`
  - `~/.zcode/v2/provider_config.json`

### Strict Zod schema compliance

The projection is written to satisfy a **strict Zod schema**:

- `config.providerConfigRules` may contain **only** the key `providerRules`. Never add `modelRules`.
- Model rules live **only** under `config.modelConfigRules.providerModelRules`, each shaped
  `{ modelId, config: { enabled, properties?: { contextWindow } }, providerId }`.
- Untracked providers (e.g. a third-party `google-gemini` entry) are left untouched.
- Before writing: back up to `*.bak-*` (mode `0600`); write atomically only on diff (mode `0600`).
- `dispatch_ssot.mjs syncProviderConfigsFromSsot(cfg, { checkOnly: true })` does **zero-write drift
  detection**; write mode only lands when there is a real difference.

### Hiding disabled / degraded models from DWF

Because disabled and degraded models are marked `enabled: false` in the SSOT, the projection drops
them from the effective provider config. DWF workflows and sub-agents query
`node "$DISP" ssot-summary` and only route to models the SSOT says are live — so a model flagged
`reason: "NVIDIA DEGRADED 400"` simply never receives a dispatch.

```bash
DISP=$HOME/.agents/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
node "$DISP" ssot-summary           # compact: which models are enabled/disabled + drift
node "$DISP" sync-ssot --check      # zero-write drift check
node "$DISP" sync-ssot              # compile modelPolicy -> both provider_config.json (only on diff)
```

**Rule of thumb:** never maintain `provider_config.json` by hand — edit `modelPolicy` in
`backends.json` and let the compiler project it.
