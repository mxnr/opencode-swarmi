import type { AgentStatus } from "./state.ts"

/** Token usage for one reviewer session, summed across its model steps. */
export interface ReviewerTokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

export type ReviewerLogKind = "prompt" | "tool" | "text" | "reasoning" | "error"
export type ReviewerLogState = "running" | "completed" | "error"

export interface ReviewerLogEntry {
  /** Milliseconds since the reviewer started, when the source message carried a time. */
  at?: number
  kind: ReviewerLogKind
  text: string
  state?: ReviewerLogState
}

/** Everything the UIs need to explain what one reviewer is doing or did. */
export interface ReviewerDetail {
  id: string
  runId: string
  name: string
  title?: string
  model?: string
  status: AgentStatus
  startedAt?: number
  finishedAt?: number
  ms?: number
  activity: string
  tokens: ReviewerTokens
  cost: number
  steps: number
  report?: string
  error?: string
  log: ReviewerLogEntry[]
}

export interface ReviewerSnapshot {
  tokens: ReviewerTokens
  cost: number
  steps: number
  report: string
  activity: string
  log: ReviewerLogEntry[]
}

export interface SnapshotOptions {
  startedAt?: number
  directory?: string
  working?: boolean
}

export const MAX_LOG_ENTRIES = 80
export const MAX_LOG_TEXT = 500
const MAX_REASONING_TEXT = 360
export const MAX_REPORT_CHARS = 10_000
/** Raw prefix scanned after redaction for log rows, tool inputs and errors (never the whole input). */
const MAX_REDACT_SCAN = 2000

export function emptyTokens(): ReviewerTokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

function tokenCount(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
  // Booleans/arrays/objects are never token counts (Number(true)===1, Number([5])===5).
  return 0
}

/** Pick the first usable numeric alias (skips leading zeros and non-numeric junk). */
function firstTokenCount(...values: unknown[]): number {
  for (const value of values) {
    const n = tokenCount(value)
    if (n > 0) return n
  }
  return 0
}

/** Normalize either TokenUsageInfo (`cache: {read, write}`) or flat cache fields. */
export function tokensFromUsage(usage: unknown): ReviewerTokens | null {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null
  const u = usage as Record<string, any>
  const cache = u.cache && typeof u.cache === "object" && !Array.isArray(u.cache) ? u.cache : {}
  const input = firstTokenCount(u.input, u.inputTokens)
  const output = firstTokenCount(u.output, u.outputTokens)
  const reasoning = firstTokenCount(u.reasoning, u.reasoningTokens)
  const cacheRead = firstTokenCount(cache.read, u.cacheRead, u.cache_read)
  const cacheWrite = firstTokenCount(cache.write, u.cacheWrite, u.cache_write)
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
  }
}

export function addTokens(a: ReviewerTokens, b: ReviewerTokens): ReviewerTokens {
  const input = a.input + b.input
  const output = a.output + b.output
  const reasoning = a.reasoning + b.reasoning
  const cacheRead = a.cacheRead + b.cacheRead
  const cacheWrite = a.cacheWrite + b.cacheWrite
  return { input, output, reasoning, cacheRead, cacheWrite, total: input + output + reasoning + cacheRead + cacheWrite }
}

export function formatModel(model: { providerID?: unknown; id?: unknown; variant?: unknown } | null | undefined): string | undefined {
  if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return undefined
  const variant = typeof model.variant === "string" && model.variant ? `#${model.variant}` : ""
  return `${model.providerID}/${model.id}${variant}`
}

/** Comma-grouped non-negative integer, independent of the host locale. */
export function formatCount(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

export function formatDuration(ms: number): string {
  const value = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`
  // Round to whole seconds first so the seconds component can never render as 60.
  const totalSeconds = Math.round(value / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`
}

export function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return ""
  // Decide the precision after rounding so 0.00999 does not render as "$0.0100"
  // and 0.9999 does not render as "$1.000".
  const rounded4 = Math.round(cost * 10_000) / 10_000
  if (rounded4 === 0) return ""
  if (rounded4 < 0.01) return `$${rounded4.toFixed(4)}`
  const rounded3 = Math.round(cost * 1000) / 1000
  if (rounded3 < 1) return `$${rounded3.toFixed(3)}`
  return `$${(Math.round(cost * 100) / 100).toFixed(2)}`
}


