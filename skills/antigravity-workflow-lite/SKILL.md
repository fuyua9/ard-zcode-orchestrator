---
name: antigravity-workflow-lite
description: App-free standalone runner for dynamic workflow (.dwf.ts) scripts. Reuses the prebuilt Apache-2.0 @zcode/dynamic-workflow and @zcode/dynamic-workflow-runtime packages directly, with a JSONL journal, pluggable CLI backends (deveco/workbuddy/auto/hmcode/mock), and a recursion depth guard. No Electron, hmcode.app, or SQLite required.
---

# antigravity-workflow-lite

A small, self-contained DWF runtime for running `.dwf.ts` workflow scripts outside
the ZCode desktop app. Pure Node ESM: Node 22 builtins plus two prebuilt packages
imported by absolute path:

- `$HOME/code/hmcode/apps/zcode-cli/packages/dynamic-workflow/dist/index.js`
- `$HOME/code/hmcode/apps/zcode-cli/packages/dynamic-workflow-runtime/dist/index.js`

No Electron, no `hmcode.app`, no SQLite. Journals are plain JSONL files. Both
upstream packages are unmodified Apache-2.0 builds (see `NOTICE`).

## CLI

```text
node scripts/dwf_lite.mjs run <script.dwf.ts> [options]
node scripts/dwf_lite.mjs self-test
```

`run` options and defaults:

| Option | Default | Meaning |
|---|---|---|
| `--cwd <dir>` | `process.cwd()` | Working directory for the run and driver |
| `--backend <name>` | `auto` | `auto`, `deveco`, `workbuddy`, `hmcode`, `mock` |
| `--tier <name>` | `light` | `light` or `core` |
| `--mode <name>` | `readonly` | `readonly` or `edit` |
| `--timeout <sec>` | `900` | Per-turn timeout handed to the driver/backend |
| `--resume <journal.jsonl>` | - | Reopen an existing journal and resume its first run (replays its recorded `cwd`, `args`, and `caps`) |
| `--retry-failed` | `false` | Only with `--resume`: compact the journal so failed legs re-run while completed nodes stay cached |
| `--journal <path>` | `<cwd>/.zcode/workflow-runs/<runId>.jsonl` | Journal path for a new run |
| `--args <json>` | `{}` | JSON object passed to the script as `args` |
| `--out <result.json>` | - | Also write the summary JSON to this file |

`self-test` spawns `scripts/dwf_selftest.mjs` (same directory) with inherited stdio
and exits with its exit code.

### Backends and default concurrency

| Backend | Max concurrency |
|---|---|
| `deveco` | 3 |
| `workbuddy` | 2 |
| `auto` (remote dispatch) | 3 |
| `hmcode` | 3 |
| `mock` | 4 |

`mock` is deterministic and local; the others invoke the CLI controllers under
`~/.agents/skills/` through `scripts/dwf_backends.mjs` and `scripts/dwf_driver.mjs`.

### Output and exit codes

`run` prints one compact JSON line to stdout:

```json
{"ok":true,"status":"completed","runId":"...","backend":"mock","durationMs":12,
 "journalPath":"/abs/path.jsonl","report":{...},"phases":[],"actors":[],
 "nodesCount":0,"error":null}
```

- `ok` is true only when the engine settles `completed`; `report` is then the
  script return value.
- On non-completion `error` is `{ code, message }`, plus `reason` when the run
  was `stopped`, and `violations`/`mismatch` from `WorkflowError.toJSON()`.
- `phases` are unique `phase-entered` names in order; `actors` are actor names or
  `<siteId>@<ordinal>`; `nodesCount` counts all journal node rows.
- Exit code: `0` when `ok`, `1` otherwise; `2` for CLI usage errors. Compile
  (typecheck / schema / world.run) diagnostics print JSON on stderr and exit 1.

## Recursion depth guard

`assertDepthAllowed()` runs first at startup. It reads `DWF_DEPTH` (default 0) and
refuses to start when `depth >= 2`, printing `DWF_RECURSION_DEPTH_EXCEEDED` to
stderr. Child dispatches increment depth via `childEnvWithNextDepth()`
(`scripts/dwf_guard.mjs`).

## Journal and resume

Each mutation is synchronously appended to the JSONL journal
(`scripts/dwf_journal.mjs`, subclassing `InMemoryJournalStore`). `--resume
<journal.jsonl>` replays the journal, takes its first run id, and resumes it; the
script text must be byte-identical to the recorded run. On resume the recorded
`args`, `cwd`, and `caps` are replayed from the journal (new CLI `--args`/`--cwd`
values are not accepted). Add `--retry-failed` to drop settled failed nodes and
failed terminal run-status rows from the journal before resuming.

## Examples

```bash
# Offline smoke run with the deterministic mock backend
node scripts/dwf_lite.mjs run examples/benchmark_repo_audit.dwf.ts --backend mock

# Real backend, edit mode, explicit cwd/journal/output
node scripts/dwf_lite.mjs run path/to/script.dwf.ts \
  --backend deveco --tier core --mode edit --cwd /path/to/repo \
  --timeout 1800 --args '{"target":"src"}' --out /tmp/result.json

# Resume a stopped run from its journal (replays recorded args/cwd/caps)
node scripts/dwf_lite.mjs run path/to/script.dwf.ts --resume /tmp/run.jsonl --backend mock

# Resume and retry failed legs while keeping completed nodes cached
node scripts/dwf_lite.mjs run path/to/script.dwf.ts --resume /tmp/run.jsonl --retry-failed

# Run the bundled self-test
node scripts/dwf_lite.mjs self-test
```

## File layout

```text
SKILL.md                  this file
NOTICE                    Apache-2.0 attribution for the upstream packages
scripts/dwf_lite.mjs      CLI entry: parse args, compile, run, summarize
scripts/dwf_guard.mjs     DWF_DEPTH guard, child env helper, concurrency limiter
scripts/dwf_journal.mjs   JSONL journal store
scripts/dwf_driver.mjs    WorkflowDriver implementation (ask/submit/world/tools)
scripts/dwf_backends.mjs  backend turn runner (deveco/workbuddy/auto/hmcode/mock)
scripts/dwf_world.mjs     world reads (run/glob/read/grep/git) and artifact publishing
scripts/dwf_selftest.mjs  offline self-test suite
```

## Limitations

- `self-test` is offline: it exercises the mock backend and guards and makes no
  real model calls.
- Real backends require their controller scripts and local tools/credentials; this
  skill only spawns them.
- Only the JSONL journal is supported (no SQLite); desktop-app tool/artifact stores
  are unavailable unless implemented by the driver.
