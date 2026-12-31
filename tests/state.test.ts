import test from "node:test"
import assert from "node:assert/strict"
import { withIgnoredAgents, type RunState } from "../src/state.ts"

function sample(): RunState {
  return {
    runId: "r-1",
    mode: "core",
    status: "passed",
    startedAt: 1,
    finishedAt: 2,
    total: 1,
    approve: 1,
    block: 0,
    missing: 0,
    passed: true,
    failed: [],
    agents: [{ id: "rv-correctness", name: "correctness", status: "approve", ms: 10 }],
  }
}

test("withIgnoredAgents appends enabled reviewers missing from the run", () => {
  const base = sample()
  const merged = withIgnoredAgents(base, {
    "rv-correctness": { name: "correctness", enabled: true },
    "rv-security": { name: "security", enabled: true },
    "rv-perf": { name: "perf", enabled: false },
  })
  assert.deepEqual(
    merged.agents.map((agent) => [agent.id, agent.status]),
    [
      ["rv-correctness", "approve"],
      ["rv-security", "ignore"],
    ],
  )
  assert.equal(merged.total, 1)
  assert.equal(merged.approve, 1)
  assert.equal(merged.missing, 0)
  assert.equal(base.agents.length, 1)
})

test("withIgnoredAgents leaves the state unchanged when nothing is missing", () => {
  const base = sample()
  assert.equal(withIgnoredAgents(base, { "rv-correctness": { enabled: true } }), base)
  assert.equal(withIgnoredAgents(base, null), base)
})