/** Remove control/format characters so hostile text cannot reorder UI output. */
export function stripControlChars(text: string): string {
  return text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\ufff9-\ufffb\u{e0001}\u{e0020}-\u{e007f}]/gu,
    "",
  )
}

/** Best-effort redaction of obvious credential shapes and assignments in untrusted text. */
const SIMPLE_SECRET_PATTERNS: Array<[RegExp, string | ((substring: string, ...args: any[]) => string)]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, "[redacted private key]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted token]"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[redacted key]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[redacted token]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted key]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted token]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted jwt]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[redacted]"],
  [/\b((?:Proxy-)?Authorization|(?:Set-)?Cookie)(\s*[:=]\s*)[^\r\n]+/gi, "$1$2[redacted]"],
  [
    /(?<![A-Za-z0-9])([A-Za-z0-9_-]*(?:password|passwd|passphrase|passcode|api[_-]?key|secret(?:[_-]?access[_-]?key|(?:[_-]?key)?)|secretAccessKey|access[_-]?key(?:[_-]?id)?|signing[_-]?key|encryption[_-]?key|credential(?:s)?|access[_-]?token|refresh[_-]?token|private[_-]?key|token))(["']?\s*[:=]\s*)(?!\s*(?:\[redacted\]|\*{3,}))("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"',;]+)/gi,
    (_m: string, key: string, sep: string, value: string) => {
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : ""
      return `${key}${sep}${quote}[redacted]${quote}`
    },
  ],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^@\s/]+)@/gi, "$1$2:[redacted]@"],
  // Quoted assignments clipped before the closing quote (boundForRedaction cut the tail).
  [
    /(?<![A-Za-z0-9])([A-Za-z0-9_-]*(?:password|passwd|passphrase|passcode|api[_-]?key|secret(?:[_-]?access[_-]?key|(?:[_-]?key)?)|access[_-]?key(?:[_-]?id)?|signing[_-]?key|encryption[_-]?key|credential(?:s)?|access[_-]?token|refresh[_-]?token|private[_-]?key|token))(["']?\s*[:=]\s*)(["'])(?!\[redacted\])[^\r\n]*$/gi,
    (_m: string, key: string, sep: string, quote: string) => `${key}${sep}${quote}[redacted]${quote}`,
  ],
]

export function redactSecrets(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text
  let out = stripControlChars(text)
  for (const [pattern, replacement] of SIMPLE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement as any)
  }
  return out
}


function cleanInline(text: string): string {
  return stripControlChars(text).replace(/\s+/g, " ").trim()
}

export function safeSlice(text: string, max: number): string {
  let end = Math.max(0, Math.min(text.length, max))
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return text.slice(0, end)
}

function clip(text: string, max: number): string {
  const value = text.trim()
  if (value.length <= max) return value
  return `${safeSlice(value, Math.max(0, max - 1)).trimEnd()}…`
}

/** Collapse whitespace and clip without copying an unbounded model output for a short log row. */
function cleanClip(text: string, max: number): string {
  const bounded = boundForRedaction(text, 8000)
  return clip(cleanInline(bounded), max)
}

function stripDirectory(value: string, directory?: string): string {
  if (!directory) return value
  const root = directory.replace(/[\\/]+$/, "")
  if (!root) return value
  if (value === root) return "."
  if (value.startsWith(`${root}/`) || value.startsWith(`${root}\\`)) return value.slice(root.length + 1)
  return value
}

function stringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

