# DWF-lite Self-Orchestration Playbook (WorkBuddy / CodeBuddy)

Use this when a multi-step task on `codebuddy` needs deterministic fan-out, parallel evidence gathering, and typed sub-agent review instead of one giant prompt. `codebuddy` has no native `CreateWorkflow`; DWF-lite gives it a scriptable orchestration layer through the same lightweight facade.

## Command shape

```bash
node $HOME/.agents/skills/antigravity-workflow-lite/scripts/dwf_lite.mjs run <script.dwf.ts> \
  --cwd <repo> --backend workbuddy --tier light --out <result.json>
```

- `--backend workbuddy` routes sub-agent asks to WorkBuddy/CodeBuddy CLI.
- `--tier light` stays on the 0-credit `hy4flash-free` pool (auto-failover per WorkBuddy guardrails).
- `--mode readonly` — default for audits, scans, reviews, and evidence gathering. Writes nothing.
- `--mode edit` — only when the task explicitly authorizes editing files in the target repo/worktree.
- Always pass explicit `--cwd <repo>` and `--out <result.json>`.

## Authoring rules

1. **Facade only, no imports.** Use injected globals: `phase`, `Promise.all`, `world.run`, `files.glob`, `files.read`, `agent`, `report`. Never `import` them.
2. **Phases are standalone literal markers.** `phase("1. ...")` must be its own statement with a compile-time string literal; it labels the steps that follow.
3. **Commands are fixed argv.** `world.run(cmd, args?, opts?)` takes a literal `cmd` string and an args array — no shell syntax, pipes, or redirection. Branch on `result.exitCode`; nonzero exits resolve rather than throw.
4. **Typed asks need a script-local interface.** `agent.ask<T>(instructions)` requires `T` declared with a plain `interface` in the script (JSON-friendly primitives only). Create uniquely named agents with concise `system` personas.
5. **Truncate previews.** Slice `files.read(...)` output before embedding it in prompts so sub-agents stay fast and cheap.
6. **Report JSON only.** `report(item)` accepts plain JSON-serializable objects; never pass functions, class instances, `Date`, or promises.

## Strict safety rules

- **`DWF_DEPTH` recursion fuse is absolute.** When `DWF_DEPTH >= 1` you are a sub-agent: perform the assigned leaf task directly and **never** launch nested workflows or another `dwf_lite.mjs run`. Do not "help" by delegating further.
- **Grep fallback.** If the built-in `grep` tool fails with `Invalid ripgrep JSON output`, stop retrying it and use bash `rg`/`grep` or `world.run("rg", ["-n", "<pattern>", "<path>"])`.
- **Read-only by default.** Keep `--mode readonly` unless the task explicitly asks for edits; then use `--mode edit` and a dedicated worktree when available.
- **Explicit paths every time.** Never omit `--cwd` or `--out`, and inspect `<result.json>` after the run instead of scraping stdout.

## Minimal `.dwf.ts` skeleton

```ts
interface Check {
  ok: boolean;
  finding: string;
}

phase("1. 并行只读证据采集");
const [wcRes, filesHit, doc] = await Promise.all([
  world.run("wc", ["-l", "scripts/one.mjs", "scripts/two.mjs"]),
  files.glob("scripts/*.mjs"),
  files.read("SKILL.md"),
]);

phase("2. 并行结构化评审");
const reviewerA = agent("reviewerA", {
  system: "You are a concise read-only reviewer. Reply strictly in the requested schema.",
});
const reviewerB = agent("reviewerB", {
  system: "You are a concise read-only reviewer. Reply strictly in the requested schema.",
});
const checks = await Promise.all([
  reviewerA.ask<Check>(`Check line budget:\n${wcRes.stdout}`),
  reviewerB.ask<Check>(`Check files listed: ${filesHit.length}; doc preview:\n${doc.slice(0, 1200)}`),
]);

phase("3. 汇总报告");
report({ fileCount: filesHit.length, exitCode: wcRes.exitCode, checks });
```

## Copy-paste prompt block for WorkBuddy

```
Self-orchestrate this task with DWF-lite instead of one monolithic prompt.

1. Write a `.dwf.ts` script in your workspace using ONLY the injected facade:
   phase, Promise.all, world.run, files.glob, files.read, agent, report.
   Declare every typed ask interface with a plain `interface` in the script.
2. Follow the recursion fuse: if DWF_DEPTH >= 1, execute the assigned leaf
   task directly and NEVER launch nested workflows or dwf_lite.mjs.
3. Run the script with explicit paths and the matching mode:
   node $HOME/.agents/skills/antigravity-workflow-lite/scripts/dwf_lite.mjs run <script.dwf.ts> \
     --cwd <repo> --backend workbuddy --tier light --mode readonly --out <result.json>
   Use --mode readonly for audits/scans/reviews; use --mode edit only if edits are authorized.
4. If built-in grep hits `Invalid ripgrep JSON output`, use bash `rg`/`grep`
   or `world.run("rg", ["-n", "<pattern>", "<path>"])`.
5. After the run, read <result.json> and summarize report() items concisely.
```

## Verification checklist

- Script compiles with `compileWorkflowScript` (zero diagnostics) before execution.
- Command includes `--cwd`, `--backend workbuddy`, `--tier light`, `--out`, and an explicit `--mode`.
- Run respects `DWF_DEPTH`; leaf sub-agents do not spawn further workflows.
- Final output is read back from `<result.json>`, not inferred from silence.
