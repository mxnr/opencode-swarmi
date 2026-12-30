import type { Plugin } from "@opencode/plugin"
import { CORE_IDS, REVIEWER_IDS, REVIEWERS, normalizeReviewerId } from "./reviewers.ts"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface ReviewerConfig {
  enabled: boolean
  model: ModelRef | null
}

export interface SwarmiConfig {
  /** Agent used for reviewer sessions. `explore` is read-only by default. */
  agent: string
  /** How many reviewer sessions run at once. */
  parallel: number
  /** Per-reviewer timeout in ms. */
  timeoutMs: number
  /** Minimum share of approvals (0..1) for a run with missing verdicts to still pass. */
  minApproveRatio: number
  /** Model used when a reviewer has none configured (and the tool caller has no model). */
  defaultModel: ModelRef | null
  /** Reviewer ids started by `mode: "core"`. */
  core: string[]
  /** Per-reviewer settings. */
  reviewers: Record<string, ReviewerConfig>
}

export const CONFIG_KEY = "swarmi.config"

export function defaultConfig(): SwarmiConfig {
  const reviewers: Record<string, ReviewerConfig> = {}
  for (const id of REVIEWER_IDS) reviewers[id] = { enabled: true, model: null }
  return {
    agent: "explore",
    parallel: 4,
    timeoutMs: 300_000,
    minApproveRatio: 0.8,
    defaultModel: null,
    core: [...CORE_IDS],
    reviewers,
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function isModelRef(v: unknown): v is ModelRef {
  if (!isObject(v)) return false
  if (typeof v.providerID !== "string" || !v.providerID) return false
  if (typeof v.id !== "string" || !v.id) return false
  if (v.variant !== undefined && typeof v.variant !== "string") return false
  return true
}

export function normalizeModel(input: unknown): ModelRef | null {
  if (input === null || input === undefined) return null
  if (typeof input === "string") {
    // Accept "provider/model" and "provider/model#variant".
    const [ref, variant] = input.split("#", 2)
    const slash = ref.indexOf("/")
    if (slash <= 0) throw new Error(`model must look like provider/model, got "${input}"`)
    const providerID = ref.slice(0, slash)
    const id = ref.slice(slash + 1)
    if (!id) throw new Error(`model must look like provider/model, got "${input}"`)
    return variant ? { providerID, id, variant } : { providerID, id }
  }
  if (isModelRef(input)) {
    return input.variant
      ? { providerID: input.providerID, id: input.id, variant: input.variant }
      : { providerID: input.providerID, id: input.id }
  }
  throw new Error("model must be provider/model, provider/model#variant, a {providerID,id,variant} object, or null")
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** Merge a partial patch over a base config, validating every recognized key. */
export function mergeConfig(base: SwarmiConfig, patch: unknown): SwarmiConfig {
  if (patch === undefined || patch === null) return { ...base }
  if (!isObject(patch)) throw new Error("config must be an object")
  const next: SwarmiConfig = {
    ...base,
    reviewers: Object.fromEntries(Object.entries(base.reviewers).map(([k, v]) => [k, { ...v, model: v.model ? { ...v.model } : null }])),
    core: [...base.core],
    defaultModel: base.defaultModel ? { ...base.defaultModel } : null,
  }
  if ("agent" in patch) {
    if (typeof patch.agent !== "string" || !patch.agent.trim()) throw new Error("agent must be a non-empty string")
    next.agent = patch.agent.trim()
  }
  if ("parallel" in patch) next.parallel = clampInt(patch.parallel, 1, 10, next.parallel)
  if ("timeoutMs" in patch) next.timeoutMs = clampInt(patch.timeoutMs, 10_000, 1_800_000, next.timeoutMs)
  if ("minApproveRatio" in patch) {
    const n = Number(patch.minApproveRatio)
    if (!Number.isFinite(n)) throw new Error("minApproveRatio must be a number 0..1")
    next.minApproveRatio = Math.min(1, Math.max(0, n))
  }
  if ("defaultModel" in patch) next.defaultModel = normalizeModel(patch.defaultModel)
  if ("core" in patch) {
    if (!Array.isArray(patch.core)) throw new Error("core must be an array of reviewer ids")
    const core: string[] = []
    for (const item of patch.core) {
      const id = normalizeReviewerId(String(item))
      if (!id) throw new Error(`unknown reviewer in core: ${String(item)}`)
      if (!core.includes(id)) core.push(id)
    }
    if (core.length === 0) throw new Error("core must contain at least one reviewer")
    next.core = core
  }
  if ("reviewers" in patch) {
    if (!isObject(patch.reviewers)) throw new Error("reviewers must be an object keyed by reviewer id")
    for (const [key, value] of Object.entries(patch.reviewers)) {
      const id = normalizeReviewerId(key)
      if (!id) throw new Error(`unknown reviewer: ${key}`)
      if (!isObject(value)) throw new Error(`reviewers.${key} must be an object`)
      const current = next.reviewers[id] ?? { enabled: true, model: null }
      if ("enabled" in value) {
        if (typeof value.enabled !== "boolean") throw new Error(`reviewers.${key}.enabled must be boolean`)
        current.enabled = value.enabled
      }
      if ("model" in value) current.model = normalizeModel(value.model)
      next.reviewers[id] = current
    }
  }
  // Prevent unknown keys from silently becoming part of the config.
  for (const key of Object.keys(patch)) {
    if (!["agent", "parallel", "timeoutMs", "minApproveRatio", "defaultModel", "core", "reviewers"].includes(key)) {
      throw new Error(`unknown config key: ${key}`)
    }
  }
  return next
}

export async function loadConfig(ctx: Plugin.Context): Promise<SwarmiConfig> {
  let cfg = defaultConfig()
  if (isObject(ctx.options)) {
    try {
      cfg = mergeConfig(cfg, ctx.options)
    } catch {
      // Invalid plugin options are reported by config doctor surfaces; keep defaults.
    }
  }
  try {
    const stored = await ctx.storage.get(CONFIG_KEY)
    if (stored !== undefined && stored !== null) cfg = mergeConfig(cfg, stored)
  } catch {
    // Storage may be unavailable on a read-only host; defaults still work.
  }
  // Drop reviewers that no longer exist (older config) and ensure every known reviewer is present.
  for (const id of REVIEWER_IDS) {
    if (!cfg.reviewers[id]) cfg.reviewers[id] = { enabled: true, model: null }
  }
  for (const id of Object.keys(cfg.reviewers)) {
    if (!REVIEWER_IDS.includes(id)) delete cfg.reviewers[id]
  }
  cfg.core = cfg.core.filter((id) => REVIEWER_IDS.includes(id))
  if (cfg.core.length === 0) cfg.core = [...CORE_IDS]
  return cfg
}

export async function saveConfig(ctx: Plugin.Context, config: SwarmiConfig): Promise<void> {
  await ctx.storage.set(CONFIG_KEY, JSON.parse(JSON.stringify(config)))
}

export function reviewerLabel(id: string): string {
  return REVIEWERS.find((r) => r.id === id)?.name ?? id
}
