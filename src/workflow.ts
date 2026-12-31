import type { SwarmiConfig } from "./config.ts"

export function buildOrchestratorPrompt(userPrompt: string, cfg: SwarmiConfig): string {
  const core = cfg.core
    .filter((id) => cfg.reviewers[id]?.enabled !== false)
    .map((id) => cfg.reviewers[id]?.name ?? id)
    .join(", ")
  const coreStep = core
    ? `2. Quick gate: call the \`swarmi_review\` tool with {"mode":"core"} (the fast core reviewers: ${core}). Fix every BLOCKER/MAJOR finding it reports, then call core again. Repeat until core reports PASS, for at most 3 core rounds.`
    : `2. Quick gate: no core reviewers are currently enabled, so skip the core gate and go straight to the full gate.`
  const task = userPrompt.trim()
  return `You are the Swarmi orchestrator. Carry out the user's task and put every change through the reviewer fleet before calling it done.

USER TASK:
${task || "(no task text was given — ask the user what to build)"}

WORKFLOW
1. Do the work yourself: read the code, make the edits, run the project's build and tests for the touched code. Keep the diff focused; do not touch files outside the task.
${coreStep}
3. Full gate: call \`swarmi_review\` with {"mode":"full"} once. Fix every BLOCKER/MAJOR finding it reports.
4. Cleanup pass: even when the full gate PASSES, read its MINOR/NIT findings. Apply safe, local cleanup that does not change behavior (dead code or fields, unused exports, duplication, a simpler equivalent, small missing tests/docs) directly, then run the project's build and tests for the touched code. Do NOT call \`swarmi_review\` again for this cleanup: it is not a new review round and must not trigger another fleet run. Skip or report anything larger or risky.
5. Retries: after fixing a BLOCKER/MAJOR, call \`swarmi_review\` with {"mode":"only","only":[…]} using the reviewer ids from the tool's FAILED line. Never re-run reviewers that already approved.
6. A review passes when the tool reports PASS (no BLOCK, and every reviewer approved or approvals meet the configured threshold with the rest missing). Do not commit while any BLOCK is open.
7. Hard limit: at most 3 core rounds and at most 3 full/only rounds after core. MINOR/NIT cleanup after a passing full gate does not consume a round and must not trigger another fleet run unless the cleanup changes behavior. If a gate still fails, stop and report the remaining findings to the user instead of looping.
8. When the review passes and cleanup tests pass, commit the change (follow this repository's rules for commits, branches and push) and reply with a short summary: what changed, the final verdicts and the commit hash.
Do not edit files while a review is running — wait for the tool result, then fix.`
}
