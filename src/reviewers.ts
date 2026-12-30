export interface ReviewerDef {
  /** Stable id, also the default config key and the name accepted by `only`. */
  id: string
  /** Short display name (sidebar rows, logs). */
  name: string
  /** Lens title used in the prompt and in the UI. */
  title: string
  /** The lens paragraph. */
  lens: string
  /** Member of the fast `core` gate. */
  core: boolean
}

const PROTOCOL = `You are one independent reviewer in a ten-reviewer fleet. You run in a fresh context and do not see the other reviewers' opinions — that is intentional. Your job is to find real defects in the current changes, not to approve politely.

## Task
Review the current uncommitted changes in this repository: staged and unstaged changes against HEAD, plus untracked files.
1. Run \`git status --short\` and \`git diff HEAD\`. Read any untracked files listed by status.
2. Read the changed files and enough surrounding code (read, grep, glob) to judge each hunk in context.
3. Verify every candidate finding against the actual code. Drop anything you cannot tie to a concrete trigger and a concrete consequence.
4. Report only defects: what input or state triggers it, what goes wrong, and the exact file:line. No praise, no restating the change, no generic advice.
5. Severity: BLOCKER = data loss, security hole or broken core path; MAJOR = wrong behavior or missing safety in a real scenario; MINOR = real but limited impact; NIT = optional polish.

## Hard limits and budget
- Read-only. Do not edit, create or delete files. Do not run shell commands other than the git inspection commands allowed for this session (git status, diff, show, log, rev-parse, ls-files, branch, merge-base, blame). Everything else is denied. Do not spawn subagents or use the web.
- Review ONLY the current uncommitted diff and the code it directly touches (changed files + immediate callers/tests). Do not audit the wider repository or SDK headers unless the diff changes them. Report at most 5 findings.
- Severity: BLOCKER/MAJOR only for a defect in changed lines (or directly caused by them) with a concrete trigger. Missing optional tests, style, refactors, polish and pre-existing issues are MINOR/NIT at most — list them if useful, never BLOCK on them.
- Spend at most ~8 tool calls. Aim to output the verdict by step 12 and never later than step 25.
- A verdict is mandatory: a run without \`VERDICT:\` counts as failed. If you could not verify a suspicion, omit it or list it as NIT with what you could not check; never omit the verdict.

## Output format (exact; nothing after it)
VERDICT: APPROVE if you have no BLOCKER or MAJOR findings, otherwise BLOCK
FINDINGS:
- [BLOCKER|MAJOR|MINOR|NIT] path:line — issue. Trigger: ... Fix: ...
(If none: \`- none\` on the line after FINDINGS:)`

