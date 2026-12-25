# Why Dynamic Workflow (`.dwf.ts`) beats static prompt chaining

Static prompt chaining — "ask the model to plan, paste the output into the next prompt, hope it
follows the steps" — is the default way people orchestrate LLM work. It has a structural flaw:
**every hop is a full parent turn**, so context and cost amplify at each stage, and parallelism is
faked with prose instead of actually running concurrently.

A **Dynamic Workflow** (`CreateWorkflow` in the desktop app, or the standalone `dwf_lite` runner
here) replaces the prose with **real code**. A `.dwf.ts` file is a normal TypeScript program whose
primitives happen to be agent calls.

---

## 1. Code-as-orchestration

Inside a `.dwf.ts` you write actual control flow:

```ts
export default async function main(world, { phase }) {
  const scan = await phase("fan-out inventory", async () => {
    const files = await files.glob("src/**/*.ts");
    // real Promise.all fan-out — N agent calls run concurrently, not one at a time
    const legs = await Promise.all(
      files.map((f) => world.run(f, { prompt: `Review ${f} for TODO/FIXME markers.` })),
    );
    return legs;
  });

  const digest = await phase("aggregate", async () => {
    const merged = scan.map((leg) => leg.output).join("\n---\n");
    return world.run("synthesis", { prompt: `Summarize these findings:\n${merged}` });
  });

  return report({ findings: digest });
}
```

What this buys you:

- **Parallel fan-out** — `Promise.all` runs N legs concurrently. A static chain can only *describe*
  parallelism and then serialize it.
- **Staged pipelines** — `phase()` gives named, ordered stages with a real boundary between them.
- **Structured aggregation** — stage outputs are typed values you `map`/`reduce`/`filter` in code,
  not text you re-paste and re-parse.
- **Zero parent-turn amplification** — sub-steps execute in the workflow runtime, not as extra turns
  appended to the main conversation. The parent model sees one clean `report(...)`, not every
  intermediate blob.

This is the whole thesis: **the orchestration logic is code, the LLM is just one of the functions.**

---

## 2. The app-free `dwf_lite` runner

The desktop `CreateWorkflow` needs `hmcode.app` (Electron host). `dwf_lite` — the standalone runner
in `skills/antigravity-workflow-lite/` — runs the **same `.dwf.ts` scripts directly**, with no
Electron, no `hmcode.app`, and no SQLite.

- Pure Node ESM: Node 22 builtins plus two prebuilt Apache-2.0 packages imported by absolute path
  (`@zcode/dynamic-workflow`, `@zcode/dynamic-workflow-runtime`). Upstream packages are unmodified;
  see `NOTICE`.
- **Pluggable CLI backends**: `auto` (ARD remote dispatch), `deveco`, `workbuddy`, `hmcode`, `mock`.
  Each backend shells out to the matching controller under `~/.agents/skills/`.
- **JSONL journal**: every run writes `<cwd>/.zcode/workflow-runs/<runId>.jsonl` — one event per
  node. This is the durability + audit trail.

### Crash resume

`--resume <journal.jsonl>` reopens an existing journal and resumes its first run, replaying its
recorded `cwd`, `args`, and `caps`. Completed nodes stay **cached** — only unfinished legs re-run.
`--retry-failed` compacts the journal so failed legs re-run while completed nodes are preserved.
A crashed long workflow doesn't restart from zero.

### `DWF_DEPTH` recursion guard

Workflows can spawn workflows, so `dwf_guard.mjs` passes a **`DWF_DEPTH`** env counter across the
parent→child process boundary. When `depth >= maxDepth` it throws
`DWF_RECURSION_DEPTH_EXCEEDED: depth=… maxDepth=…`, and each child gets a shallow-copied env with
`DWF_DEPTH = depth + 1`. A misconfigured workflow that tries to recurse itself is stopped
deterministically instead of melting your quota in a fork bomb.

```bash
DWF=$HOME/.agents/skills/antigravity-workflow-lite/scripts/dwf_lite.mjs
node "$DWF" run audit.dwf.ts --backend auto --tier light --mode readonly --cwd /path/to/example-app
node "$DWF" run audit.dwf.ts --resume .zcode/workflow-runs/<runId>.jsonl --retry-failed
node "$DWF" self-test
```

`run` prints one compact JSON line (`ok`, `status`, `runId`, `backend`, `durationMs`, `journalPath`,
`report`, `phases`, `actors`, `nodesCount`, `error`). Exit code is `0` only when the engine settles
`completed`.

---

## Summary

| | Static prompt chaining | Dynamic Workflow (`.dwf.ts`) |
|---|---|---|
| Parallelism | faked in prose | real `Promise.all` |
| Cost model | parent-turn amplification | isolated nodes, one `report()` back |
| Stages | numbered instructions | `phase()` boundaries |
| Aggregation | re-paste + re-parse text | typed code over stage return values |
| Durability | start over on crash | JSONL journal + `--resume` |
| Runtime | main conversation only | app-free `dwf_lite`, pluggable backends |
| Runaway safety | none | `DWF_DEPTH` hard cap |

Code is the orchestrator. The model is a call, not the loop.
