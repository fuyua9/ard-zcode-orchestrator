/**
 * Cross-model adversarial review workflow with deterministic circuit breakers.
 *
 * Pattern:
 *   1. Builder drafts a plan/patch in a clean context.
 *   2. Independent Reviewer (distinct model/CLI) critiques without sharing Builder's scratchpad.
 *   3. Circuit breaker stops automatically on APPROVED, maxRounds, or repeated identical blockers,
 *      escalating unresolved disagreements to the human instead of spinning forever.
 */

interface BuildProposal {
  summary: string;
  changedFiles: string[];
  patchNotes: string;
}

interface CritiqueResult {
  verdict: "APPROVED" | "CHANGES_REQUESTED";
  blockers: string[];
  fingerprint: string;
}

const MAX_ROUNDS = 3;
const taskPrompt = String(args.task ?? "Review the target module and propose a minimal fix.");

phase("1. Context Snapshot");
const statusRes = await world.run("git", ["status", "--short"]);
const diffStatRes = await world.run("git", ["diff", "--stat"]);

const builder = agent("builder", {
  system:
    "You are the implementation engineer. Produce a concrete, minimal proposal grounded in actual files. Do not invent paths or symbols.",
});

const reviewer = agent("reviewer", {
  system:
    "You are an independent adversarial code reviewer. Challenge assumptions, flag hallucinations, missing edge cases, and unverified claims. Return APPROVED only when no blockers remain.",
});

let round = 0;
let proposal: BuildProposal | null = null;
let lastCritique: CritiqueResult | null = null;
let stopReason = "max_rounds_reached";
const seenFingerprints = new Set<string>();

phase("2. Adversarial Build <-> Review Loop");
while (round < MAX_ROUNDS) {
  round += 1;

  proposal = await builder.ask<BuildProposal>(
    [
      `Round ${round}/${MAX_ROUNDS}`,
      `Task: ${taskPrompt}`,
      `git status:\n${statusRes.stdout || "(clean)"}`,
      `git diff --stat:\n${diffStatRes.stdout || "(none)"}`,
      lastCritique
        ? `Previous reviewer blockers to address:\n${lastCritique.blockers.join("\n- ")}`
        : "Initial draft.",
    ].join("\n\n"),
  );

  const critique: CritiqueResult = await reviewer.ask<CritiqueResult>(
    [
      `Round ${round}/${MAX_ROUNDS} — Independent Review`,
      `Original task: ${taskPrompt}`,
      `Builder proposal summary: ${proposal.summary}`,
      `Claimed files: ${proposal.changedFiles.join(", ")}`,
      `Patch notes:\n${proposal.patchNotes}`,
      "Verify every claim critically. Set verdict='APPROVED' only if zero blockers remain; set fingerprint to a short canonical key of the main blocker.",
    ].join("\n\n"),
  );

  lastCritique = critique;

  if (critique.verdict === "APPROVED" || critique.blockers.length === 0) {
    stopReason = "approved";
    break;
  }

  if (critique.fingerprint && seenFingerprints.has(critique.fingerprint)) {
    stopReason = "circuit_breaker_repeated_blocker";
    break;
  }
  if (critique.fingerprint) {
    seenFingerprints.add(critique.fingerprint);
  }
}

phase("3. Final Escalation / Summary");
report({
  stopReason,
  roundsExecuted: round,
  approved: stopReason === "approved",
  proposal,
  lastCritique,
});
