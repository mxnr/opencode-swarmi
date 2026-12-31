import test from "node:test"
import assert from "node:assert/strict"
import { defaultConfig, mergeConfig } from "../src/config.ts"
import { buildOrchestratorPrompt } from "../src/workflow.ts"

test("orchestrator prompt names the enabled core reviewers and bounds the rounds", () => {
  const prompt = buildOrchestratorPrompt("Fix the bug", defaultConfig())
  assert.match(prompt, /USER TASK:\nFix the bug/)
  assert.match(prompt, /"mode":"core"\} \(the fast core reviewers: correctness, security, tests, errors\)/)
  assert.match(prompt, /at most 3 core rounds/)
  assert.match(prompt, /at most 3 full\/only rounds/)
  assert.match(prompt, /"mode":"full"/)
  assert.match(prompt, /"mode":"only"/)
  assert.match(prompt, /Cleanup pass: even when the full gate PASSES/)
  assert.match(prompt, /Do NOT call `swarmi_review` again for this cleanup/)
  assert.match(prompt, /must not trigger another fleet run/)
})

test("orchestrator prompt skips the core gate when no core reviewer is enabled", () => {
  const cfg = mergeConfig(defaultConfig(), {
    reviewers: {
      correctness: { enabled: false },
      security: { enabled: false },
      tests: { enabled: false },
      errors: { enabled: false },
    },
  })
  const prompt = buildOrchestratorPrompt("Fix the bug", cfg)
  assert.match(prompt, /no core reviewers are currently enabled, so skip the core gate/)
  assert.doesNotMatch(prompt, /"mode":"core"/)
  assert.match(prompt, /"mode":"full"/)
})

test("orchestrator prompt handles an empty task", () => {
  assert.match(buildOrchestratorPrompt("   ", defaultConfig()), /no task text was given/)
})

test("orchestrator prompt names custom core reviewers", () => {
  const cfg = mergeConfig(defaultConfig(), {
    reviewers: { "rv-docs": { name: "docs", lens: "Check docs." } },
    core: ["rv-docs", "security"],
  })
  const prompt = buildOrchestratorPrompt("Update the docs", cfg)
  assert.match(prompt, /the fast core reviewers: docs, security/)
})