/** Human-readable target of a read-only reviewer tool call (`read · src/app.ts`, `grep · TODO`). */
export function summarizeToolInput(toolName: string, input: unknown, directory?: string): string {
  let raw = input
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return ""
    try {
      raw = JSON.parse(trimmed)
    } catch {
      // Streaming tool arguments are partial JSON; show nothing rather than a broken fragment.
      if (/^(\{|\[)/.test(trimmed)) return ""
      return clip(cleanInline(redactSecrets(boundForRedaction(trimmed, MAX_REDACT_SCAN))), 90)
    }
  }
  if (!raw || typeof raw !== "object") return ""
  const obj = raw as Record<string, unknown>
  const name = toolName.toLowerCase()
  let value = ""
  if (name === "grep" || name === "search" || name === "websearch") {
    const pattern = stringField(obj, ["pattern", "query", "q"])
    const where = stripDirectory(stringField(obj, ["path", "filePath", "include"]), directory)
    value = pattern ? (where ? `${pattern} — ${where}` : pattern) : where
  } else if (name === "glob" || name === "find") {
    const pattern = stringField(obj, ["pattern", "glob"])
    const where = stripDirectory(stringField(obj, ["path"]), directory)
    value = pattern ? (where ? `${pattern} — ${where}` : pattern) : where
  } else if (name === "read" || name === "list" || name === "ls") {
    value = stripDirectory(stringField(obj, ["filePath", "file_path", "path", "file"]), directory)
  } else if (name === "webfetch" || name === "fetch") {
    value = stringField(obj, ["url", "uri"])
  } else if (name === "bash" || name === "shell" || name === "exec") {
    value = stringField(obj, ["command"])
  } else {
    value = stripDirectory(
      stringField(obj, [
        "filePath",
        "file_path",
        "path",
        "pattern",
        "query",
        "url",
        "command",
        "description",
        "name",
        "id",
        "prompt",
      ]),
      directory,
    )
  }
  if (!value && Array.isArray(obj.paths)) {
    let first = ""
    let count = 0
    for (const p of obj.paths) {
      if (typeof p !== "string" || !/\S/.test(p)) continue
      count += 1
      if (!first) first = stripDirectory(p, directory)
    }
    if (count > 0) value = count > 1 ? `${first} +${count - 1}` : first
  }
  if (!value) {
    // Allowlist safe metadata keys only: never emit arbitrary values (e.g. { password: ... }) from unknown tools.
    value = stripDirectory(
      stringField(obj, [
        "target",
        "filename",
        "fileName",
        "dir",
        "directory",
        "cwd",
        "symbol",
        "message",
        "text",
        "code",
        "content",
        "selector",
        "language",
        "lang",
      ]),
      directory,
    )
  }
  if (!value) return ""
  // Bound before redaction (avoids quadratic regex work on huge model-supplied strings),
  // then redact before clipping so a credential at the clip boundary is not cut into a fragment.
  const bounded = boundForRedaction(value, MAX_REDACT_SCAN)
  return clip(cleanInline(redactSecrets(bounded)), 90)
}

const TOOL_VERB: Record<string, string> = {
  read: "Reading",
  list: "Listing",
  ls: "Listing",
  glob: "Finding files",
  find: "Finding files",
  grep: "Searching",
  search: "Searching",
  websearch: "Searching the web",
  webfetch: "Fetching",
  fetch: "Fetching",
  bash: "Running",
  shell: "Running",
  exec: "Running",
  todowrite: "Updating todos",
  task: "Delegating",
}

function cleanToolName(toolName: string): string {
  const bounded = typeof toolName === "string" ? safeSlice(toolName, 200) : ""
  return safeSlice(cleanInline(bounded), 80) || "tool"
}

function toolActivityText(toolName: string, input: unknown, directory?: string): string {
  const name = cleanToolName(toolName)
  const verb = TOOL_VERB[name.toLowerCase()] ?? `Using ${name}`
  const target = summarizeToolInput(name, input, directory)
  const text = target ? `${verb} ${target}` : `${verb}…`
  return cleanClip(redactSecrets(text), MAX_LOG_TEXT)
}

function toolLogText(toolName: string, input: unknown, directory?: string): string {
  const name = cleanToolName(toolName)
  const target = summarizeToolInput(name, input, directory)
  const safeName = redactSecrets(name)
  return target ? `${safeName} · ${target}` : safeName
}

function errorMessage(error: unknown): string {
  let raw = "Tool failed"
  if (typeof error === "string" && error.trim()) raw = error
  else if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message
    const type = (error as Record<string, unknown>).type
    if (typeof message === "string" && message.trim()) raw = message
    else if (typeof type === "string" && type.trim()) raw = type
  }
  return boundForRedaction(raw, MAX_REDACT_SCAN)
}

