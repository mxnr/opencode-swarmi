import type { Plugin } from "@opencode/plugin"
import { CORE_IDS, REVIEWERS, REVIEWER_IDS, normalizeReviewerId } from "./reviewers.ts"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** Effective reviewer definition: built-in defaults merged with options and saved overrides. */
export interface ReviewerConfig {
  enabled: boolean
  model: ModelRef | null
  /** Short display name (sidebar rows, summary headings, `only` lists). */
  name: string
  /** Lens title shown in prompts and settings. */
  title: string
  /** The reviewer's instructions (its lens and rules). */
  lens: string
  /** True for reviewers defined by the user rather than shipped built-ins. */
  custom: boolean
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
  /** Effective reviewers: built-ins plus custom reviewers. */
  reviewers: Record<string, ReviewerConfig>
}

/** Partial settings saved in storage (only the keys changed via UI/RPC), overlaid on plugin options. */
export type ConfigOverlay = Record<string, unknown>

export const CONFIG_KEY = "swarmi.config"

const CONFIG_KEYS = ["agent", "parallel", "timeoutMs", "minApproveRatio", "defaultModel", "core", "reviewers"] as const
const REVIEWER_PATCH_KEYS = ["enabled", "model", "name", "title", "lens", "reset", "custom", "createOnly", "updateOnly"] as const
/** Fields kept in the saved overlay (derived/validation-only fields are not persisted). */
const OVERLAY_REVIEWER_FIELDS = ["enabled", "model", "name", "title", "lens", "reset"] as const

/** Custom reviewer ids: lowercase letters, digits and single hyphens, at least 2 characters. Built-in ids and names are reserved. */
const CUSTOM_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const RESERVED_KEYS = new Set([
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
])

export function isValidCustomId(raw: string): boolean {
  return raw.length >= 2 && raw.length <= 32 && CUSTOM_ID_RE.test(raw) && !RESERVED_KEYS.has(raw) && raw !== "rv"
}

// Case-insensitive and tolerant of Markdown decoration around the labels (same shapes parseVerdict accepts).
const PROTOCOL_MARKERS = /verdict[*_`\s]*:|findings[*_`\s]*:/i

function cleanLabel(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new Error(`${field} must be a non-empty string`)
  const text = value.trim()
  if (!text) throw new Error(`${field} must be a non-empty string`)
  if (CONTROL_CHARS.test(text)) throw new Error(`${field} must not contain control characters or newlines`)
  if (text.length > max) throw new Error(`${field} must be at most ${max} characters`)
  if (PROTOCOL_MARKERS.test(text)) throw new Error(`${field} must not contain verdict protocol markers`)
  return text
}

let BUILTIN_DEFAULTS: Record<string, ReviewerConfig> | null = null

/** Shipped built-in reviewer definitions, built once and cloned by callers. */
function builtinDefaults(): Record<string, ReviewerConfig> {
  if (BUILTIN_DEFAULTS) return BUILTIN_DEFAULTS
  const reviewers: Record<string, ReviewerConfig> = {}
  for (const def of REVIEWERS) {
    reviewers[def.id] = {
      enabled: true,
      model: null,
      name: def.name,
      title: def.title,
      lens: def.lens,
      custom: false,
    }
  }
  BUILTIN_DEFAULTS = reviewers
  return reviewers
}

