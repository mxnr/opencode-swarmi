import type { Plugin } from "@opencode/plugin"
import { loadConfig, type ModelRef, type SwarmiConfig } from "./config.ts"
import {
  REVIEWERS,
  REVIEWER_BY_ID,
  buildReviewerPrompt,
  normalizeReviewerId,
  parseVerdict,
  type ReviewerDef,
} from "./reviewers.ts"
import { STATE_KEY, type AgentState, type RunMode, type RunState } from "./state.ts"

/**
 * Permissions applied to every reviewer session. Rules are appended after the
 * built-in agent policy; the last matching rule wins. Reviewers stay read-only
 * and may only introspect git history.
 */
export const REVIEWER_PERMISSIONS = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  ...["status", "diff", "show", "log", "rev-parse", "ls-files", "branch", "merge-base", "blame"].map((cmd) => ({
    action: "shell",
    resource: `git ${cmd} *`,
    effect: "allow",
  })),
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
] as const

export interface ReviewRequest {
  mode: RunMode
  only?: string[]
  sessionID?: string
  focus?: string
  /** Repository directory the reviewers should inspect. Defaults to the parent session's location, then the plugin location. */
  directory?: string
}

export interface ReviewOutcome {
  state: RunState
  summary: string
}

type ReviewerOutcome = {
  status: "approve" | "block" | "error"
  text: string
  ms: number
  error?: string
}

const MAX_REPORT_CHARS = 6000

function lastAssistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any
    if (!message || message.type !== "assistant") continue
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text as string)
      .join("")
    if (text.trim()) return text
  }
  return ""
}

