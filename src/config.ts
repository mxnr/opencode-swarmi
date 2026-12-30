import type { Plugin } from "@opencode/plugin"
import { CORE_IDS, REVIEWER_IDS, normalizeReviewerId } from "./reviewers.ts"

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

/** Partial settings saved in storage (only the keys changed via UI/RPC), overlaid on plugin options. */
export type ConfigOverlay = Record<string, unknown>

export const CONFIG_KEY = "swarmi.config"

const CONFIG_KEYS = ["agent", "parallel", "timeoutMs", "minApproveRatio", "defaultModel", "core", "reviewers"] as const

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
  let n: number
  if (typeof v === "number") n = v
  else if (typeof v === "string" && v.trim() !== "") n = Number(v)
  else return fallback
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** Merge a partial patch over a base config, validating every recognized key. */
export function mergeConfig(base: SwarmiConfig, patch: unknown): SwarmiConfig {
  if (patch === undefined || patch === null) return { ...base }
  if (!isObject(patch)) throw new Error("config must be an object")
  const next: SwarmiConfig = {
    ...base,
    reviewers: Object.fromEntries(
      Object.entries(base.reviewers).map(([k, v]) => [k, { ...v, model: v.model ? { ...v.model } : null }]),
    ),
    core: [...base.core],
    defaultModel: base.defaultModel ? { ...base.defaultModel } : null,
  }
  if ("agent" in patch) {
    if (typeof patch.agent !== "string" || !patch.agent.trim()) throw new Error("agent must be a non-empty string")
    next.agent = patch.agent.trim()
  }
  if ("parallel" in patch) next.parallel = clampInt(patch.parallel, 1, 10, next.parallel)
  if ("timeoutMs" in patch) next.timeoutMs = clampInt(patch.timeoutMs, 1_000, 1_800_000, next.timeoutMs)
  if ("minApproveRatio" in patch) {
    if (typeof patch.minApproveRatio !== "number" || !Number.isFinite(patch.minApproveRatio)) {
      throw new Error("minApproveRatio must be a number 0..1")
    }
    next.minApproveRatio = Math.min(1, Math.max(0, patch.minApproveRatio))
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
      for (const field of Object.keys(value)) {
        if (field !== "enabled" && field !== "model") {
          throw new Error(`reviewers.${key}.${field} is not a known key`)
        }
      }
      const current = Object.hasOwn(next.reviewers, id) ? next.reviewers[id]! : { enabled: true, model: null }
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
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) throw new Error(`unknown config key: ${key}`)
  }
  return next
}

/**
 * Keep only recognized, valid fields from a stored overlay. Invalid or stale
 * entries (removed reviewer ids, malformed values, unknown keys) are dropped
 * one by one so they cannot discard the valid saved settings.
 */
export function sanitizeOverlay(stored: unknown): ConfigOverlay {
  if (!isObject(stored)) return {}
  const probe = defaultConfig()
  const out: ConfigOverlay = {}
  for (const key of CONFIG_KEYS) {
    if (!(key in stored)) continue
    const value = stored[key]
    if (key === "reviewers") {
      if (!isObject(value)) continue
      const reviewers: Record<string, unknown> = {}
      for (const [rawId, entry] of Object.entries(value)) {
        const id = normalizeReviewerId(rawId)
        if (!id || !isObject(entry)) continue
        try {
          mergeConfig(probe, { reviewers: { [id]: entry } })
          reviewers[id] = entry
        } catch {
          // Drop this reviewer entry; keep the rest.
        }
      }
      if (Object.keys(reviewers).length > 0) out.reviewers = reviewers
    } else {
      try {
        mergeConfig(probe, { [key]: value })
        out[key] = value
      } catch {
        // Drop this field; keep the rest.
      }
    }
  }
  return out
}

/**
 * Read the saved overlay (only the keys changed via UI/RPC). Storage failures
 * and corrupt values throw, so a caller updating the config never overwrites
 * an unreadable overlay with an empty base.
 */
