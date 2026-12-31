import { realpathSync } from "node:fs"
import type { Plugin } from "@opencode/plugin"
import { CREDENTIAL_READ_PATTERNS, collectChangeSet, formatChangeSet } from "./changes.ts"
import { loadConfig, resolveReviewerKey, type ModelRef, type ReviewerConfig, type SwarmiConfig } from "./config.ts"
import { buildReviewerPrompt, parseVerdict } from "./reviewers.ts"
import {
  MAX_LOG_ENTRIES,
  boundForRedaction,
  buildReviewerSnapshot,
  emptyTokens,
  formatModel,
  redactSecrets,
  type ReviewerDetail,
} from "./detail.ts"
import { STATE_KEY, type AgentState, type RunMode, type RunState } from "./state.ts"

/**
 * Permissions applied to every reviewer session. Rules are appended after the
 * built-in agent policy; the last matching rule wins. Reviewers are read-only:
 * no shell (the engine collects the git change set itself), no edits or
 * execution, and no reading of env or credential material. These are
 * defense-in-depth rules; the change set itself is filtered before it reaches
 * a reviewer, and reviewers never get shell access to read files another way.
 */
/** Credential read-deny globs, with both bare and recursive (globstar-prefixed) forms for basename patterns. */
const CREDENTIAL_PERMISSION_PATTERNS: string[] = [
  ...new Set(
    CREDENTIAL_READ_PATTERNS.flatMap((pattern) =>
      pattern.includes("/") ? [pattern] : [pattern, `**/${pattern}`],
    ),
  ),
]

export function reviewerPermissions(
  directory: string,
  symlinks: string[] = [],
): Array<{ action: string; resource: string; effect: "allow" | "deny" }> {
  const roots = new Set<string>()
  if (directory) {
    roots.add(directory.replace(/\/+$/, "") || "/")
    try {
      roots.add(realpathSync(directory).replace(/\/+$/, "") || "/")
    } catch {
      // Directory may not exist yet; the raw path is still added.
    }
  }
  return [
    { action: "edit", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "deny" },
    { action: "webfetch", resource: "*", effect: "deny" },
    { action: "websearch", resource: "*", effect: "deny" },
    { action: "shell", resource: "*", effect: "deny" },
    // Reads are confined to the repository under review: deny everything, then
    // allow its files, then deny symlinks and credential-like files again (last rule wins).
    { action: "read", resource: "*", effect: "deny" },
    ...[...roots].flatMap((root) => [
      { action: "read", resource: `${root}/**`, effect: "allow" as const },
      { action: "read", resource: `${root}/*`, effect: "allow" as const },
    ]),
    ...CREDENTIAL_PERMISSION_PATTERNS.map((resource) => ({ action: "read", resource, effect: "deny" as const })),
    // .env.example is documentation; the allow rules are root-scoped and sit before the symlink denies
    // so a symlink with that name (or a file outside the repo) stays blocked.
    ...[...roots].flatMap((root) => [
      { action: "read", resource: `${root}/*.env.example`, effect: "allow" as const },
      { action: "read", resource: `${root}/**/*.env.example`, effect: "allow" as const },
    ]),
    // Symlinks can point at files outside the repo or at credential files; deny every one by path
    // (and anything beneath it). These rules come last so nothing re-allows them. Both the literal
    // path and a glob-escaped form are emitted in case the host matcher treats metacharacters specially.
    ...[...roots].flatMap((root) =>
      symlinks.flatMap((link) => {
        const clean = link.replace(/^\.\//, "").replace(/\/+$/, "")
        const escaped = escapeGlob(clean)
        const forms = new Set([clean, escaped])
        return [...forms].flatMap((form) => [
          { action: "read", resource: `${root}/${form}`, effect: "deny" as const },
          { action: "read", resource: `${root}/${form}/**`, effect: "deny" as const },
        ])
      }),
    ),
  ]
}

/** Escape glob metacharacters for hosts that support character-class escaping. */
function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}()!]/g, (ch) => `[${ch}]`)
}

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