function clip(text: string, max = MAX_REPORT_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… (truncated)`
}

function newRunId(): string {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function recount(state: RunState): void {
  state.approve = state.agents.filter((a) => a.status === "approve").length
  state.block = state.agents.filter((a) => a.status === "block").length
  state.missing = state.agents.filter((a) => a.status === "error").length
}

export class SwarmiEngine {
  private state: RunState | null = null
  private running: Promise<ReviewOutcome> | null = null
  private readonly listeners: Array<(state: RunState) => void> = []

  constructor(private readonly ctx: Plugin.Context) {}

  async init(): Promise<void> {
    try {
      const saved = await this.ctx.storage.get(STATE_KEY)
      if (saved && typeof saved === "object") this.state = saved as unknown as RunState
    } catch {
      // A missing or unreadable stored run is not an error.
    }
  }

  getState(): RunState | null {
    return this.state
  }

  onChange(listener: (state: RunState) => void): void {
    this.listeners.push(listener)
  }

  private async publish(): Promise<void> {
    if (!this.state) return
    try {
      await this.ctx.storage.set(STATE_KEY, JSON.parse(JSON.stringify(this.state)))
    } catch {
      // Persistence is best effort; the in-memory state still drives the UI.
    }
    for (const listener of this.listeners) {
      try {
        listener(this.state)
      } catch {
        // A broken UI listener must never break a review.
      }
    }
  }

  async review(request: ReviewRequest): Promise<ReviewOutcome> {
    if (this.running) throw new Error("swarmi: a review is already running")
    const task = this.runReview(request).finally(() => {
      this.running = null
    })
    this.running = task
    return task
  }

  private async parentInfo(sessionID?: string): Promise<{ model: ModelRef | null; directory: string | null }> {
    if (!sessionID) return { model: null, directory: null }
    try {
      const info: any = await this.ctx.session.get({ sessionID })
      const model = info?.model
      const resolved: ModelRef | null =
        model && typeof model.providerID === "string" && typeof model.id === "string"
          ? { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) }
          : null
      const directory = typeof info?.location?.directory === "string" ? info.location.directory : null
      return { model: resolved, directory }
    } catch {
      return { model: null, directory: null }
    }
  }

  private targetDirectory(request: ReviewRequest, parentDirectory: string | null): string | undefined {
    if (typeof request.directory === "string" && request.directory.trim()) return request.directory.trim()
    if (parentDirectory) return parentDirectory
    const location: any = this.ctx.location
    return typeof location?.directory === "string" ? location.directory : undefined
  }

  private modelFor(cfg: SwarmiConfig, reviewerID: string, parentModel: ModelRef | null): ModelRef | null {
    const configured = cfg.reviewers[reviewerID]?.model ?? null
    if (configured) return configured
    if (cfg.defaultModel) return cfg.defaultModel
    return parentModel
  }

  private selectReviewers(cfg: SwarmiConfig, mode: RunMode, only?: string[]): string[] {
    const enabled = (id: string) => cfg.reviewers[id]?.enabled !== false
    if (mode === "core") return cfg.core.filter(enabled)
    if (mode === "full") return REVIEWERS.filter((r) => enabled(r.id)).map((r) => r.id)
    const selected: string[] = []
    const raw = Array.isArray(only) ? only : []
    if (raw.length === 0) throw new Error('mode "only" needs only: [reviewer ids]')
    for (const name of raw) {
      const id = normalizeReviewerId(String(name))
      if (!id) throw new Error(`unknown reviewer: ${String(name)}`)
      if (!selected.includes(id)) selected.push(id)
    }
    return selected
  }

  private async runReview(request: ReviewRequest): Promise<ReviewOutcome> {
    const cfg = await loadConfig(this.ctx)
    const mode = request.mode
    if (mode !== "core" && mode !== "full" && mode !== "only") throw new Error(`unknown review mode: ${String(mode)}`)
    const selectedIDs = this.selectReviewers(cfg, mode, request.only)
    if (selectedIDs.length === 0) throw new Error("no reviewers selected (check enabled flags and core config)")

    const parent = await this.parentInfo(request.sessionID)
    const directory = this.targetDirectory(request, parent.directory)
    const fallback = parent.model
    const models = new Map<string, ModelRef>()
    const missingModels: string[] = []
    for (const id of selectedIDs) {
      const model = this.modelFor(cfg, id, fallback)
      if (model) models.set(id, model)
      else missingModels.push(id)
    }
    if (missingModels.length > 0) {
      throw new Error(
        `no model configured for: ${missingModels.join(", ")}. Set reviewers.<id>.model or defaultModel (GUI Settings → Swarmi, or the swarmi-config command).`,
      )
    }

    const agents: AgentState[] = selectedIDs.map((id) => ({
      id,
      name: REVIEWER_BY_ID[id]?.name ?? id,
      status: "queued",
    }))
    const state: RunState = {
      runId: newRunId(),
      mode,
      ...(request.sessionID ? { sessionID: request.sessionID } : {}),
      status: "running",
      startedAt: Date.now(),
      total: agents.length,
      approve: 0,
      block: 0,
      missing: 0,
      failed: [],
      agents,
    }
    this.state = state
    await this.publish()

    const agentByID = new Map(agents.map((a) => [a.id, a]))
    const reports: Array<{ id: string; status: string; text: string; ms?: number; error?: string }> = []

    try {
      for (let index = 0; index < selectedIDs.length; index += cfg.parallel) {
        const wave = selectedIDs.slice(index, index + cfg.parallel)
        for (const id of wave) {
          const agent = agentByID.get(id)
          if (agent) agent.status = "working"
        }
        await this.publish()
        const waveResults = await Promise.all(
          wave.map(async (id) => {
            const agent = agentByID.get(id)!
            const reviewer = REVIEWER_BY_ID[id]!
            const outcome = await this.runReviewer(cfg, reviewer, agent, models.get(id)!, {
              sessionID: request.sessionID,
              runId: state.runId,
              focus: request.focus,
              directory,
            })
            return { id, outcome }
          }),
        )
        for (const { id, outcome } of waveResults) {
          const agent = agentByID.get(id)!
          agent.ms = outcome.ms
          if (outcome.status === "approve") agent.status = "approve"
          else if (outcome.status === "block") agent.status = "block"
          else {
            agent.status = "error"
            if (outcome.error) agent.error = outcome.error
          }
          if (outcome.status !== "approve") {
            reports.push({ id, status: outcome.status, text: outcome.text, ms: outcome.ms, error: outcome.error })
          }
        }
        recount(state)
        await this.publish()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      for (const agent of state.agents) {
        if (agent.status === "queued" || agent.status === "working") {
          agent.status = "error"
          agent.error = message
        }
      }
    }

    recount(state)
    const threshold = Math.max(1, Math.floor(state.total * cfg.minApproveRatio))
    state.finishedAt = Date.now()
    state.passed = state.block === 0 && state.approve >= threshold
    state.status = state.passed ? "passed" : "failed"
    state.failed = [
      ...state.agents.filter((a) => a.status === "block").map((a) => `${a.id}(BLOCK)`),
      ...state.agents.filter((a) => a.status === "error").map((a) => `${a.id}(MISSING)`),
    ]
    await this.publish()

    return {
      state: JSON.parse(JSON.stringify(state)) as RunState,
      summary: this.buildSummary(state, reports, cfg),
    }
  }

  private async runReviewer(
    cfg: SwarmiConfig,
    reviewer: ReviewerDef,
    agent: AgentState,
    model: ModelRef,
    options: { sessionID?: string; runId: string; focus?: string; directory?: string },
  ): Promise<ReviewerOutcome> {
    const started = Date.now()
    let sessionID: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const session: any = await this.ctx.session.create({
        title: `swarmi · ${reviewer.name}`,
        ...(options.sessionID ? { parentID: options.sessionID } : {}),
        ...(options.directory ? { location: { directory: options.directory } } : {}),
        agent: cfg.agent || "explore",
        model: { id: model.id, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) },
        metadata: { swarmi: { reviewer: reviewer.id, runId: options.runId } },
        permissions: REVIEWER_PERMISSIONS as any,
      })
      sessionID = session?.id
      if (!sessionID) throw new Error("session.create returned no id")
      agent.sessionID = sessionID

      await this.ctx.session.prompt({
        sessionID,
        text: buildReviewerPrompt(reviewer, options.focus),
      })

      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${Math.round(cfg.timeoutMs / 1000)}s`)),
          cfg.timeoutMs,
        )
      })
      await Promise.race([this.ctx.session.wait({ sessionID }), timeout])

      const messages: any = await this.ctx.session.context({ sessionID })
      const text = lastAssistantText(messages)
      const verdict = parseVerdict(text)
      const ms = Date.now() - started
      if (verdict === "APPROVE") return { status: "approve", text, ms }
      if (verdict === "BLOCK") return { status: "block", text, ms }
      return { status: "error", text, ms, error: "reviewer returned no VERDICT" }
    } catch (error) {
      const ms = Date.now() - started
      if (sessionID) {
        try {
          await this.ctx.session.interrupt({ sessionID })
        } catch {
          // Already idle or gone.
        }
      }
      return {
        status: "error",
        text: "",
        ms,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (sessionID) {
        try {
          await this.ctx.session.remove({ sessionID })
        } catch {
          // Cleanup is best effort.
        }
      }
    }
  }

  private buildSummary(
    state: RunState,
    reports: Array<{ id: string; status: string; text: string; ms?: number; error?: string }>,
    _cfg: SwarmiConfig,
  ): string {
    const seconds = ((state.finishedAt ?? Date.now()) - state.startedAt) / 1000
    const lines: string[] = []
    lines.push(`SWARMI REVIEW · mode=${state.mode} · ${state.passed ? "PASS" : "FAIL"}`)
    lines.push(
      `approve=${state.approve}/${state.total} block=${state.block} missing=${state.missing} · run=${state.runId} · ${seconds.toFixed(1)}s`,
    )
    if (state.failed.length > 0) lines.push(`FAILED: ${state.failed.join(" ")}`)
    else lines.push("All reviewers approved.")
    for (const report of reports) {
      lines.push("")
      const name = REVIEWER_BY_ID[report.id]?.name ?? report.id
      const took = report.ms !== undefined ? ` (${(report.ms / 1000).toFixed(1)}s)` : ""
      if (report.status === "block" && report.text.trim()) {
        lines.push(`## ${name} — BLOCK${took}`)
        lines.push(clip(report.text.trim()))
      } else if (report.status === "error") {
        lines.push(`## ${name} — MISSING${took}`)
        lines.push(report.error ? `Error: ${report.error}` : "No verdict returned.")
        if (report.text.trim()) lines.push(clip(report.text.trim(), 1500))
      }
    }
    return lines.join("\n")
  }
}