export function defaultConfig(): SwarmiConfig {
  return {
    agent: "explore",
    parallel: 4,
    timeoutMs: 300_000,
    minApproveRatio: 0.8,
    defaultModel: null,
    core: [...CORE_IDS],
    reviewers: Object.fromEntries(Object.entries(builtinDefaults()).map(([id, entry]) => [id, cloneReviewer(entry)])),
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function cloneReviewer(entry: ReviewerConfig): ReviewerConfig {
  return { ...entry, model: entry.model ? { ...entry.model } : null }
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

/** Apply a validated partial reviewer entry over an existing effective entry. */
function mergeReviewerEntry(existing: ReviewerConfig, value: Record<string, unknown>, key: string): ReviewerConfig {
  for (const field of Object.keys(value)) {
    if (!(REVIEWER_PATCH_KEYS as readonly string[]).includes(field)) {
      throw new Error(`reviewers.${key}.${field} is not a known key`)
    }
  }
  if ("reset" in value && typeof value.reset !== "boolean") {
    throw new Error(`reviewers.${key}.reset must be boolean`)
  }
  // `custom` is derived from the id (built-in vs custom); accepted as a boolean so a getConfig
  // snapshot can be sent back through setConfig unchanged, then ignored.
  if ("custom" in value && typeof value.custom !== "boolean") {
    throw new Error(`reviewers.${key}.custom must be boolean`)
  }
  if ("createOnly" in value && typeof value.createOnly !== "boolean") {
    throw new Error(`reviewers.${key}.createOnly must be boolean`)
  }
  if ("updateOnly" in value && typeof value.updateOnly !== "boolean") {
    throw new Error(`reviewers.${key}.updateOnly must be boolean`)
  }
  const entry = cloneReviewer(existing)
  if ("enabled" in value) {
    if (typeof value.enabled !== "boolean") throw new Error(`reviewers.${key}.enabled must be boolean`)
    entry.enabled = value.enabled
  }
  if ("model" in value) entry.model = normalizeModel(value.model)
  if ("name" in value) entry.name = cleanLabel(value.name, `reviewers.${key}.name`, 40)
  if ("title" in value) entry.title = cleanLabel(value.title, `reviewers.${key}.title`, 120)
  if ("lens" in value) {
    if (typeof value.lens !== "string" || !value.lens.trim()) {
      throw new Error(`reviewers.${key}.lens must be a non-empty string`)
    }
    if (value.lens.length > 4000) throw new Error(`reviewers.${key}.lens must be at most 4000 characters`)
    if (PROTOCOL_MARKERS.test(value.lens)) {
      throw new Error(`reviewers.${key}.lens must not contain verdict protocol markers`)
    }
    entry.lens = value.lens.trim()
  }
  return entry
}

/**
 * Resolve an id, name or FAILED-line token (`rv-docs(BLOCK)`, `security (MISSING)`) to a
 * reviewer present in the effective map. Built-in ids/names/aliases win; then custom ids;
 * then any reviewer's display name (including renamed built-ins). Exact matches come before
 * the FAILED-line suffix is stripped, so display names may contain parentheses.
 */
export function resolveReviewerKey(cfg: SwarmiConfig, raw: string): string | null {
  const input = String(raw ?? "").trim()
  if (!input) return null
  const lower = input.toLowerCase()
  const lookup = (key: string): string | null => {
    if (!key) return null
    const builtin = normalizeReviewerId(key)
    if (builtin) return builtin
    if (Object.hasOwn(cfg.reviewers, key)) return key
    for (const [id, entry] of Object.entries(cfg.reviewers)) {
      if (String(entry.name ?? "").toLowerCase() === key) return id
    }
    return null
  }
  const exact = lookup(lower)
  if (exact) return exact
  const stripped = lower.replace(/\s*\((?:block|missing)\)\s*$/, "").trim()
  if (stripped && stripped !== lower) return lookup(stripped)
  return null
}

/** Merge a partial patch over a base config, validating every recognized key. */
export function mergeConfig(base: SwarmiConfig, patch: unknown): SwarmiConfig {
  if (patch === undefined || patch === null) {
    return { ...base, reviewers: Object.fromEntries(Object.entries(base.reviewers).map(([k, v]) => [k, cloneReviewer(v)])) }
  }
  if (!isObject(patch)) throw new Error("config must be an object")
  const next: SwarmiConfig = {
    ...base,
    reviewers: Object.fromEntries(Object.entries(base.reviewers).map(([k, v]) => [k, cloneReviewer(v)])),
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

  // Reviewers are processed before `core`, so a patch can add a custom reviewer and put it in core at once.
  if ("reviewers" in patch) {
    if (!isObject(patch.reviewers)) throw new Error("reviewers must be an object keyed by reviewer id")
    const defaults = builtinDefaults()
    const reviewerPatch = Object.entries(patch.reviewers)
    // Tombstones first: removing/resetting a reviewer frees its display name and stops later entries
    // in the same patch from colliding with a reviewer that is on its way out.
    for (const [key, value] of reviewerPatch) {
      if (value !== null) continue
      const builtinId = normalizeReviewerId(key)
      if (builtinId) {
        // Reset a built-in reviewer to its shipped definition.
        next.reviewers[builtinId] = cloneReviewer(defaults[builtinId]!)
        continue
      }
      if (!isValidCustomId(key)) {
        throw new Error(`unknown reviewer: ${key} (custom ids use lowercase letters, digits and hyphens)`)
      }
      // Remove a custom reviewer; absent custom ids are a no-op.
      if (Object.hasOwn(next.reviewers, key) && next.reviewers[key]!.custom) delete next.reviewers[key]
    }
    for (const [key, value] of reviewerPatch) {
      if (value === null) continue
      const builtinId = normalizeReviewerId(key)
      if (builtinId) {
        if (!isObject(value)) throw new Error(`reviewers.${key} must be an object`)
        // `createOnly: true` (Add reviewer flows) refuses to overwrite an existing or reserved reviewer id.
        if (value.createOnly === true) {
          throw new Error(`reviewer id "${key}" is already used or reserved — pick a new id`)
        }
        // `reset: true` starts from the shipped definition, discarding option/overlay overrides first.
        const baseEntry = value.reset === true ? defaults[builtinId]! : next.reviewers[builtinId]!
        const merged = mergeReviewerEntry(baseEntry, value, key)
        const conflict = normalizeReviewerId(merged.name)
        if (conflict && conflict !== builtinId) {
          throw new Error(`reviewers.${key}.name "${merged.name}" conflicts with another built-in reviewer`)
        }
        next.reviewers[builtinId] = merged
        continue
      }
      if (!isValidCustomId(key)) {
        throw new Error(`unknown reviewer: ${key} (custom ids use lowercase letters, digits and hyphens)`)
      }
      if (!isObject(value)) throw new Error(`reviewers.${key} must be an object`)
      if (value.createOnly === true && Object.hasOwn(next.reviewers, key)) {
        throw new Error(`reviewer id "${key}" already exists — pick a new id`)
      }
      // `updateOnly: true` (Edit reviewer flows) refuses to resurrect a custom reviewer that was
      // removed elsewhere while the editor was open.
      if (value.updateOnly === true && !(Object.hasOwn(next.reviewers, key) && next.reviewers[key]!.custom)) {
        throw new Error(`reviewer "${key}" no longer exists — it may have been removed elsewhere`)
      }
      const existing = Object.hasOwn(next.reviewers, key) && next.reviewers[key]!.custom ? next.reviewers[key] : undefined
      const baseName = key.replace(/^rv-/, "")
      const seed: ReviewerConfig =
        value.reset === true || !existing
          ? {
              enabled: true,
              model: null,
              name: baseName,
              title: baseName,
              lens: "",
              custom: true,
            }
          : existing
      const merged = mergeReviewerEntry(seed, value, key)
      merged.custom = true
      merged.name = cleanLabel(merged.name, `reviewers.${key}.name`, 40)
      merged.title = cleanLabel(merged.title, `reviewers.${key}.title`, 120)
      if (!merged.lens.trim()) throw new Error(`reviewers.${key}.lens is required for a custom reviewer`)
      if (normalizeReviewerId(merged.name)) {
        throw new Error(`reviewers.${key}.name "${merged.name}" conflicts with a built-in reviewer name`)
      }
      next.reviewers[key] = merged
    }
    // Display names are lookup keys for `only` and `core`, so names and ids must not collide.
    const byName = new Map<string, string>()
    for (const [id, entry] of Object.entries(next.reviewers)) {
      const lower = entry.name.toLowerCase()
      const other = byName.get(lower)
      if (other && other !== id) {
        throw new Error(`reviewer name "${entry.name}" is used by both ${other} and ${id}`)
      }
      byName.set(lower, id)
    }
    const ids = new Set(Object.keys(next.reviewers).map((id) => id.toLowerCase()))
    for (const [id, entry] of Object.entries(next.reviewers)) {
      const name = entry.name.toLowerCase()
      if (ids.has(name) && name !== id.toLowerCase()) {
        throw new Error(`reviewer name "${entry.name}" conflicts with reviewer id ${name}`)
      }
    }
  }

  if ("core" in patch) {
    if (!Array.isArray(patch.core)) throw new Error("core must be an array of reviewer ids")
    const core: string[] = []
    for (const item of patch.core) {
      const raw = String(item)
      const id = resolveReviewerKey(next, raw)
      if (!id || !Object.hasOwn(next.reviewers, id)) throw new Error(`unknown reviewer in core: ${raw}`)
      if (!core.includes(id)) core.push(id)
    }
    if (core.length === 0) throw new Error("core must contain at least one reviewer")
    next.core = core
  } else {
    // A removed custom reviewer leaves core automatically; fall back to the built-in core if it empties.
    next.core = next.core.filter((id) => Object.hasOwn(next.reviewers, id))
    if (next.core.length === 0) next.core = CORE_IDS.filter((id) => Object.hasOwn(next.reviewers, id))
  }

  // Prevent unknown keys from silently becoming part of the config.
  for (const key of Object.keys(patch)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) throw new Error(`unknown config key: ${key}`)
  }
  return next
}

/**
 * Keep only recognized, valid fields from a stored overlay. Invalid or stale
 * entries are dropped one by one so they cannot discard the valid saved
 * settings. `base` is the config the overlay will be applied over (defaults
 * plus plugin options), so partial overrides of option-defined custom
 * reviewers validate against their declared instructions. `null` reviewer
 * entries are kept: they reset a built-in to its shipped definition or remove
 * a custom reviewer (including one defined in options).
 */
export function sanitizeOverlay(stored: unknown, base: SwarmiConfig = defaultConfig()): ConfigOverlay {
  if (!isObject(stored)) return {}
  let probe = mergeConfig(base, {})
  const out: ConfigOverlay = {}
  if (isObject(stored.reviewers)) {
    const entries: Array<{ canonical: string; value: unknown }> = []
    for (const [rawId, entry] of Object.entries(stored.reviewers)) {
      const builtin = normalizeReviewerId(rawId)
      const canonical = builtin ?? (isValidCustomId(rawId) ? rawId : null)
      if (!canonical) continue
      if (entry === null) {
        try {
          probe = mergeConfig(probe, { reviewers: { [canonical]: null } })
          entries.push({ canonical, value: null })
        } catch {
          // Drop this entry; keep the rest.
        }
        continue
      }
      if (!isObject(entry)) continue
      entries.push({ canonical, value: entry })
    }
    // Second pass: validate non-null entries against the probe after all tombstones applied.
    // This makes overlay semantics order-independent (add-then-remove, presets, renames).
    const kept: Array<{ canonical: string; value: unknown }> = entries.filter((entry) => entry.value === null)
    for (const entry of entries) {
      if (entry.value === null) continue
      try {
        probe = mergeConfig(probe, { reviewers: { [entry.canonical]: entry.value } })
        kept.push(entry)
      } catch {
        // Drop this reviewer entry; keep the rest.
      }
    }
    const reviewers: Record<string, unknown> = {}
    for (const { canonical, value } of kept) reviewers[canonical] = value
    if (Object.keys(reviewers).length > 0) out.reviewers = reviewers
  }
  for (const key of ["agent", "parallel", "timeoutMs", "minApproveRatio", "defaultModel"] as const) {
    if (!(key in stored)) continue
    try {
      probe = mergeConfig(probe, { [key]: stored[key] })
      out[key] = stored[key]
    } catch {
      // Drop this field; keep the rest.
    }
  }
  if ("core" in stored && Array.isArray(stored.core)) {
    // Drop core entries that no longer resolve (for example a removed custom reviewer), keep the rest.
    const core: string[] = []
    for (const item of stored.core) {
      const id = resolveReviewerKey(probe, String(item))
      if (id && !core.includes(id)) core.push(id)
    }
    if (core.length > 0) {
      try {
        probe = mergeConfig(probe, { core })
        out.core = core
      } catch {
        // Drop core; the default core applies.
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
  return sanitizeOverlay(stored, configFromOptions(ctx))
}

/**
 * Merge a validated partial patch into the saved overlay. Only the touched
 * keys are stored, so plugin `options` in opencode.json keep working for
 * every key the user has not overridden in a UI. `reviewers.<id>: null`
 * stores a tombstone: it resets a built-in to its shipped definition (masking
 * any option override) or removes a custom reviewer, even one declared in
 * plugin options.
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
      const canonical = normalizeReviewerId(key) ?? (isValidCustomId(key) ? key : null)
      if (!canonical) continue
      reviewers[canonical] = isObject(value) ? { ...value } : value
    }
    for (const [key, value] of Object.entries(patch.reviewers)) {
      const builtin = normalizeReviewerId(key)
      if (!builtin && !isValidCustomId(key)) throw new Error(`unknown reviewer: ${key}`)
      const canonical = builtin ?? key
      if (value === null) {
        // Tombstone: resets a built-in to its shipped definition, or removes a custom reviewer
        // even when it is declared in plugin options or an earlier overlay.
        reviewers[canonical] = null
        continue
      }
      if (!isObject(value)) throw new Error(`reviewers.${key} must be an object`)
      const prevRaw = reviewers[canonical]
      // A tombstone (`null`) followed by a partial patch becomes `{ reset: true, ...fields }` so
      // the reset to the shipped definition (or fresh custom seed) survives the reload. An
      // explicit `reset: true` in the patch discards previously stored override fields.
      const prev =
        value.reset === true
          ? {}
          : prevRaw === null
            ? { reset: true }
            : isObject(prevRaw)
              ? (prevRaw as Record<string, unknown>)
              : {}
      const clean: Record<string, unknown> = {}
      for (const field of OVERLAY_REVIEWER_FIELDS) {
        if (field in value) clean[field] = value[field]
      }
      reviewers[canonical] = { ...prev, ...clean }
    }
    // Store tombstones first so sequential consumers (and humans reading the config) see removals first.
    const ordered: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(reviewers)) if (value === null) ordered[key] = null
    for (const [key, value] of Object.entries(reviewers)) if (value !== null) ordered[key] = value
    next.reviewers = ordered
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
 * Defaults merged with plugin `options` (no saved overlay). Project-level `opencode.json`
 * options are not trusted with reviewer instructions: only built-in reviewers' `enabled`/`model`
 * and the scalar settings are read from options. Custom reviewers and `lens`/`name`/`title`
 * overrides are accepted only from the saved user-level overlay (setConfig / Settings / presets).
 * Invalid options fall back to defaults.
 */
function configFromOptions(ctx: Plugin.Context): SwarmiConfig {
  const cfg = defaultConfig()
  if (!isObject(ctx.options)) return cfg
  const patch: Record<string, unknown> = {}
  for (const key of ["parallel", "timeoutMs", "minApproveRatio", "defaultModel", "core"] as const) {
    if (key in ctx.options) patch[key] = ctx.options[key]
  }
  if (isObject(ctx.options.reviewers)) {
    const reviewers: Record<string, { enabled?: boolean; model?: unknown }> = {}
    for (const [key, value] of Object.entries(ctx.options.reviewers)) {
      const builtinId = normalizeReviewerId(key)
      if (!builtinId || !isObject(value)) continue
      const entry: { enabled?: boolean; model?: unknown } = {}
      if (typeof value.enabled === "boolean") entry.enabled = value.enabled
      if ("model" in value) entry.model = value.model
      if (Object.keys(entry).length > 0) reviewers[builtinId] = entry
    }
    if (Object.keys(reviewers).length > 0) patch.reviewers = reviewers
  }
  try {
    return mergeConfig(cfg, patch)
  } catch {
    return cfg
  }
}

/**
 * Effective config: defaults <- plugin options <- saved overlay.
 * Stored entries are sanitized field by field, so one invalid value never
 * discards the other saved overrides; an invalid options object falls back to
 * defaults. Callers serialize writes (see applyConfigPatch).
 */
export async function loadConfig(ctx: Plugin.Context): Promise<SwarmiConfig> {
  let cfg = configFromOptions(ctx)
  try {
    const stored = await ctx.storage.get(CONFIG_KEY)
    if (stored !== undefined && stored !== null && isObject(stored)) {
      try {
        cfg = mergeConfig(cfg, sanitizeOverlay(stored, cfg))
      } catch {
        // Overlay did not apply cleanly; keep options/defaults.
      }
    }
  } catch {
    // Storage may be unavailable on a read-only host; defaults still work.
  }
  // Ensure the shipped built-ins are always present with complete fields.
  const defaults = defaultConfig()
  for (const id of REVIEWER_IDS) {
    if (!Object.hasOwn(cfg.reviewers, id)) cfg.reviewers[id] = cloneReviewer(defaults.reviewers[id]!)
  }
  for (const [id, entry] of Object.entries(cfg.reviewers)) {
    if (entry.name && entry.title && entry.lens) continue
    cfg.reviewers[id] = cloneReviewer(defaults.reviewers[id] ?? entry)
    if (!cfg.reviewers[id]!.lens) delete cfg.reviewers[id]
  }
  cfg.core = cfg.core.filter((id) => Object.hasOwn(cfg.reviewers, id))
  if (cfg.core.length === 0) cfg.core = CORE_IDS.filter((id) => Object.hasOwn(cfg.reviewers, id))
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
  // Persist core entries as canonical reviewer ids (mergeConfig already resolved names/aliases),
  // so renaming a custom reviewer later does not break the saved core gate.
  const overlayPatch =
    isObject(parsed) && "core" in parsed ? { ...parsed, core: [...next.core] } : parsed
  const overlay = mergeOverlay(await loadOverlay(ctx), overlayPatch)
  await saveOverlay(ctx, overlay)
  return next
}
