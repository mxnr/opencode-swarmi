import test from "node:test"
import assert from "node:assert/strict"
import {
  buildReviewerSnapshot,
  emptyTokens,
  formatCost,
  formatCount,
  formatDuration,
  formatModel,
  MAX_LOG_TEXT,
  redactSecrets,
  summarizeToolInput,
  tokensFromUsage,
} from "../src/detail.ts"

test("token usage sums nested and flat cache fields", () => {
  const usage = tokensFromUsage({ input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 40 } })
  assert.deepEqual(usage, { input: 100, output: 20, reasoning: 5, cacheRead: 300, cacheWrite: 40, total: 465 })
  assert.deepEqual(tokensFromUsage({ input: 10, output: 2, cacheRead: 7, cache_write: 3 }), {
    input: 10,
    output: 2,
    reasoning: 0,
    cacheRead: 7,
    cacheWrite: 3,
    total: 22,
  })
  assert.equal(tokensFromUsage(null), null)
  assert.deepEqual(emptyTokens(), { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 })
})

test("formatters render counts, durations, costs and models", () => {
  assert.equal(formatCount(1234567), "1,234,567")
  assert.equal(formatDuration(250), "0.3s")
  assert.equal(formatDuration(125000), "2m 05s")
  assert.equal(formatCost(0), "")
  assert.equal(formatCost(0.0042), "$0.0042")
  assert.equal(formatCost(12.5), "$12.50")
  assert.equal(formatModel({ providerID: "p", id: "m", variant: "high" }), "p/m#high")
  assert.equal(formatModel({}), undefined)
})

test("tool summaries and snapshots expose activity, tokens and a bounded log", () => {
  assert.equal(summarizeToolInput("read", { filePath: "/repo/src/app.ts" }, "/repo"), "src/app.ts")
  assert.equal(summarizeToolInput("grep", { pattern: "TODO", path: "/repo/src" }, "/repo"), "TODO — src")
  assert.equal(summarizeToolInput("read", '{"filePath":"/repo/src/ap'), "")
  const startedAt = 1_000
  const messages = [
    { type: "user", time: { created: 1_100 }, text: "Review this diff" },
    {
      type: "assistant",
      time: { completed: 2_500 },
      finish: "stop",
      tokens: { input: 1000, output: 100, reasoning: 50, cache: { read: 500, write: 20 } },
      cost: 0.01,
      content: [
        { type: "tool", name: "read", state: { status: "completed", input: { filePath: "/repo/src/app.ts" } } },
        { type: "text", text: "VERDICT: BLOCK\napi_key=hunter2hunter2" },
      ],
    },
  ]
  const snap = buildReviewerSnapshot(messages, { startedAt, directory: "/repo", working: false })
  assert.equal(snap.tokens.total, 1670)
  assert.equal(snap.steps, 1)
  assert.equal(snap.activity, "")
  assert.match(snap.report, /hunter2hunter2=??|\[redacted\]/)
  assert.doesNotMatch(snap.report, /hunter2hunter2/)
  assert.equal(snap.log[0]!.kind, "prompt")
  assert.equal(snap.log[1]!.text, "read · src/app.ts")
  const working = buildReviewerSnapshot(messages, { startedAt, directory: "/repo", working: true })
  assert.ok(working.activity.length > 0)
})

test("snapshots cap logs/reports and redact obvious credentials", () => {
  const content = Array.from({ length: 120 }, (_, i) => ({ type: "reasoning", text: `thought ${i}` }))
  const snap = buildReviewerSnapshot([{ type: "assistant", content }])
  assert.equal(snap.log.length, 80)
  assert.equal(snap.log[0]!.text, "thought 40")
  assert.ok(snap.log.every((entry) => entry.text.length <= MAX_LOG_TEXT))
  assert.equal(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz"), "Authorization: [redacted]")
  assert.equal(redactSecrets("api_key = hunter2hunter2"), "api_key = [redacted]")
  assert.equal(redactSecrets("DB_PASSWORD=hunter2hunter2"), "DB_PASSWORD=[redacted]")
  assert.equal(redactSecrets("AWS_SECRET_ACCESS_KEY=abcd1234efgh5678"), "AWS_SECRET_ACCESS_KEY=[redacted]")
  assert.equal(redactSecrets('{"secretAccessKey":"abcd1234efgh5678"}'), '{"secretAccessKey":"[redacted]"}')
  assert.equal(redactSecrets('{"password":"truncated-secret'), '{"password":"[redacted]"')
  assert.equal(redactSecrets('{"api_key": "hunter2hunter2"}'), '{"api_key": "[redacted]"}')
  assert.equal(redactSecrets('password = "correct horse battery"'), 'password = "[redacted]"')
  assert.equal(redactSecrets("token sk-" + "a".repeat(24)), "token [redacted key]")
  const long = buildReviewerSnapshot([{ type: "assistant", content: [{ type: "text", text: "x".repeat(12000) }] }])
  assert.ok(long.report.length <= 10_000)
  assert.ok(buildReviewerSnapshot([{ type: "assistant", content: [{ type: "text", text: "x".repeat(13000) }] }]).report.length > 0)
  assert.doesNotMatch(buildReviewerSnapshot([{ type: "assistant", content: [{ type: "text", text: "a\u001b[31mb" }] }]).report, /\u001b/)
})
