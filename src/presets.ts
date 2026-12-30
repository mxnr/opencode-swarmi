import { CORE_IDS, REVIEWER_IDS, normalizeReviewerId } from "./reviewers.ts"
import { isValidCustomId } from "./config.ts"
import type { ConfigOverlay } from "./config.ts"

/** Partial reviewer entry stored in a preset overlay. */
export type PresetReviewer =
  | { enabled: boolean }
  | { enabled: boolean; name: string; title: string; lens: string }

export interface PresetSummary {
  id: string
  name: string
  description: string
  /** Reviewer ids that run in this preset (enabled reviewers, built-ins first). */
  reviewers: string[]
  /** Custom experts defined by the preset. */
  custom: string[]
  /** Reviewer ids in the fast core gate. */
  core: string[]
}

interface PresetDef {
  id: string
  name: string
  description: string
  /** Fleet part of the overlay written by applying this preset (the single source of truth). */
  fleet: {
    reviewers: Record<string, PresetReviewer>
    core: string[]
  }
}

function builtinFleet(enabled: string[]): Record<string, PresetReviewer> {
  const out: Record<string, PresetReviewer> = {}
  for (const id of REVIEWER_IDS) out[id] = { enabled: enabled.includes(id) }
  return out
}

const SECRETS_LENS = `Secrets and supply chain. Hard-coded credentials, tokens, private keys or .env material added to code, fixtures, logs or error messages; insecure defaults in configuration; dependency, lockfile or lifecycle-script changes that widen the attack surface; CI workflow permissions and publish configuration; build scripts that fetch or execute unpinned remote code. Report only concrete exposure with a trigger and a fix.`

const A11Y_LENS = `Accessibility and user experience. Missing labels, roles or accessible names on interactive elements; keyboard traps or missing focus handling; contrast or motion issues that block use; broken disabled, loading, empty or error states; layout that clips or overflows content; regressions to existing user-facing behavior. Tie every finding to a concrete element or state and a file:line. Only BLOCK or MAJOR for a real usability blocker; polish is MINOR or NIT.`

const PRESETS: PresetDef[] = [
  {
    id: "full",
    name: "Full fleet",
    description:
      "All ten built-in reviewers: correctness, security, tests and errors in the core gate, plus adversary, concurrency, api-compat, perf, simplicity and integration in the full gate.",
    fleet: {
      reviewers: builtinFleet([...REVIEWER_IDS]),
      core: [...CORE_IDS],
    },
  },
  {
    id: "lean",
    name: "Lean core",
    description:
      "Only the four core reviewers — correctness, security, tests, errors — so the full gate is as fast as the core gate. Good for small changes and iterative loops.",
    fleet: {
      reviewers: builtinFleet(["rv-correctness", "rv-security", "rv-tests", "rv-errors"]),
      core: ["rv-correctness", "rv-security", "rv-tests", "rv-errors"],
    },
  },
  {
    id: "security",
    name: "Security & reliability",
    description:
      "Security-minded fleet: security, correctness and errors in core; adds adversary, concurrency, api-compat and a custom secrets/supply-chain reviewer to the full gate.",
    fleet: {
      reviewers: {
        ...builtinFleet([
          "rv-correctness",
          "rv-security",
          "rv-errors",
          "rv-adversary",
          "rv-concurrency",
          "rv-api-compat",
        ]),
        "rv-secrets": {
          enabled: true,
          name: "secrets",
          title: "secrets and supply chain",
          lens: SECRETS_LENS,
        },
      },
      core: ["rv-security", "rv-correctness", "rv-errors"],
    },
  },
  {
    id: "frontend",
    name: "Frontend & UX",
    description:
      "UI-focused fleet: correctness, tests and the custom accessibility/UX reviewer in core; adds perf, simplicity and integration to the full gate.",
    fleet: {
      reviewers: {
        ...builtinFleet(["rv-correctness", "rv-tests", "rv-perf", "rv-simplicity", "rv-integration"]),
        "rv-a11y": {
          enabled: true,
          name: "a11y",
          title: "accessibility and UX",
          lens: A11Y_LENS,
        },
      },
      core: ["rv-correctness", "rv-tests", "rv-a11y"],
    },
  },
]

function summarize(preset: PresetDef): PresetSummary {
  const enabled: string[] = []
  const custom: string[] = []
  for (const [id, entry] of Object.entries(preset.fleet.reviewers)) {
    if (entry.enabled) enabled.push(id)
    if (normalizeReviewerId(id) !== id) custom.push(id)
  }
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    reviewers: enabled,
    custom,
    core: [...preset.fleet.core],
  }
}

export function listPresets(): PresetSummary[] {
  return PRESETS.map(summarize)
}

export function getPreset(id: string): PresetSummary & { fleet: PresetDef["fleet"] } | undefined {
  const key = String(id ?? "").trim().toLowerCase()
  const preset = PRESETS.find((p) => p.id === key)
  return preset ? { ...summarize(preset), fleet: preset.fleet } : undefined
}

/**
 * Build the overlay written when a preset is applied. The preset replaces the
 * reviewer mix and the core gate. For built-in reviewers the overlay stores the
 * preset's `enabled` flag plus any per-reviewer `model` already saved in the
 * overlay: option-configured models are not copied or masked, and option-level
 * `enabled` overrides are superseded. Custom reviewers from earlier overlays
 * that are not part of the preset get a `null` tombstone.
 */
export function buildPresetOverlay(current: ConfigOverlay, presetId: string): ConfigOverlay {
  const key = String(presetId ?? "").trim().toLowerCase()
  const preset = PRESETS.find((p) => p.id === key)
  if (!preset) throw new Error(`unknown preset: ${presetId} (available: ${PRESETS.map((p) => p.id).join(", ")})`)
  const currentReviewers = isObject(current.reviewers) ? current.reviewers : {}
  const reviewers: Record<string, unknown> = {}
  // Tombstones come first: custom reviewers from earlier overlays that are not part of this preset
  // are removed before preset specialists are added.
  const tombstones: string[] = []
  for (const id of Object.keys(currentReviewers)) {
    if (Object.hasOwn(preset.fleet.reviewers, id)) continue
    if (normalizeReviewerId(id) === null && isValidCustomId(id)) tombstones.push(id)
  }
  for (const id of tombstones.sort()) reviewers[id] = null
  for (const [id, entry] of Object.entries(preset.fleet.reviewers)) {
    const isBuiltin = normalizeReviewerId(id) === id
    const previous = isObject(currentReviewers[id]) ? (currentReviewers[id] as Record<string, unknown>) : {}
    const out: Record<string, unknown> = { ...entry }
    if (isBuiltin && "model" in previous) out.model = previous.model
    reviewers[id] = out
  }
  return { ...current, reviewers, core: [...preset.fleet.core] }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