function sessionStateKey(sessionID?: string): string {
  return typeof sessionID === "string" ? sessionID : ""
}

function cleanErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSecrets(boundForRedaction(raw, 2000))
}

function newRunId(): string {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** Await a cleanup call, but never let a hung host call block the review forever. */
async function settleWithin(run: () => Promise<unknown>, ms = 3000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(run).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        ;(timer as any)?.unref?.()
      }),
    ])
  } catch {
    // Cleanup is best effort.
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function recount(state: RunState): void {
  state.approve = state.agents.filter((a) => a.status === "approve").length
  state.block = state.agents.filter((a) => a.status === "block").length
  state.missing = state.agents.filter((a) => a.status === "error").length
}

export class SwarmiEngine {
  private state: RunState | null = null
  private readonly states = new Map<string, RunState>()
  private readonly statesEpoch = Math.random().toString(36).slice(2, 10)
  private statesVersion = 0
  private running: Promise<ReviewOutcome> | null = null
  private disposed = false
  private readonly activeSessions = new Set<string>()
  private readonly listeners: Array<(state: RunState) => void> = []
  /** In-memory reviewer details for the most recent runs (bounded; never persisted). */
  private readonly details = new Map<string, Map<string, ReviewerDetail>>()
  private readonly detailDirectories = new Map<string, string>()

  constructor(private readonly ctx: Plugin.Context) {}

  async init(): Promise<void> {
    try {
      const saved = await this.ctx.storage.get(STATE_KEY)
      if (!saved || typeof saved !== "object") return
      const state = saved as unknown as RunState
      if (!Array.isArray(state.agents)) return
      if (state.status === "running") {
        // A run left "running" in storage can never finish (the process that
        // owned it is gone). Reconcile it so UIs do not spin forever.
        for (const agent of state.agents) {
          if (agent.sessionID) {
            // Best-effort cleanup of reviewer sessions orphaned by the crash/reload.
            const staleSession = agent.sessionID
            await settleWithin(() => this.ctx.session.remove({ sessionID: staleSession }))
          }
          if (agent.status === "queued" || agent.status === "working") {
            agent.status = "error"
            agent.error = "interrupted by restart"
          }
        }
        recount(state)
        state.finishedAt = Date.now()
        state.passed = false
        state.status = "failed"
        state.failed = [
          ...state.agents.filter((a) => a.status === "block").map((a) => `${a.id}(BLOCK)`),
          ...state.agents.filter((a) => a.status === "error").map((a) => `${a.id}(MISSING)`),
        ]
        this.state = state
        this.rememberState(sessionStateKey(state.sessionID), state)
        try {
          await this.ctx.storage.set(STATE_KEY, JSON.parse(JSON.stringify(state)))
        } catch {
          // Best effort; the in-memory state is still reconciled.
        }
        return
      }
      this.state = state
      this.rememberState(sessionStateKey(state.sessionID), state)
    } catch {
      // A missing or unreadable stored run is not an error.
    }
  }

  /** Stop the engine during plugin reload/disable: interrupt live reviewers, stop launching new waves and wait briefly for the run to settle. */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessions = [...this.activeSessions]
    await Promise.all(
      sessions.map((sessionID) =>
        settleWithin(() => this.ctx.session.interrupt({ sessionID }), 1500),
      ),
    )
    if (this.running) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.running.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3000)
            ;(timer as any)?.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  /** Latest run state, or the state for one parent session when `sessionID` is given. */
  getState(sessionID?: string): RunState | null {
    if (sessionID === undefined) return this.state
    return this.states.get(sessionID) ?? null
  }

  /** All remembered session states (keyed by parent session id; "" for sessionless runs). */
  getStates(): Record<string, RunState> {
    return Object.fromEntries(this.states)
  }

  getStatesVersion(): string {
    return `${this.statesEpoch}:${this.statesVersion}`
  }

  private rememberState(key: string, state: RunState): void {
    if (this.states.has(key)) this.states.delete(key)
    this.states.set(key, state)
    this.statesVersion += 1
    while (this.states.size > 50) {
      let oldest: string | undefined
      for (const candidate of this.states.keys()) {
        if (candidate === key) continue
        oldest = candidate
        break
      }
      if (oldest === undefined) break
      this.states.delete(oldest)
    }
  }

  private updateDetail(runId: string, reviewerId: string, patch: Partial<ReviewerDetail>): void {
    const detail = this.details.get(runId)?.get(reviewerId)
    if (detail) Object.assign(detail, patch)
  }

  /**
   * Detail snapshot for one reviewer: the stored terminal snapshot, or a live rebuild from
   * the running reviewer session while it is still working. Details live only in memory for
   * the latest few runs; unknown runs return null.
   */
  async getReviewer(runId?: string, reviewerId?: string): Promise<ReviewerDetail | null> {
    const query = typeof reviewerId === "string" ? reviewerId.trim().toLowerCase() : ""
    if (!query) return null
    const targetRun = typeof runId === "string" && runId ? runId : this.state?.runId
    if (!targetRun) return null
    const map = this.details.get(targetRun)
    if (!map) return null
    let detail: ReviewerDetail | undefined
    for (const [id, candidate] of map) {
      if (id.toLowerCase() === query || id.toLowerCase() === `rv-${query}`) {
        detail = candidate
        break
      }
    }
    if (!detail) {
      for (const candidate of map.values()) {
        if (candidate.name.toLowerCase() === query) {
          detail = candidate
          break
        }
      }
    }
    if (!detail) return null
    let runState: RunState | null = null
    for (const candidate of this.states.values()) {
      if (candidate.runId === targetRun) {
        runState = candidate
        break
      }
    }
    const current = runState?.agents.find((a) => a.id === detail!.id)
    if (!this.disposed && current?.sessionID && detail.status === "working") {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined
        const messages: any = await Promise.race([
          Promise.resolve().then(() => this.ctx.session.context({ sessionID: current.sessionID! })).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 1500)
            ;(timer as any)?.unref?.()
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (messages && detail.status === "working") {
          const snap = buildReviewerSnapshot(messages, {
            startedAt: detail.startedAt,
            directory: this.detailDirectories.get(targetRun),
            working: true,
          })
          if (snap.tokens.total >= detail.tokens.total) detail.tokens = snap.tokens
          if (snap.cost >= detail.cost) detail.cost = snap.cost
          if (snap.steps >= detail.steps) detail.steps = snap.steps
          if (snap.log.length > 0) detail.log = snap.log
          detail.activity = snap.activity || detail.activity
        }
      } catch {
        // Live read is best-effort; keep the last known snapshot.
      }
    }
    return JSON.parse(JSON.stringify(detail)) as ReviewerDetail
  }

  onChange(listener: (state: RunState) => void): void {
    this.listeners.push(listener)
  }

  private async publish(): Promise<void> {
    if (!this.state || this.disposed) return
    this.rememberState(sessionStateKey(this.state.sessionID), this.state)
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
    if (this.disposed) throw new Error("swarmi: plugin is shutting down")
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
      // Bound the lookup: a hung session.get must not keep the engine locked in "running".
      let timer: ReturnType<typeof setTimeout> | undefined
      const lookup = Promise.resolve()
        .then(() => this.ctx.session.get({ sessionID }))
        .catch(() => null)
      const info: any = await Promise.race([
        lookup,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 5000)
          ;(timer as any)?.unref?.()
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer)
      })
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
    if (mode === "full") return Object.keys(cfg.reviewers).filter(enabled)
    const selected: string[] = []
    const raw = Array.isArray(only) ? only : []
    if (raw.length === 0) throw new Error('mode "only" needs only: [reviewer ids]')
    for (const name of raw) {
      const id = resolveReviewerKey(cfg, String(name))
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
        `no model configured for: ${missingModels.join(", ")}. Set reviewers.<id>.model or defaultModel (GUI Settings → Swarmi, or the /swarmi-config command).`,
      )
    }
    if (!directory) throw new Error("cannot determine the repository directory to review")
    // Collect the diff once in the engine so reviewer sessions need no shell access.
    const changes = await collectChangeSet(directory)
    const changeSet = formatChangeSet(changes)
    // Build the reviewer permission rules once per run (symlinks can be numerous).
    const permissions = reviewerPermissions(changes.directory, changes.symlinks)

    const agents: AgentState[] = selectedIDs.map((id) => ({
      id,
      name: cfg.reviewers[id]?.name ?? id,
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
    const detailMap = new Map<string, ReviewerDetail>()
    for (const agent of agents) {
      const reviewer = cfg.reviewers[agent.id]
      detailMap.set(agent.id, {
        id: agent.id,
        runId: state.runId,
        name: agent.name,
        ...(reviewer?.title ? { title: reviewer.title } : {}),
        ...(formatModel(models.get(agent.id)) ? { model: formatModel(models.get(agent.id)) } : {}),
        status: "queued",
        activity: "Waiting for a free slot…",
        tokens: emptyTokens(),
        cost: 0,
        steps: 0,
        log: [],
      })
    }
    this.details.set(state.runId, detailMap)
    this.detailDirectories.set(state.runId, changes.directory)
    for (const oldRunId of [...this.details.keys()]) {
      if (this.details.size <= 8) break
      if (oldRunId === state.runId) continue
      this.details.delete(oldRunId)
      this.detailDirectories.delete(oldRunId)
    }
    await this.publish()

    const agentByID = new Map(agents.map((a) => [a.id, a]))
    const reports: Array<{ id: string; status: string; text: string; ms?: number; error?: string }> = []

    try {
      for (let index = 0; index < selectedIDs.length; index += cfg.parallel) {
        if (this.disposed) throw new Error("swarmi: plugin shut down during the review")
        const wave = selectedIDs.slice(index, index + cfg.parallel)
        for (const id of wave) {
          const agent = agentByID.get(id)
          if (agent) {
            agent.status = "working"
            this.updateDetail(state.runId, id, {
              status: "working",
              startedAt: Date.now(),
              activity: "Starting session…",
            })
          }
        }
        await this.publish()
        // publish() yields; re-check so a dispose during it never starts a new wave.
        if (this.disposed) throw new Error("swarmi: plugin shut down during the review")
        const waveResults = await Promise.all(
          wave.map(async (id) => {
            const agent = agentByID.get(id)!
            const reviewer = cfg.reviewers[id]!
            const outcome = await this.runReviewer(cfg, reviewer, agent, models.get(id)!, {
              sessionID: request.sessionID,
              runId: state.runId,
              focus: typeof request.focus === "string" ? request.focus.slice(0, 2000) : undefined,
              directory: changes.directory,
              permissions,
              changeSet,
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
      const message = cleanErrorMessage(error)
      for (const agent of state.agents) {
        if (agent.status === "queued" || agent.status === "working") {
          agent.status = "error"
          agent.error = message
          const existing = this.details.get(state.runId)?.get(agent.id)
          if (existing && (existing.status === "queued" || existing.status === "working")) {
            existing.status = "error"
            existing.error = message
            existing.activity = "Error"
            existing.finishedAt = Date.now()
            if (existing.startedAt) existing.ms = Math.max(0, existing.finishedAt - existing.startedAt)
            existing.log = [...(existing.log ?? []), { kind: "error", text: message }].slice(-MAX_LOG_ENTRIES)
          }
          reports.push({ id: agent.id, status: "error", text: "", error: message })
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
    reviewer: ReviewerConfig,
    agent: AgentState,
    model: ModelRef,
    options: {
      sessionID?: string
      runId: string
      focus?: string
      directory?: string
      permissions: Array<{ action: string; resource: string; effect: "allow" | "deny" }>
      changeSet?: string
    },
  ): Promise<ReviewerOutcome> {
    const started = Date.now()
    let sessionID: string | undefined
    let timedOut = false
    const timeoutMs = cfg.timeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    // Armed before session.create so a stalled create/prompt/context is bounded too.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      ;(timer as any)?.unref?.()
    })
    // The timeout promise is reused by several races; keep a late rejection from going unhandled.
    void timeout.catch(() => {})
    try {
      const creating = Promise.resolve().then(() =>
        this.ctx.session.create({
          title: `swarmi · ${reviewer.name}`,
          ...(options.sessionID ? { parentID: options.sessionID } : {}),
          ...(options.directory ? { location: { directory: options.directory } } : {}),
          agent: cfg.agent || "explore",
          model: { id: model.id, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) },
          metadata: { swarmi: { reviewer: agent.id, runId: options.runId } },
          permissions: options.permissions as any,
        }),
      )
      // If the create call resolves after we already timed out, clean the orphan up.
      void creating.then(
        (late: any) => {
          if (timedOut && late?.id) {
            void Promise.resolve(this.ctx.session.remove({ sessionID: late.id })).catch(() => {})
          }
        },
        () => {},
      )
      const session: any = await Promise.race([creating, timeout])
      sessionID = session?.id
      if (!sessionID) throw new Error("session.create returned no id")
      this.activeSessions.add(sessionID)
      agent.sessionID = sessionID
      this.updateDetail(options.runId, agent.id, { startedAt: started })
      if (this.disposed) throw new Error("swarmi: plugin shut down during the review")

      await Promise.race([
        this.ctx.session.prompt({
          sessionID,
          text: buildReviewerPrompt(reviewer, options.focus, options.changeSet),
        }),
        timeout,
      ])
      await Promise.race([this.ctx.session.wait({ sessionID }), timeout])

      const messages: any = await Promise.race([this.ctx.session.context({ sessionID }), timeout])
      const text = lastAssistantText(messages)
      const verdict = parseVerdict(text)
      const ms = Date.now() - started
      const snap = buildReviewerSnapshot(messages, {
        startedAt: started,
        directory: options.directory,
        working: false,
      })
      const error = verdict === "APPROVE" || verdict === "BLOCK" ? undefined : "reviewer returned no VERDICT"
      const status = verdict === "APPROVE" ? "approve" : verdict === "BLOCK" ? "block" : "error"
      this.updateDetail(options.runId, agent.id, {
        status,
        report: snap.report || undefined,
        tokens: snap.tokens,
        cost: snap.cost,
        steps: snap.steps,
        log: snap.log,
        finishedAt: Date.now(),
        ms,
        ...(status === "approve"
          ? { activity: "Approved" }
          : status === "block"
            ? { activity: "Blocked — findings in the report below" }
            : { activity: "Error", error }),
      })
      if (verdict === "APPROVE") return { status: "approve", text, ms }
      if (verdict === "BLOCK") return { status: "block", text, ms }
      return { status: "error", text, ms, error }
    } catch (error) {
      const ms = Date.now() - started
      const message = cleanErrorMessage(error)
      this.updateDetail(options.runId, agent.id, {
        status: "error",
        error: message,
        activity: "Error",
        finishedAt: Date.now(),
        ms,
      })
      const failedDetail = this.details.get(options.runId)?.get(agent.id)
      if (failedDetail) {
        failedDetail.log = [...(failedDetail.log ?? []), { kind: "error", text: message }].slice(-MAX_LOG_ENTRIES)
      }
      if (sessionID) {
        await settleWithin(() => this.ctx.session.interrupt({ sessionID }))
      }
      return {
        status: "error",
        text: "",
        ms,
        error: message,
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (sessionID) {
        this.activeSessions.delete(sessionID)
        await settleWithin(() => this.ctx.session.remove({ sessionID }))
      }
    }
  }

  private buildSummary(
    state: RunState,
    reports: Array<{ id: string; status: string; text: string; ms?: number; error?: string }>,
    cfg: SwarmiConfig,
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
      const name = cfg.reviewers[report.id]?.name ?? report.id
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
