import test from "node:test"
import assert from "node:assert/strict"
import {
  applyConfigPatch,
  CONFIG_KEY,
  defaultConfig,
  loadConfig,
  loadOverlay,
  mergeConfig,
  mergeOverlay,
  normalizeModel,
  saveOverlay,
} from "../src/config.ts"
import { CORE_IDS, REVIEWER_IDS } from "../src/reviewers.ts"

function makeCtx(options: any = {}, stored?: unknown) {
  const store = new Map<string, unknown>()
  if (stored !== undefined) store.set(CONFIG_KEY, stored)
  return {
    options,
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    },
    store,
  } as any
}

test("defaultConfig has all reviewers, core gate and safe defaults", () => {
  const cfg = defaultConfig()
  assert.equal(cfg.parallel, 4)
  assert.equal(cfg.timeoutMs, 300_000)
  assert.equal(cfg.minApproveRatio, 0.8)
  assert.equal(cfg.defaultModel, null)
  assert.deepEqual(cfg.core, [...CORE_IDS])
  assert.deepEqual(Object.keys(cfg.reviewers).sort(), [...REVIEWER_IDS].sort())
  for (const r of Object.values(cfg.reviewers)) assert.deepEqual(r, { enabled: true, model: null })
})

test("mergeConfig validates values instead of coercing them", () => {
  const base = defaultConfig()
  for (const bad of [null, "", "0.5", false, [], {}]) {
    assert.throws(() => mergeConfig(base, { minApproveRatio: bad }), /minApproveRatio/)
  }
  // Empty / non-numeric integer fields keep the current value instead of clamping to the minimum.
  assert.equal(mergeConfig(base, { parallel: "" }).parallel, 4)
  assert.equal(mergeConfig(base, { parallel: "  " }).parallel, 4)
  assert.equal(mergeConfig(base, { parallel: false }).parallel, 4)
  assert.equal(mergeConfig(base, { timeoutMs: "" }).timeoutMs, 300_000)
  assert.equal(mergeConfig(base, { parallel: "2" }).parallel, 2)
  assert.equal(mergeConfig(base, { parallel: 99 }).parallel, 10)
  assert.equal(mergeConfig(base, { timeoutMs: 1 }).timeoutMs, 1_000)
  assert.throws(() => mergeConfig(base, { nope: true }), /unknown config key/)
  assert.throws(() => mergeConfig(base, { core: [] }), /at least one reviewer/)
  assert.throws(() => mergeConfig(base, { core: ["rv-nope"] }), /unknown reviewer/)
})

test("mergeConfig rejects prototype pollution keys", () => {
  const base = defaultConfig()
  const payload = JSON.parse('{"reviewers":{"__proto__":{"enabled":false},"constructor":{"enabled":false}}}')
  assert.throws(() => mergeConfig(base, payload), /unknown reviewer/)
  assert.equal(({} as any).enabled, undefined)
  const payload2 = JSON.parse('{"__proto__":{"polluted":true}}')
  assert.throws(() => mergeConfig(base, payload2), /unknown config key/)
  assert.equal(({} as any).polluted, undefined)
})

test("mergeConfig normalizes models, reviewer names and aliases", () => {
  const cfg = mergeConfig(defaultConfig(), {
    defaultModel: "opencode-go/deepseek-v4.1-flash",
    reviewers: {
      security: { enabled: false, model: "opencode-go/kimi-k3.2-flash#high" },
      "rv-perf": { enabled: false },
    },
    core: ["tests", "rv-security", "tests"],
  })
  assert.deepEqual(cfg.defaultModel, { providerID: "opencode-go", id: "deepseek-v4.1-flash" })
  assert.deepEqual(cfg.reviewers["rv-security"], {
    enabled: false,
    model: { providerID: "opencode-go", id: "kimi-k3.2-flash", variant: "high" },
  })
  assert.deepEqual(cfg.reviewers["rv-perf"], { enabled: false, model: null })
  assert.deepEqual(cfg.core, ["rv-tests", "rv-security"])
  assert.throws(() => normalizeModel("no-slash"), /provider\/model/)
  assert.equal(normalizeModel(null), null)
})

test("loadConfig layers defaults <- plugin options <- saved overlay", async () => {
  const ctx = makeCtx({ defaultModel: "a/b", parallel: 2, reviewers: { perf: { enabled: false } } })
  await saveOverlay(ctx, mergeOverlay({}, { reviewers: { security: { enabled: false } } }))
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.parallel, 2)
  assert.deepEqual(cfg.defaultModel, { providerID: "a", id: "b" })
  assert.equal(cfg.reviewers["rv-perf"].enabled, false)
  assert.equal(cfg.reviewers["rv-security"].enabled, false)
  // Keys never touched by the overlay still follow plugin options.
  assert.equal(cfg.agent, "explore")
  assert.equal(cfg.timeoutMs, 300_000)
})

test("overlay stores only touched keys so plugin options are never shadowed", async () => {
  const ctx = makeCtx({ defaultModel: "a/b" })
  const base = await loadOverlay(ctx)
  const overlay = mergeOverlay(base, { reviewers: { perf: { enabled: false } } })
  await saveOverlay(ctx, overlay)
  assert.deepEqual(ctx.store.get(CONFIG_KEY), { reviewers: { "rv-perf": { enabled: false } } })
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.reviewers["rv-perf"].enabled, false)
  assert.deepEqual(cfg.defaultModel, { providerID: "a", id: "b" })
  // Two partial patches compose instead of overwriting each other.
  const overlay2 = mergeOverlay(await loadOverlay(ctx), { reviewers: { "rv-security": { model: "c/d" } } })
  assert.deepEqual(overlay2, {
    reviewers: { "rv-perf": { enabled: false }, "rv-security": { model: "c/d" } },
  })
})