function relativeTime(time: unknown, startedAt?: number): number | undefined {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return undefined
  if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) return undefined
  return Math.max(0, Math.round(time - startedAt))
}

function activityForLastAssistant(lastAssistant: any, hasUser: boolean, directory?: string): string {
  if (!lastAssistant) return hasUser ? "Waiting for model…" : "Starting session…"
  const content: any[] = Array.isArray(lastAssistant.content) ? lastAssistant.content : []
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i]
    if (part?.type === "tool" && (part.state?.status === "streaming" || part.state?.status === "running")) {
      return toolActivityText(String(part.name ?? "tool"), part.state?.input, directory)
    }
  }
  const lastPart = content[content.length - 1]
  const completed = typeof lastAssistant.time?.completed === "number" && lastAssistant.time.completed > 0
  if (!completed) {
    if (lastPart?.type === "reasoning") return "Thinking…"
    if (lastPart?.type === "text") return "Writing response…"
    return "Working…"
  }
  if (lastAssistant.finish === "stop") return "Finalizing…"
  return "Thinking…"
}



const MAX_TEXT_SCAN = MAX_REPORT_CHARS + 2000

/** Bound untrusted text before redaction; drop a partial token cut at the scan boundary. */
export function boundForRedaction(text: string, max: number): string {
  if (text.length <= max) return text
  const sliced = safeSlice(text, max)
  const trimmed = sliced.replace(/[A-Za-z0-9_+/=-]{6,}$/, "")
  return trimmed || sliced
}

/**
 * Build a reviewer's tokens, final report, activity and activity log from session
 * context messages (`ctx.session.context`). Pure: safe to call while the session is
 * live and on the final message snapshot before the session is removed.
 *
 * Work stays bounded: raw text is clipped before regex redaction, and the log is
 * collected from the newest parts backwards so old history is never redacted only
 * to be evicted by the 80-entry cap.
 */