export async function loadOverlay(ctx: Plugin.Context): Promise<ConfigOverlay> {
  const stored = await ctx.storage.get(CONFIG_KEY)
  if (stored === undefined || stored === null) return {}
  if (!isObject(stored)) throw new Error("stored swarmi config is not an object")
  return sanitizeOverlay(stored)
}

/**
 * Merge a validated partial patch into the saved overlay. Only the touched
 * keys are stored, so plugin `options` in opencode.json keep working for
 * every key the user has not overridden in a UI.
 */
export function mergeOverlay(base: ConfigOverlay, patch: unknown): ConfigOverlay {
  if (patch === undefined || patch === null) return { ...base }
  if (!isObject(patch)) throw new Error("config must be an object")
  const next: ConfigOverlay = { ...base }
  if ("reviewers" in patch) {
    if (!isObject(patch.reviewers)) throw new Error("reviewers must be an object keyed by reviewer id")
    const baseReviewers = isObject(base.reviewers) ? base.reviewers : {}
    const reviewers: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(baseReviewers)) {
      const id = normalizeReviewerId(key)
      if (id) reviewers[id] = isObject(value) ? { ...value } : value
    }
    for (const [key, value] of Object.entries(patch.reviewers)) {
      const id = normalizeReviewerId(key)
      if (!id) throw new Error(`unknown reviewer: ${key}`)
      if (!isObject(value)) throw new Error(`reviewers.${key} must be an object`)
      const prev = isObject(reviewers[id]) ? (reviewers[id] as Record<string, unknown>) : {}
      reviewers[id] = { ...prev, ...value }
    }
    next.reviewers = reviewers
  }
  for (const key of CONFIG_KEYS) {
    if (key === "reviewers") continue
    if (key in patch) next[key] = patch[key]
  }
  return next
}

export async function saveOverlay(ctx: Plugin.Context, overlay: ConfigOverlay): Promise<void> {
  await ctx.storage.set(CONFIG_KEY, JSON.parse(JSON.stringify(overlay)))
}

/**
 * Effective config: defaults <- plugin options <- saved overlay.
 * Stored entries are sanitized field by field, so one invalid value never
 * discards the other saved overrides; an invalid options object falls back to
 * defaults. Callers serialize writes (see applyConfigPatch).
 */
export async function loadConfig(ctx: Plugin.Context): Promise<SwarmiConfig> {
  let cfg = defaultConfig()
  if (isObject(ctx.options)) {
    try {
      cfg = mergeConfig(cfg, ctx.options)
    } catch {
      // Invalid plugin options: keep defaults rather than failing every review.
    }
  }
  try {
    const stored = await ctx.storage.get(CONFIG_KEY)
    if (stored !== undefined && stored !== null && isObject(stored)) {
      try {
        cfg = mergeConfig(cfg, sanitizeOverlay(stored))
      } catch {
        // Overlay did not apply cleanly; keep options/defaults.
      }
    }
  } catch {
    // Storage may be unavailable on a read-only host; defaults still work.
  }
  // Ensure every known reviewer is present and drop any unknown ones.
  const reviewers: Record<string, ReviewerConfig> = {}
  for (const id of REVIEWER_IDS) {
    reviewers[id] = Object.hasOwn(cfg.reviewers, id) ? cfg.reviewers[id]! : { enabled: true, model: null }
  }
  cfg.reviewers = reviewers
  cfg.core = cfg.core.filter((id) => REVIEWER_IDS.includes(id))
  if (cfg.core.length === 0) cfg.core = [...CORE_IDS]
  return cfg
}

/**
 * Validate a partial config patch against the effective config and persist it
 * as an overlay delta. Serialized by the caller; a failed storage read throws
 * instead of overwriting the saved overlay.
 */
export async function applyConfigPatch(ctx: Plugin.Context, rawConfig: string): Promise<SwarmiConfig> {
  const current = await loadConfig(ctx)
  let parsed: unknown
  try {
    parsed = JSON.parse(rawConfig)
  } catch {
    throw new Error("config is not valid JSON")
  }
  const next = mergeConfig(current, parsed)
  const overlay = mergeOverlay(await loadOverlay(ctx), parsed)
  await saveOverlay(ctx, overlay)
  return next
}