test("loadConfig cleans stale reviewer ids instead of discarding valid stored settings", async () => {
  const ctx = makeCtx({}, {
    parallel: 3,
    reviewers: { "rv-retired": { enabled: false }, perf: { enabled: false } },
    core: ["rv-retired"],
    defaultModel: "x/y",
  })
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.parallel, 3)
  assert.equal(cfg.reviewers["rv-perf"].enabled, false)
  assert.deepEqual(cfg.defaultModel, { providerID: "x", id: "y" })
  assert.deepEqual(cfg.core, [...CORE_IDS])
  assert.equal(Object.hasOwn(cfg.reviewers, "rv-retired"), false)
})

test("loadConfig falls back to defaults when stored config is invalid", async () => {
  const ctx = makeCtx({}, { parallel: "not a number", nope: 1 })
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.parallel, 4)
  assert.deepEqual(cfg.core, [...CORE_IDS])
})

test("reviewer entries reject unknown keys", () => {
  const base = defaultConfig()
  assert.throws(() => mergeConfig(base, { reviewers: { perf: { enable: false } } }), /not a known key/)
  assert.throws(() => mergeConfig(base, { reviewers: { perf: { models: "p/m" } } }), /not a known key/)
  assert.doesNotThrow(() => mergeConfig(base, { reviewers: { perf: { enabled: false, model: null } } }))
})

test("sanitizeOverlay drops only invalid stored fields, keeping the valid ones", async () => {
  const ctx = makeCtx({}, {
    defaultModel: "p/m",
    agent: "",
    parallel: "bad",
    minApproveRatio: "0.8",
    reviewers: { perf: { enabled: false }, security: { enable: true }, "rv-old": { enabled: false } },
    core: ["rv-old"],
    nope: 1,
  })
  const cfg = await loadConfig(ctx)
  assert.deepEqual(cfg.defaultModel, { providerID: "p", id: "m" }) // kept
  assert.equal(cfg.reviewers["rv-perf"].enabled, false) // kept
  assert.equal(cfg.reviewers["rv-security"].enabled, true) // invalid entry dropped, default kept
  assert.equal(cfg.agent, "explore") // invalid field dropped
  assert.equal(cfg.minApproveRatio, 0.8)
  assert.deepEqual(cfg.core, ["rv-correctness", "rv-security", "rv-tests", "rv-errors"])
})

test("applyConfigPatch persists only touched keys and composes patches", async () => {
  const ctx = makeCtx({ defaultModel: "a/b", parallel: 2 })
  await applyConfigPatch(ctx, JSON.stringify({ reviewers: { perf: { enabled: false } } }))
  await applyConfigPatch(ctx, JSON.stringify({ reviewers: { security: { model: "c/d" } } }))
  await applyConfigPatch(ctx, JSON.stringify({ parallel: 6 }))
  const overlay = ctx.store.get(CONFIG_KEY)
  assert.deepEqual(overlay, {
    parallel: 6,
    reviewers: { "rv-perf": { enabled: false }, "rv-security": { model: "c/d" } },
  })
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.parallel, 6)
  assert.equal(cfg.reviewers["rv-perf"].enabled, false)
  assert.deepEqual(cfg.reviewers["rv-security"].model, { providerID: "c", id: "d" })
  // The untouched option still comes from plugin options, not from a baked-in snapshot.
  assert.deepEqual(cfg.defaultModel, { providerID: "a", id: "b" })
})

test("applyConfigPatch rejects invalid patches without changing the overlay", async () => {
  const ctx = makeCtx()
  await applyConfigPatch(ctx, JSON.stringify({ parallel: 3 }))
  const before = JSON.stringify(ctx.store.get(CONFIG_KEY))
  await assert.rejects(() => applyConfigPatch(ctx, "{not json"), /not valid JSON/)
  await assert.rejects(() => applyConfigPatch(ctx, JSON.stringify({ nope: 1 })), /unknown config key/)
  await assert.rejects(() => applyConfigPatch(ctx, JSON.stringify({ reviewers: { perf: { enabled: "yes" } } })), /boolean/)
  await assert.rejects(() => applyConfigPatch(ctx, '{"reviewers":{"__proto__":{"enabled":false}}}'), /unknown reviewer/)
  assert.equal(JSON.stringify(ctx.store.get(CONFIG_KEY)), before)
})

test("applyConfigPatch refuses to overwrite the overlay when storage cannot be read", async () => {
  let reads = 0
  const store = new Map<string, unknown>()
  const ctx: any = {
    options: {},
    storage: {
      get: async (key: string) => {
        reads += 1
        if (reads > 1) throw new Error("disk on fire")
        return store.get(key)
      },
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    },
  }
  await assert.rejects(() => applyConfigPatch(ctx, JSON.stringify({ parallel: 3 })), /disk on fire/)
  assert.equal(store.has(CONFIG_KEY), false)
})

test("loadOverlay throws on unreadable storage and sanitizes entries", async () => {
  const ctx = makeCtx({}, { parallel: 3, agent: "", nope: true })
  const overlay = await loadOverlay(ctx)
  assert.deepEqual(overlay, { parallel: 3 })
  const broken: any = {
    options: {},
    storage: {
      get: async () => {
        throw new Error("io failure")
      },
    },
  }
  await assert.rejects(() => loadOverlay(broken), /io failure/)
})
