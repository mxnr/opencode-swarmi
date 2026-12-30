import test from "node:test"
import assert from "node:assert/strict"
import { defaultConfig, loadConfig, loadOverlay, saveOverlay, mergeOverlay } from "../src/config.ts"
import { buildPresetOverlay, getPreset, listPresets } from "../src/presets.ts"

function makeCtx(options: any = {}, stored?: unknown) {
  const store = new Map<string, unknown>()
  if (stored !== undefined) store.set("swarmi.config", stored)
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

test("there are four prebuilt presets with distinct combinations", () => {
  const presets = listPresets()
  assert.equal(presets.length, 4)
  assert.deepEqual(presets.map((p) => p.id), ["full", "lean", "security", "frontend"])
  assert.equal(new Set(presets.map((p) => p.reviewers.join(","))).size, 4)
  for (const p of presets) {
    assert.ok(p.name && p.description.length > 20)
    assert.ok(p.core.length >= 1)
    for (const id of p.core) assert.ok(p.reviewers.includes(id), `${p.id}: core ${id} is enabled`)
  }
  // Custom specialists ship their own instructions.
  const security = getPreset("security")!
  assert.deepEqual(security.custom, ["rv-secrets"])
  assert.ok(security.fleet.reviewers["rv-secrets"] && "lens" in security.fleet.reviewers["rv-secrets"]!)
  const frontend = getPreset("frontend")!
  assert.deepEqual(frontend.custom, ["rv-a11y"])
})

test("buildPresetOverlay replaces the fleet and core but keeps saved built-in models", async () => {
  const ctx = makeCtx({ defaultModel: "a/b" })
  // User picks a model for security and a custom reviewer, then switches to the security preset.
  await saveOverlay(ctx, mergeOverlay(await loadOverlay(ctx), {
    reviewers: { security: { model: "c/d" }, "rv-mine": { lens: "Mine." } },
    core: ["rv-security"],
  }))
  const overlay = buildPresetOverlay(await loadOverlay(ctx), "security")
  await saveOverlay(ctx, overlay)
  const cfg = await loadConfig(ctx)
  assert.equal(cfg.reviewers["rv-secrets"].custom, true)
  assert.match(cfg.reviewers["rv-secrets"].lens, /Secrets and supply chain/)
  assert.deepEqual(cfg.reviewers["rv-security"].model, { providerID: "c", id: "d" })
  assert.equal(cfg.reviewers["rv-perf"].enabled, false)
  assert.equal(cfg.reviewers["rv-adversary"].enabled, true)
  assert.deepEqual(cfg.core, ["rv-security", "rv-correctness", "rv-errors"])
  // The previous custom reviewer is not part of the new preset's fleet.
  assert.equal(Object.hasOwn(cfg.reviewers, "rv-mine"), false)
  // Untouched settings (plugin option defaultModel) survive.
  assert.deepEqual(cfg.defaultModel, { providerID: "a", id: "b" })
})

test("lean and frontend presets configure the expected reviewers and core", async () => {
  const ctx = makeCtx()
  await saveOverlay(ctx, buildPresetOverlay({}, "lean"))
  const lean = await loadConfig(ctx)
  const enabledLean = Object.entries(lean.reviewers).filter(([, r]) => r.enabled).map(([id]) => id)
  assert.deepEqual(enabledLean, ["rv-correctness", "rv-security", "rv-tests", "rv-errors"])
  assert.deepEqual(lean.core, ["rv-correctness", "rv-security", "rv-tests", "rv-errors"])

  await saveOverlay(ctx, buildPresetOverlay({}, "frontend"))
  const frontend = await loadConfig(ctx)
  assert.equal(frontend.reviewers["rv-a11y"].custom, true)
  assert.match(frontend.reviewers["rv-a11y"].lens, /Accessibility/)
  assert.deepEqual(frontend.core, ["rv-correctness", "rv-tests", "rv-a11y"])
  assert.equal(frontend.reviewers["rv-security"].enabled, false)
  assert.equal(frontend.reviewers["rv-a11y"].enabled, true)
  assert.equal(frontend.reviewers["frontend"], undefined)
})

test("applyPreset rejects unknown preset ids", () => {
  assert.throws(() => buildPresetOverlay({}, "nope"), /unknown preset: nope/)
})

test("presets tombstone custom reviewers from the overlay that are not part of the preset", async () => {
  const ctx = makeCtx()
  await saveOverlay(ctx, mergeOverlay({}, {
    reviewers: { "rv-docs": { name: "docs", lens: "Check docs." } },
    core: ["rv-docs", "rv-security"],
  }))
  // Before any preset the overlay-defined custom reviewer is active.
  let effective = await loadConfig(ctx)
  assert.equal(effective.reviewers["rv-docs"].custom, true)
  // Applying the lean preset replaces the mix and tombstones the custom reviewer.
  const overlay = buildPresetOverlay(await loadOverlay(ctx), "lean")
  assert.equal(overlay.reviewers["rv-docs"], null)
  await saveOverlay(ctx, overlay)
  effective = await loadConfig(ctx)
  assert.equal(Object.hasOwn(effective.reviewers, "rv-docs"), false)
  const enabled = Object.entries(effective.reviewers).filter(([, r]) => r.enabled).map(([id]) => id)
  assert.deepEqual(enabled, ["rv-correctness", "rv-security", "rv-tests", "rv-errors"])
  assert.deepEqual(effective.core, ["rv-correctness", "rv-security", "rv-tests", "rv-errors"])
  // Only models are kept across preset switches; lens overrides follow the preset/options again.
  const ctx2 = makeCtx({})
  await saveOverlay(ctx2, mergeOverlay({}, { reviewers: { security: { model: "c/d", lens: "Custom lens." } } }))
  await saveOverlay(ctx2, buildPresetOverlay(await loadOverlay(ctx2), "full"))
  const after = await loadConfig(ctx2)
  assert.deepEqual(after.reviewers["rv-security"].model, { providerID: "c", id: "d" })
  assert.notEqual(after.reviewers["rv-security"].lens, "Custom lens.")
})

test("preset tombstones remove earlier custom reviewers before adding preset specialists", async () => {
  const ctx = makeCtx()
  await saveOverlay(ctx, mergeOverlay({}, {
    reviewers: { "my-secrets": { name: "secrets", lens: "Old secrets lens." } },
    core: ["my-secrets", "rv-security"],
  }))
  const effective = await loadConfig(ctx)
  const overlay = buildPresetOverlay(await loadOverlay(ctx), "security")
  // Tombstone is written before the preset specialist so validation order removes the name clash first.
  assert.deepEqual(Object.keys(overlay.reviewers as object).slice(0, 1), ["my-secrets"])
  assert.equal((overlay.reviewers as any)["my-secrets"], null)
  await saveOverlay(ctx, overlay)
  const cfg = await loadConfig(ctx)
  assert.equal(Object.hasOwn(cfg.reviewers, "my-secrets"), false)
  assert.equal(cfg.reviewers["rv-secrets"].custom, true)
  assert.match(cfg.reviewers["rv-secrets"].lens, /Secrets and supply chain/)
  assert.deepEqual(cfg.core, ["rv-security", "rv-correctness", "rv-errors"])
})

test("preset overlays supersede built-in overrides while keeping overlay and option models", async () => {
  const overlay = buildPresetOverlay(
    { reviewers: { "rv-security": { model: { providerID: "c", id: "d" }, lens: "Old override." } } },
    "full",
  ) as any
  assert.equal("reset" in overlay.reviewers["rv-security"], false)
  assert.deepEqual(overlay.reviewers["rv-security"].model, { providerID: "c", id: "d" })
  assert.equal("lens" in overlay.reviewers["rv-security"], false)
  const cfg = await loadConfig(makeCtx({}, overlay))
  assert.equal(cfg.reviewers["rv-security"].lens, defaultConfig().reviewers["rv-security"].lens)
  assert.deepEqual(cfg.reviewers["rv-security"].model, { providerID: "c", id: "d" })

  // Models configured in plugin options are not copied into the overlay and stay effective after a preset switch.
  const ctx = makeCtx({ reviewers: { security: { model: "opt/model" } } })
  const effective = await loadConfig(ctx)
  assert.deepEqual(effective.reviewers["rv-security"].model, { providerID: "opt", id: "model" })
  const presetOverlay = buildPresetOverlay(await loadOverlay(ctx), "lean") as any
  assert.equal("model" in presetOverlay.reviewers["rv-security"], false)
  await saveOverlay(ctx, presetOverlay)
  const after = await loadConfig(ctx)
  assert.deepEqual(after.reviewers["rv-security"].model, { providerID: "opt", id: "model" })
  assert.equal(after.reviewers["rv-security"].lens, defaultConfig().reviewers["rv-security"].lens)
  assert.equal(after.reviewers["rv-perf"].enabled, false)
})