export function buildReviewerSnapshot(messages: unknown, opts: SnapshotOptions = {}): ReviewerSnapshot {
  const list = Array.isArray(messages) ? messages : []
  let tokens = emptyTokens()
  let cost = 0
  let steps = 0
  let hasUser = false
  let lastAssistant: any = null
  let lastTextAssistant: any = null

  // Pass 1 (cheap): tokens, steps, and which assistant message carries the final report.
  for (const rawMessage of list) {
    if (!rawMessage || typeof rawMessage !== "object") continue
    const message = rawMessage as any
    if (message.type === "user") {
      hasUser = true
      continue
    }
    if (message.type !== "assistant") continue
    lastAssistant = message
    steps += 1
    const usage = tokensFromUsage(message.tokens)
    if (usage) tokens = addTokens(tokens, usage)
    if (typeof message.cost === "number" && Number.isFinite(message.cost) && message.cost > 0) {
      cost += message.cost
    }
    const content: any[] = Array.isArray(message.content) ? message.content : []
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string" && /\S/.test(part.text)) {
        lastTextAssistant = message
        break
      }
    }
  }

  let report = ""
  if (lastTextAssistant) {
    const rawParts: string[] = []
    for (const part of Array.isArray(lastTextAssistant.content) ? lastTextAssistant.content : []) {
      if (part?.type === "text" && typeof part.text === "string" && /\S/.test(part.text)) {
        let text = part.text
        if (text.length > MAX_TEXT_SCAN) text = boundForRedaction(text, MAX_TEXT_SCAN)
        rawParts.push(text)
      }
    }
    let rawReport = rawParts.join("\n\n")
    // Bound the raw report, redact the full kept text before slicing to the display cap.
    if (rawReport.length > MAX_REPORT_CHARS + 2000) rawReport = boundForRedaction(rawReport, MAX_REPORT_CHARS + 2000)
    report = redactSecrets(rawReport)
    if (report.length > MAX_REPORT_CHARS) {
      const suffix = "\n… (truncated)"
      report = `${safeSlice(report, Math.max(0, MAX_REPORT_CHARS - suffix.length)).trimEnd()}${suffix}`
    }
  }

  // Pass 2: collect the newest MAX_LOG_ENTRIES log entries from the tail backwards.
  const log: ReviewerLogEntry[] = []
  outer: for (let mi = list.length - 1; mi >= 0; mi--) {
    const rawMessage = list[mi]
    if (!rawMessage || typeof rawMessage !== "object") continue
    const message = rawMessage as any
    if (message.type !== "assistant") continue
    const content: any[] = Array.isArray(message.content) ? message.content : []
    const messageAt = relativeTime(message.time?.created, opts.startedAt)
    for (let pi = content.length - 1; pi >= 0; pi--) {
      const part = content[pi]
      if (!part || typeof part !== "object") continue
      let entry: ReviewerLogEntry | null = null
      if (part.type === "reasoning") {
        if (typeof part.text === "string" && /\S/.test(part.text)) {
          const bounded = boundForRedaction(part.text, MAX_REDACT_SCAN)
          entry = {
            at: relativeTime(part.time?.created ?? message.time?.created, opts.startedAt),
            kind: "reasoning",
            text: cleanClip(redactSecrets(bounded), MAX_REASONING_TEXT),
          }
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && /\S/.test(part.text)) {
          // Only the first ~500 visible chars of a log row matter; bound the redaction scan.
          const bounded = boundForRedaction(part.text, MAX_REDACT_SCAN)
          entry = {
            at: messageAt,
            kind: "text",
            text: cleanClip(redactSecrets(bounded), MAX_LOG_TEXT),
          }
        }
      } else if (part.type === "tool") {
        const name = typeof part.name === "string" && part.name ? part.name : "tool"
        const state = part.state && typeof part.state === "object" ? part.state : {}
        const status =
          state.status === "streaming" || state.status === "running"
            ? "running"
            : state.status === "error"
              ? "error"
              : "completed"
        // toolLogText already redacts the name and target once; only the error text needs redaction.
        const baseText = toolLogText(name, state.input, opts.directory)
        const text =
          status === "error" && state.error
            ? cleanClip(`${baseText} — ${cleanClip(redactSecrets(errorMessage(state.error)), MAX_REASONING_TEXT)}`, MAX_LOG_TEXT)
            : cleanClip(baseText, MAX_LOG_TEXT)
        entry = {
          at: relativeTime(part.time?.created ?? message.time?.created, opts.startedAt),
          kind: "tool",
          text,
          state: status,
        }
      }
      if (entry) {
        log.push(entry)
        if (log.length >= MAX_LOG_ENTRIES) break outer
      }
    }
  }
  log.reverse()
  // The prompt is the oldest entry: it only fits when fewer than MAX_LOG_ENTRIES newer entries exist.
  if (hasUser && log.length < MAX_LOG_ENTRIES) {
    const user = list.find((message: any) => message && typeof message === "object" && message.type === "user") as any
    const text =
      typeof user?.text === "string"
        ? user.text
        : Array.isArray(user?.content)
          ? user.content
              .filter((part: any) => part?.type === "text" && typeof part.text === "string")
              .map((part: any) => part.text)
              .join("")
          : ""
    log.unshift({
      at: relativeTime(user?.time?.created, opts.startedAt),
      kind: "prompt",
      text: `Review prompt sent (${formatCount(text.length)} chars)`,
    })
  }

  const activity = opts.working ? activityForLastAssistant(lastAssistant, hasUser, opts.directory) : ""
  return { tokens, cost, steps, report, activity, log }
}
