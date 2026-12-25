# Headless control: Huawei DevEco Code & Tencent WorkBuddy

Both backends are **pure headless controllers**: no AX, no browser, no desktop UI, no cloud relay.
Each drives a local CLI child process, so the machine can be locked for 24 hours and dispatch keeps
working. They are deliberately isolated from each other and from `hmcode` — separate data roots,
separate state, separate guardrails.

---

## Part A — Huawei DevEco Code (`deveco_ctl.mjs`)

Skill: `skills/antigravity-command-deveco/`. The only permitted model is
`deveco/DeepSeek-V4.1-Flash-1017` (0 cost, 50 RPM, large daily quota). Everything else — including
`deveco/GLM-5.3` — is **hard-blocked** (`exit 2`).

### Pure headless CLI

- Called as `--format json --pure`, non-interactive, JSON on stdout.
- Does **not** read or print credentials (`auth.json` / `token.enc` are never opened).

### Automatic Mainland proxy stripping

DevEco's OAuth and inference endpoints are Mainland-direct, but a local `7890`-style proxy will drag
them into timeouts. The controller **automatically strips** `HTTP_PROXY` / `HTTPS_PROXY` /
`ALL_PROXY` (and lowercase variants) from the child env before spawning — so a globally-exported
proxy never poisons the DevEco lane.

### CWD-scoped `--fork` seed pool

Creating a brand-new DevEco session is rate-limited (`"New session request rate exceeded"`). The
controller sidesteps the *create* step with a **seed pool** plus `--fork`:

- Clean seeds are bucketed by **normalized `realpath(cwd)`** in
  `~/.local/share/deveco/antigravity-deveco-seeds.json` (Round-Robin, `uses +1` per take, hard cap 8
  per bucket).
- Unless you pass `--resume` / `--continue` / `--no-fork-pool`, **every mode** (yolo, edit,
  readonly) takes a same-cwd seed and forks it — skipping session creation.
- Seeds are validated before entering the pool: read-only DB check, only sessions with **exactly 1
  user turn, 0 tool calls, and matching directory** qualify. Real-task sessions never enter the pool.
- **Launch stagger + DB-lock retry**: when several forks start in the same millisecond, all but the
  first hit `database is locked` and exit 1 with empty stdout. The controller recognizes this,
  retries the same seed + same args (up to 2×, with `1s × n + 0–999ms` jitter), and records
  `startupRetried` / `firstError: startup_db_locked`.
- **Memory-banner stripping**: DevEco prints a memory banner on startup; the controller strips it so
  JSON parsing stays clean.

> It saves the "new session" round-trip, **not** the account-level rate limit — `--fork` can still be
> rejected, which is exactly why the 6-second retry + stagger exist.

### `deveco.jsonc` permission hardening

DevEco's agent config (`deveco.jsonc`) is locked down for unattended runs:

- `grep: deny` — block broad repo-wide grep spam.
- `external_directory` — an explicit **whitelist** of directories the agent may touch; everything
  else is off-limits.
- Secret reads — `read: deny` on paths matching secret patterns, so the agent can never ingest keys.

```bash
DV=$HOME/.agents/skills/antigravity-command-deveco/scripts/deveco_ctl.mjs
node "$DV" status                                    # version, login, cumulative calls, pause state
node "$DV" run --mode readonly --cwd <repo> --prompt-file task.txt --out out.md   # default: same-cwd fork pool
node "$DV" run --mode edit     --cwd <wt>   --prompt-file task.txt --out out.md
node "$DV" seed-status --cwd <repo>                  # inspect the seed bucket
node "$DV" seed-warm  --cwd <repo> --count 3 --gap-sec 65   # warm clean 1-turn seeds
```

---

## Part B — Tencent WorkBuddy / CodeBuddy (`workbuddy_ctl.mjs`)

Skill: `skills/antigravity-command-workbuddy/`. Drives the official CodeBuddy CLI at
`~/.codebuddy/` (isolated from the desktop app's `~/.workbuddy/`, sharing the same account's
credits and free models).

### Pure headless CLI

- Called as `codebuddy -p --output-format json`, non-interactive, JSON on stdout.
- 0-AX / lock-screen safe: it's a plain child process, so 24h concurrent runs are stable.
- Prefers an existing `PATH` binary or the `~/.npm/_npx` cached binary — no global install required.

### `~/.codebuddy/` isolation

All WorkBuddy state lives under `~/.codebuddy/`, never mixing with `hmcode` (`~/.hmcode/`) or
DevEco (`~/.local/share/deveco/`). Credentials are never read or printed.

### 3-tier credit guardrail

WorkBuddy spends **credits**, so the controller enforces tiers:

| Tier | Model | Cost | Behavior |
|------|-------|------|----------|
| `--tier light` (default) | `hy4.1-flash` → `hy4flash-free` | **0 credits** | Preferred for high-fan-out readonly scans, log cleaning, structured JSON extraction, heterogeneous red-team seats. |
| `--tier core` | `deepseek-v4.1-flash` | low credits | Direct-open for heavier reasoning when justified; falls back to free tier on rate limit. |
| flagships | `deepseek-v4-pro`, `hy4std`, `glm-5.4`, `kimi-k3.1-pro`, … | high credits | **HARD-BLOCKED `exit 2`** unless you explicitly pass `--allow-credits`. |

- The **`hy4.1-flash` → `hy4flash-free` → (paid fallback)** ladder means a rate-limited free tier
  degrades to a low-cost paid tier instead of stalling. Add `--no-paid-fallback` to forbid any
  credit spend.
- `hy4.1-flash-paid` and all flagship models are refused with `exit 2` by default — the only way to
  spend big is a deliberate `--allow-credits`.

### Chinese 429 reset-timestamp parser & passive cooldown

WorkBuddy's throttling responses carry a Chinese reset message with a timestamp. The controller
parses that text to derive the exact cooldown expiry, then **passively** pauses the relevant model
until the stated reset — no probing, no polling. A successful call clears the pause early.

```bash
WB=$HOME/.agents/skills/antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs
node "$WB" status                                  # CLI path/version, hy4flash-free quota % + pause state
node "$WB" models                                  # free models vs. --allow-credits models
node "$WB" quota                                   # cumulative calls, credits spent, credits saved, reset time
node "$WB" run --tier light --mode readonly --cwd <repo> --prompt-file scan.txt --out out.md
node "$WB" run --model deepseek-v4-pro --allow-credits --mode readonly --cwd <repo> --prompt-file audit.txt --out audit.md
```

---

## Shared invariants

- **Never read or print credentials.** No `auth.json`, no `token.enc`, no API keys, no cookie jars.
- **Never synthesize a health-check probe.** Pauses come from real failure signals only.
- **Isolation is mandatory.** DevEco, WorkBuddy, and hmcode never share state or databases.
- **Hard-block paid by default.** Any interface that could spend money requires an explicit opt-in
  flag; the safe default is `exit 2`.
