interface ReviewA {
  ok: boolean;
  maxLines: number;
  finding: string;
}

interface ReviewB {
  ok: boolean;
  hasL2a: boolean;
  finding: string;
}

phase("1. 并行只读证据采集");
const [wcRes, scriptFiles, skillMd] = await Promise.all([
  world.run("wc", [
    "-l",
    "scripts/dispatch_planner.mjs",
    "scripts/dispatch_ctl.mjs",
    "scripts/dispatch_mistake_tests.mjs",
  ]),
  files.glob("scripts/dispatch_*.mjs"),
  files.read("SKILL.md"),
]);

const skillPreview = skillMd.slice(0, 2000);
const wcStdout = wcRes.stdout.trim();

phase("2. 并行双视角结构化评审");
const reviewerA = agent("reviewerA", {
  system:
    "You are a concise read-only code reviewer. Check 500-line and modular-script invariants and reply strictly in the requested schema.",
});
const reviewerB = agent("reviewerB", {
  system:
    "You are a concise read-only routing reviewer. Check L0->L1->L2a DevEco-before-GLM priority and M09 mistake-book alignment and reply strictly in the requested schema.",
});

const [reviewA, reviewB] = await Promise.all([
  reviewerA.ask<ReviewA>(
    [
      "Audit the antigravity-remote-dispatch scripts against these invariants:",
      "1) Every dispatch_*.mjs script stays at or below 500 lines.",
      "2) Scripts are modular (separate planner/ctl/mistake-test modules exist as expected).",
      "Return ok=true only if both hold; maxLines is the largest line count in the wc output; finding is one concise sentence.",
      `wc output:\n${wcStdout}`,
      `dispatch glob (${scriptFiles.length} files):\n${scriptFiles.join("\n")}`,
    ].join("\n"),
  ),
  reviewerB.ask<ReviewB>(
    [
      "Audit the antigravity-remote-dispatch skill for routing invariants:",
      "1) Priority layering is L0 -> L1 -> L2a, and free daily DevEco strictly precedes paid BigModel Individual (GLM).",
      "2) M09 mistake-book alignment: DevEco-before-GLM ordering plus rate-exceeded/EPIPE failover is documented.",
      "Set hasL2a=true if SKILL.md documents the L2a DevEco-before-GLM tier; ok=true only if both invariants hold; finding is one concise sentence.",
      `SKILL.md preview:\n${skillPreview}`,
    ].join("\n"),
  ),
]);

phase("3. 汇总报告");
report({
  fileCount: scriptFiles.length,
  wcExit: wcRes.exitCode,
  reviewA,
  reviewB,
});