export const REVIEWERS: ReviewerDef[] = [
  {
    id: "rv-correctness",
    name: "correctness",
    title: "correctness and regressions",
    core: true,
    lens: "Correctness and regressions. Logic errors, inverted or wrong conditions, off-by-one boundaries, mishandled null/undefined/empty/zero inputs, wrong return values, error paths that do the wrong thing, and previously working behavior that this change breaks. Trace each changed branch with concrete values.",
  },
  {
    id: "rv-security",
    name: "security",
    title: "security",
    core: true,
    lens: "Security. Injection (shell, SQL, template, HTML/XSS, path traversal), authentication and authorization gaps, secrets or tokens leaked into logs, errors, prompts, files or responses, unsafe deserialization, SSRF, permissive file or lock handling, trust-boundary violations (untrusted repo content, config, filenames, environment values), and new dependencies or lifecycle scripts that widen the attack surface.",
  },
  {
    id: "rv-adversary",
    name: "adversary",
    title: "adversarial red team",
    core: false,
    lens: "Adversarial red team. Assume a hostile user, a malicious repository, or hostile input reaches this code. Find a concrete way to break the change: malformed data, boundary inputs, unexpected types, state that can be raced or spoofed, a guard that can be bypassed, or a new branch that can be driven to the wrong outcome. Every finding must include a step-by-step reproducible scenario.",
  },
  {
    id: "rv-tests",
    name: "tests",
    title: "tests and coverage gaps",
    core: true,
    lens: `Tests. Whether the new or changed behavior is covered by tests that would actually fail if the code regressed.

BLOCK (MAJOR) only when one of these is true:
- the diff changes existing tested behavior and a test still asserts the old behavior or now fails;
- the diff adds or changes a risky branch (state change, persistence, purchase/entitlement, reading position, or an accessibility identifier tests rely on) that has NO test at all;
- a test added or changed by the diff is vacuous and would pass with the behavior broken.

NOT a BLOCK (MINOR/NIT only):
- more assertions in a test the diff already adds (counts, uniqueness, extra checks);
- extra edge cases, locales, devices, AX sizes or Dynamic Type runs;
- paths that cannot be exercised in the existing test harness (hardware-only features, VoiceOver speech, physical devices);
- if the diff already adds or updates a test for the new behavior, APPROVE on coverage grounds and list optional extras as MINOR/NIT.

Never ask for exhaustive coverage; name at most one concrete high-risk missing case and only if it is testable in the existing harness. Do not repeat a demand when tests for it are already present in the diff.`,
  },
  {
    id: "rv-concurrency",
    name: "concurrency",
    title: "async, concurrency and lifecycle",
    core: false,
    lens: "Async, concurrency and lifecycle. Missing awaits, unhandled promise rejections, shared mutable state, stale closures, races between async operations, timers, listeners, subscriptions, child processes or servers that are not shut down, cancellation and abort handling, re-entrancy, lock ordering, and partial failure or retry behavior.",
  },
  {
    id: "rv-api-compat",
    name: "api-compat",
    title: "contracts and backward compatibility",
    core: false,
    lens: "Contracts and backward compatibility. Changed signatures, return shapes, error types, config keys, CLI flags, exported types, file formats and persisted state. Find callers and downstream consumers (including docs, schemas, templates and scripts) that break or now contradict the code. Check that documented behavior matches the implementation.",
  },
  {
    id: "rv-errors",
    name: "errors",
    title: "error handling and resource safety",
    core: true,
    lens: "Error handling and resource safety. Swallowed or mis-typed errors, cleanup skipped on a failure path, partial writes, leaked file handles, locks, listeners, processes or temp files, misleading error messages, inconsistent state after a throw, and behavior when dependencies throw or time out.",
  },
  {
    id: "rv-perf",
    name: "perf",
    title: "performance",
    core: false,
    lens: "Performance. Avoidable O(n²) or repeated work, I/O or subprocesses inside loops, unbounded memory, arrays, logs or caches, repeated scanning where an index or early exit exists, expensive work recomputed per call that could be hoisted, and missing limits on input size, retries or concurrency.",
  },
  {
    id: "rv-simplicity",
    name: "simplicity",
    title: "simplicity and maintainability",
    core: false,
    lens: "Simplicity and maintainability. Dead code, duplicated logic, unused exports, parameters or branches, needless abstraction or indirection, leftover debug code, over-broad refactors, misleading names, and comments that contradict the code. For every finding name the simpler equivalent and why it is equivalent.",
  },
  {
    id: "rv-integration",
    name: "integration",
    title: "cross-cutting integration and drift",
    core: false,
    lens: "Cross-cutting integration. Everything else in the repository that the change touches indirectly: other call sites, registration and discovery wiring, generated files, config and schema, docs and README, AGENTS.md, tests, CI and scripts that now drift from the new behavior. List what must be updated in the same change.",
  },
]

export const REVIEWER_IDS = REVIEWERS.map((r) => r.id)
export const CORE_IDS = REVIEWERS.filter((r) => r.core).map((r) => r.id)
export const REVIEWER_BY_ID: Record<string, ReviewerDef> = Object.fromEntries(
  REVIEWERS.map((r) => [r.id, r]),
)

/** Accepts `rv-tests`, `tests`, and a few friendly aliases; returns the canonical id. */
export function normalizeReviewerId(input: string): string | null {
  // Accept ids from the summary's FAILED line too, e.g. "rv-correctness(BLOCK)" or "rv-tests (MISSING)".
  const raw = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/, "")
  if (!raw) return null
  if (REVIEWER_BY_ID[raw]) return raw
  const bare = raw.replace(/^rv-/, "")
  for (const r of REVIEWERS) {
    if (r.name === bare || r.id === bare || r.id === raw) return r.id
  }
  const aliases: Record<string, string> = {
    test: "rv-tests",
    concurrency: "rv-concurrency",
    async: "rv-concurrency",
    api: "rv-api-compat",
    compat: "rv-api-compat",
    error: "rv-errors",
    performance: "rv-perf",
    simple: "rv-simplicity",
    integr: "rv-integration",
  }
  return aliases[bare] ?? null
}

export function buildReviewerPrompt(def: ReviewerDef, focus?: string): string {
  const parts = [PROTOCOL, `## Your lens: ${def.title}\n${def.lens}`]
  if (focus && focus.trim()) {
    parts.push(`## Extra focus from the orchestrator\n${focus.trim()}`)
  }
  return parts.join("\n\n")
}

export function parseVerdict(text: string): "APPROVE" | "BLOCK" | null {
  const re = /VERDICT\s*:\s*[*_`]*\s*(APPROVE|BLOCK)\b/gi
  let last: string | null = null
  for (const m of text.matchAll(re)) last = m[1] ?? null
  if (!last) return null
  const up = last.toUpperCase()
  return up === "APPROVE" || up === "BLOCK" ? up : null
}
