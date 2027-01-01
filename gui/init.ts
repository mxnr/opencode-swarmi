// `@opencode/plugin` and `@opencode/ui` are host-provided modules from the Desktop GUI plugin contract.
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// Ambient host helpers available to window plugins (see the Desktop GUI plugin contract):
// `task` is provided by the host; `task.wait(seconds)` waits on the host frame clock.
declare const task: {
  spawn(callback: () => void | Promise<void>): { cancel(): void }
  wait(seconds?: number): Promise<number>
  readonly signal: { readonly aborted: boolean }
}

interface AgentView {
  id: string
  name: string
  status: string
  ms?: number
  error?: string
}

interface StateView {
  runId: string
  mode: string
  status: "running" | "passed" | "failed"
  total: number
  approve: number
  block: number
  missing: number
  passed?: boolean
  failed: string[]
  agents: AgentView[]
}

interface PresetView {
  id: string
  name: string
  description: string
  reviewers: string[]
  core: string[]
}

interface ReviewerTokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

interface ReviewerLogEntry {
  at?: number
  kind: string
  text: string
  state?: string
}

interface ReviewerDetail {
  id: string
  runId: string
  name: string
  title?: string
  model?: string
  status: string
  startedAt?: number
  finishedAt?: number
  ms?: number
  activity?: string
  tokens?: ReviewerTokens
  cost?: number
  steps?: number
  report?: string
  error?: string
  log?: ReviewerLogEntry[]
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

const GLYPH: Record<string, string> = {
  approve: "✔",
  block: "✖",
  error: "⚠",
  queued: "○",
  ignore: "–",
}

const COLOR: Record<string, string> = {
  approve: "status-success",
  block: "status-danger",
  error: "status-warning",
  working: "status-info",
  queued: "text-faint",
  ignore: "text-faint",
}

const BADGE: Record<string, string> = {
  passed: "success",
  failed: "danger",
  running: "accent",
}

const DETAIL_BADGE: Record<string, string> = {
  queued: "neutral",
  working: "accent",
  approve: "success",
  block: "danger",
  error: "warning",
}

function fmtCount(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

function fmtDuration(ms: number): string {
  const value = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (value < 10_000) return `${(value / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(value / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, "0")}s`
}

function fmtCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return ""
  const rounded4 = Math.round(cost * 10_000) / 10_000
  if (rounded4 === 0) return ""
  if (rounded4 < 0.01) return `$${rounded4.toFixed(4)}`
  const rounded3 = Math.round(cost * 1000) / 1000
  if (rounded3 < 1) return `$${rounded3.toFixed(3)}`
  return `$${(Math.round(cost * 100) / 100).toFixed(2)}`
}

function detailLogStyle(entry: ReviewerLogEntry): { glyph: string; color: string; textColor: string } {
  if (entry.kind === "tool") {
    if (entry.state === "error") return { glyph: "✖", color: "status-danger", textColor: "status-danger" }
    if (entry.state === "running") return { glyph: "…", color: "status-info", textColor: "text-base" }
    return { glyph: "✔", color: "status-success", textColor: "text-base" }
  }
  if (entry.kind === "reasoning") return { glyph: "✧", color: "text-faint", textColor: "text-weak" }
  if (entry.kind === "text") return { glyph: "›", color: "text-faint", textColor: "text-base" }
  if (entry.kind === "prompt") return { glyph: "▶", color: "text-faint", textColor: "text-weak" }
  if (entry.kind === "error") return { glyph: "✖", color: "status-danger", textColor: "status-danger" }
  return { glyph: "•", color: "text-faint", textColor: "text-weak" }
}

export default plugin.defineWindow((ctx: any) => {
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  let Dialog: any = null
  let dialogsReady = false
  try {
    Dialog = ctx.GetService("Dialog")
  } catch {
    Dialog = null
  }
  // `changed` drives the live panel (and its spinner animation); `configChanged`
  // drives the settings page so progress ticks do not rebuild the settings rows.
  const changed = ctx.CreateSignal()
  const configChanged = ctx.CreateSignal()
  const detailChanged = ctx.CreateSignal()

  let detail: ReviewerDetail | null = null
  let detailRaw = ""
  let detailError = ""
  let detailErrorPolls = 0
  let detailUnavailable = false
  let detailMissingPolls = 0
  let detailLoading = false
  let detailViewer: { runId: string; reviewerId: string } | null = null
  let detailSeq = 0
  let detailInFlight = false
  let lastDetailPoll = 0
  let dialogOpenedAt = 0

  let states: Record<string, StateView> = {}
  let stateRaw = ""
  let stateVersion = ""
  let config: any = null
  let configRaw = ""
  let configError = ""
  let presets: PresetView[] = []
  let presetsError = ""
  let presetError = ""
  let activePreset = ""
  let tick = 0
  let lastConfigPoll = 0

  // Reviewer editor state. Editors are host-controlled text fields created once and filled when
  // the editor opens. `editVersion` + `editError` balance re-renders between the settings page and
  // the nested editor Memo (typing only invalidates the editor Memo, not the whole fleet list).
  type ReviewerEdit = { id: string; isNew: boolean; token: number; snapshot: string } | null
  let edit: ReviewerEdit = null
  let editError = ""
  let editSeq = 0
  let editVersion = 0
  let pendingDeleteToken: number | null = null
  const editIdEditor = ctx.CreateEditor("")
  const editNameEditor = ctx.CreateEditor("")
  const editTitleEditor = ctx.CreateEditor("")
  const editLensEditor = ctx.CreateEditor("")
  const agentEditor = ctx.CreateEditor("")

  const EDITOR_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
  // Built-in reviewer aliases accepted by the server (reserved, never valid custom ids) and
  // JavaScript object keys the server refuses as custom ids.
  const RESERVED_REVIEWER_ALIASES = new Set(["test", "async", "api", "compat", "error", "correct", "performance", "simple", "integr"])
  const RESERVED_REVIEWER_KEYS = new Set([
    "constructor",
    "prototype",
    "tostring",
    "valueof",
    "hasownproperty",
    "isprototypeof",
    "propertyisenumerable",
    "tolocalestring",
  ])

  /** True when the server would resolve `id` to a built-in/existing reviewer or refuse it as reserved. */
  function reviewerIdConflict(cfg: any, id: string, displayName = ""): boolean {
    const bare = id.replace(/^rv-/, "")
    if (RESERVED_REVIEWER_ALIASES.has(id) || RESERVED_REVIEWER_ALIASES.has(bare)) return true
    if (RESERVED_REVIEWER_KEYS.has(id)) return true
    const reviewers = cfg?.reviewers ?? {}
    if (Object.hasOwn(reviewers, id)) return true
    for (const [rid, rc] of Object.entries<any>(reviewers)) {
      if (String(rc?.name ?? "").toLowerCase() === id) return true
      // Built-in ids are rv-<name>; custom ids (e.g. rv-foo renamed to "bar") do not reserve "foo".
      if (rc?.custom !== true && rid.replace(/^rv-/, "") === id) return true
    }
    // The default display name is the id without the rv- prefix; it must not collide with an
    // existing reviewer id or display name either.
    const effectiveName = (displayName || bare).toLowerCase()
    if (effectiveName && effectiveName !== id) {
      if (Object.hasOwn(reviewers, effectiveName)) return true
      for (const [, rc] of Object.entries<any>(reviewers)) {
        if (String(rc?.name ?? "").toLowerCase() === effectiveName) return true
      }
    }
    return false
  }

  /** RpcAsync returns the parsed HTTP body; server RPC responses wrap the method output in `output`. */
  function rpcOutput(res: any): any {
    if (!res || !res.ok) return null
    const json = res.json
    if (json && typeof json === "object" && "output" in json) return json.output
    return json
  }

  /** Bound every Swarmi RPC so a hung server call cannot freeze the poll loop or the config queue. */
  function rpcWithTimeout(method: string, input: unknown, ms = 15_000): Promise<any> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC ${method} timed out after ${ms}ms`)), ms)
    })
    // `Promise.resolve().then` turns a synchronous throw from RpcAsync into a rejection too.
    const call = Promise.resolve().then(() => Server.RpcAsync("swarmi", method, input))
    return Promise.race([call, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  async function refreshState(): Promise<boolean> {
    try {
      const res = await rpcWithTimeout("getStates", stateVersion ? { version: stateVersion } : {})
      const out = rpcOutput(res)
      if (!out || typeof out.states !== "string") return false
      const version = typeof out.version === "string" ? out.version : ""
      if (out.states === "") {
        if (version) stateVersion = version
        return false
      }
      if (out.states === stateRaw) {
        if (version) stateVersion = version
        return false
      }
      const parsed = JSON.parse(out.states)
      stateRaw = out.states
      if (version) stateVersion = version
      states = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, StateView>) : {}
      return true
    } catch {
      // Server plugin may be reloading.
    }
    return false
  }

  function stateFor(sessionID?: string): StateView | null {
    if (sessionID === undefined) return null
    return Object.hasOwn(states, sessionID) ? (states[sessionID] ?? null) : null
  }

  function latestState(): StateView | null {
    let latest: StateView | null = null
    let latestAt = -Infinity
    for (const candidate of Object.values(states)) {
      if (!candidate) continue
      const at = candidate.finishedAt ?? candidate.startedAt ?? 0
      if (at >= latestAt) {
        latest = candidate
        latestAt = at
      }
    }
    return latest
  }

  type ConfigPatch = Record<string, any> | ((current: any) => Record<string, any> | null)

  // Config reads and patches share one FIFO queue: a periodic refresh can never
  // land after a newer save and overwrite it, and functional patches (core
  // switches) always resolve against the latest applied config.
  let configQueue: Promise<void> = Promise.resolve()
  function enqueueConfig(work: () => Promise<void>): Promise<void> {
    const task = configQueue.then(work, work)
    configQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  function refreshConfig(): Promise<void> {
    lastConfigPoll = Date.now()
    return enqueueConfig(async () => {
      try {
        const res = await rpcWithTimeout("getConfig", {})
        const out = rpcOutput(res)
        if (out && typeof out.config === "string") {
          let changed = false
          if (out.config !== configRaw) {
            const parsed = JSON.parse(out.config)
            configRaw = out.config
            config = parsed
            syncMechanicEditor()
            syncEditWithConfig()
            changed = true
          }
          if (configError) {
            configError = ""
            changed = true
          }
          if (changed) configChanged.Fire()
        } else {
          throw new Error(res?.error || res?.json?.error?.message || res?.json?.error || `getConfig failed (${res?.status ?? "?"})`)
        }
      } catch (error: any) {
        // Keep the last good config, but surface why the page is still empty and clear stale save errors on retry.
        if (!config) {
          configError = `Could not load settings: ${error?.message ?? String(error)}`
          configChanged.Fire()
        }
      }
    })
  }

  function patchConfig(patch: ConfigPatch): Promise<void> {
    return enqueueConfig(async () => {
      const resolved = typeof patch === "function" ? patch(config) : patch
      if (!resolved) {
        configError = "Core must contain at least one reviewer"
        configChanged.Fire()
        return
      }
      try {
        const res = await rpcWithTimeout("setConfig", { config: JSON.stringify(resolved) })
        const out = rpcOutput(res)
        if (out && typeof out.config === "string") {
          const parsed = JSON.parse(out.config)
          configRaw = out.config
          config = parsed
          configError = ""
          presetError = ""
          syncMechanicEditor()
          syncEditWithConfig()
        } else {
          configError = res?.error || res?.json?.error?.message || res?.json?.error || `setConfig failed (${res?.status ?? "?"})`
        }
      } catch (error: any) {
        configError = error?.message ?? String(error)
      }
      configChanged.Fire()
    })
  }

  async function refreshPresets(): Promise<void> {
    try {
      const res = await rpcWithTimeout("listPresets", {})
      const out = rpcOutput(res)
      if (out && typeof out.presets === "string") {
        const parsed = JSON.parse(out.presets)
        if (Array.isArray(parsed)) {
          presets = parsed as PresetView[]
          presetsError = ""
          configChanged.Fire()
          return
        }
      }
      const message = res?.error || res?.json?.error?.message || res?.json?.error || `listPresets failed (${res?.status ?? "?"})`
      if (message !== presetsError) {
        presetsError = message
        configChanged.Fire()
      }
    } catch (error: any) {
      const message = error?.message ?? String(error)
      if (message !== presetsError) {
        presetsError = message
        configChanged.Fire()
      }
    }
  }

  function applyPreset(id: string): Promise<void> {
    return enqueueConfig(async () => {
      try {
        const res = await rpcWithTimeout("applyPreset", { id })
        const out = rpcOutput(res)
        if (out && typeof out.config === "string") {
          const parsed = JSON.parse(out.config)
          configRaw = out.config
          config = parsed
          configError = ""
          presetError = ""
          activePreset = id
          syncMechanicEditor()
          syncEditWithConfig()
        } else {
          presetError = res?.error || res?.json?.error?.message || res?.json?.error || `applyPreset failed (${res?.status ?? "?"})`
        }
      } catch (error: any) {
        presetError = error?.message ?? String(error)
      }
      configChanged.Fire()
    })
  }

  function fillEditor(id: string, rc: any): void {
    editIdEditor.SetText(id)
    editNameEditor.SetText(rc?.name ?? "")
    editTitleEditor.SetText(rc?.title ?? "")
    editLensEditor.SetText(rc?.lens ?? "")
  }

  /** Keep the run-mechanics agent field in sync with the effective config. */
  function syncMechanicEditor(): void {
    const next = String(config?.agent ?? "explore")
    if (agentEditor.Text() !== next) agentEditor.SetText(next)
  }

  /** Keep the open editor in sync with the effective config (external edits, preset switches, poll). */
  function syncEditWithConfig(): void {
    if (!edit) return
    if (edit.isNew) return
    const rc = config?.reviewers?.[edit.id]
    if (!rc) {
      edit = null
      editError = ""
      pendingDeleteToken = null
      editVersion += 1
      return
    }
    const snap = JSON.stringify([rc.name ?? "", rc.title ?? "", rc.lens ?? ""])
    if (snap !== edit.snapshot) {
      // The reviewer changed elsewhere (preset, TUI, another window): reload the form instead of
      // letting a later Save overwrite the newer definition with stale text.
      fillEditor(edit.id, rc)
      edit = { ...edit, snapshot: snap }
      editError = ""
      pendingDeleteToken = null
      editVersion += 1
    }
  }

  function openReviewerEditor(id: string): void {
    const rc = config?.reviewers?.[id]
    if (!rc) return
    fillEditor(id, rc)
    edit = { id, isNew: false, token: ++editSeq, snapshot: JSON.stringify([rc.name ?? "", rc.title ?? "", rc.lens ?? ""]) }
    editError = ""
    pendingDeleteToken = null
    editVersion += 1
    configChanged.Fire()
  }

  function openNewReviewerEditor(): void {
    fillEditor("", {})
    edit = { id: "", isNew: true, token: ++editSeq, snapshot: "" }
    editError = ""
    pendingDeleteToken = null
    editVersion += 1
    configChanged.Fire()
  }

  function closeReviewerEditor(): void {
    edit = null
    editError = ""
    pendingDeleteToken = null
    editVersion += 1
    configChanged.Fire()
  }

  function requestDeleteReviewer(token: number): void {
    pendingDeleteToken = token
    editVersion += 1
    configChanged.Fire()
  }

  function cancelDeleteReviewer(): void {
    pendingDeleteToken = null
    editVersion += 1
    configChanged.Fire()
  }

  /**
   * Send a captured reviewer mutation through the config queue. `target.token` identifies the
   * editor the action was built from, so a slow queue cannot make one click save another reviewer.
   */
  function mutateReviewer(
    target: { id: string; token: number },
    patch: unknown,
    closeOnSuccess: boolean,
  ): Promise<void> {
    return enqueueConfig(async () => {
      let ok = false
      try {
        const res = await rpcWithTimeout("setConfig", { config: JSON.stringify(patch) })
        const out = rpcOutput(res)
        if (out && typeof out.config === "string") {
          const parsed = JSON.parse(out.config)
          configRaw = out.config
          config = parsed
          configError = ""
          presetError = ""
          ok = true
          if (closeOnSuccess && edit && edit.token === target.token) {
            edit = null
            editError = ""
            if (pendingDeleteToken === target.token) pendingDeleteToken = null
            editVersion += 1
          }
        } else {
          const message = res?.error || res?.json?.error?.message || res?.json?.error || `setConfig failed (${res?.status ?? "?"})`
          if (edit && edit.token === target.token) {
            editError = message
            editVersion += 1
          } else {
            configError = message
          }
        }
      } catch (error: any) {
        const message = error?.message ?? String(error)
        if (edit && edit.token === target.token) {
          editError = message
          editVersion += 1
        } else {
          configError = message
        }
      }
      if (pendingDeleteToken === target.token) pendingDeleteToken = null
      if (ok) {
        syncMechanicEditor()
        syncEditWithConfig()
      }
      configChanged.Fire()
    })
  }

  let editorBusy = false
  function saveReviewerEditor(): Promise<void> {
    const current = edit
    if (!current || editorBusy) return Promise.resolve()
    const id = current.isNew ? editIdEditor.Text().trim().toLowerCase() : current.id
    const name = editNameEditor.Text().trim()
    const title = editTitleEditor.Text().trim()
    const lens = editLensEditor.Text().trim()
    let error = ""
    if (current.isNew) {
      if (!id) error = "Reviewer id is required"
      else if (id.length < 2 || id.length > 32 || id === "rv" || !EDITOR_ID_RE.test(id)) {
        error = "Use lowercase letters, digits and single hyphens (2–32 characters)"
      } else if (reviewerIdConflict(config, id, name)) {
        error = `Reviewer id "${id}" is already used or reserved (or its default name collides) — pick a new id or display name`
      }
    }
    if (!error && !lens) error = "Instructions (lens) are required"
    if (!error && !current.isNew && !name) error = "Display name cannot be empty (use Reset to default to restore the shipped one)"
    if (!error && !current.isNew && !title) error = "Title cannot be empty (use Reset to default to restore the shipped one)"
    if (error) {
      editError = error
      editVersion += 1
      configChanged.Fire()
      return Promise.resolve()
    }
    if (!current.isNew) {
      // Send only the fields that changed, so editing a built-in's lens does not pin its shipped
      // name/title into the saved overlay.
      let snapshot: string[] = ["", "", ""]
      try {
        snapshot = JSON.parse(current.snapshot) as string[]
      } catch {
        snapshot = ["", "", ""]
      }
      const [oldName = "", oldTitle = "", oldLens = ""] = snapshot
      const entry: Record<string, unknown> = {}
      if (lens !== oldLens) entry.lens = lens
      if (name !== oldName) entry.name = name
      if (title !== oldTitle) entry.title = title
      if (Object.keys(entry).length === 0) {
        edit = null
        editError = ""
        pendingDeleteToken = null
        editVersion += 1
        configChanged.Fire()
        return Promise.resolve()
      }
      entry.updateOnly = true
      editorBusy = true
      return mutateReviewer(current, { reviewers: { [id]: entry } }, true).finally(() => {
        editorBusy = false
      })
    }
    // createOnly makes the server refuse the save if the id appeared while the form was open.
    const entry: Record<string, unknown> = { createOnly: true, lens }
    if (name) entry.name = name
    if (title) entry.title = title
    editorBusy = true
    return mutateReviewer(current, { reviewers: { [id]: entry } }, true).finally(() => {
      editorBusy = false
    })
  }

  function deleteOrResetReviewer(): Promise<void> {
    const current = edit
    if (!current || current.isNew) return Promise.resolve()
    return mutateReviewer(current, { reviewers: { [current.id]: null } }, true)
  }

  function resetDetailState(): void {
    detailViewer = null
    detail = null
    detailRaw = ""
    detailError = ""
    detailErrorPolls = 0
    detailUnavailable = false
    detailMissingPolls = 0
    detailLoading = false
    detailSeq += 1
    detailInFlight = false
    detailChanged.Fire()
  }

  async function refreshDetail(): Promise<void> {
    const viewer = detailViewer
    if (!viewer || detailInFlight) return
    const seq = ++detailSeq
    detailInFlight = true
    try {
      const res = await rpcWithTimeout("getReviewer", { reviewerId: viewer.reviewerId, runId: viewer.runId }, 8000)
      if (seq !== detailSeq || detailViewer !== viewer) return
      const out = rpcOutput(res)
      if (!out || typeof out.reviewer !== "string") {
        const rawError = res?.error ?? res?.json?.error?.message ?? res?.json?.error
        const message =
          typeof rawError === "string" && rawError
            ? rawError
            : rawError && typeof rawError === "object" && typeof rawError.message === "string" && rawError.message
              ? rawError.message
              : `getReviewer failed (${res?.status ?? "?"})`
        throw new Error(message)
      }
      const hadError = Boolean(detailError)
      const wasLoading = detailLoading
      let updated = false
      if (out.reviewer !== detailRaw) {
        let parsed: unknown
        try {
          parsed = JSON.parse(out.reviewer)
        } catch {
          throw new Error("getReviewer returned an invalid JSON payload")
        }
        detailRaw = out.reviewer
        detail = parsed && typeof parsed === "object" ? (parsed as ReviewerDetail) : null
        if (detail) {
          detailUnavailable = false
          detailMissingPolls = 0
        } else {
          detailUnavailable = true
          detailMissingPolls += 1
        }
        updated = true
      } else {
        if (detailUnavailable) detailMissingPolls += 1
        // A live working snapshot carries no ticking clock; refresh only the clock, not the log tree.
        if (detail && (detail.status === "working" || detail.status === "queued")) updated = true
      }
      if (detailError || detailErrorPolls > 0) {
        detailError = ""
        detailErrorPolls = 0
        updated = true
      }
      if (wasLoading) {
        detailLoading = false
        updated = true
      }
      if (updated || hadError) detailChanged.Fire()
    } catch (error: any) {
      if (seq !== detailSeq || detailViewer !== viewer) return
      detailError = error?.message ?? String(error)
      detailErrorPolls += 1
      detailLoading = false
      detailChanged.Fire()
    } finally {
      if (seq === detailSeq) detailInFlight = false
    }
  }

  function shouldPollDetail(): boolean {
    if (!detailViewer || detailInFlight) return false
    if (detailUnavailable && detailMissingPolls >= 4) return false
    if (detailError && detailErrorPolls >= 4) return false
    if (detailUnavailable || detailError) return true
    if (!detail) return detailLoading
    return detail.status === "working" || detail.status === "queued"
  }

  function openReviewerDetail(reviewerId: string, runId: string): void {
    if (!Dialog || typeof Dialog.Open !== "function" || !dialogsReady) return
    detailViewer = { runId, reviewerId }
    detail = null
    detailRaw = ""
    detailError = ""
    detailErrorPolls = 0
    detailUnavailable = false
    detailMissingPolls = 0
    detailLoading = true
    detailSeq += 1
    detailInFlight = false
    detailChanged.Fire()
    dialogOpenedAt = Date.now()
    try {
      Dialog.Open("reviewer", detailViewer)
    } catch {
      resetDetailState()
      return
    }
    void refreshDetail()
  }

  task.spawn(async () => {
    await refreshState()
    await refreshConfig()
    changed.Fire()
    // Presets load off the critical path so a slow listPresets never delays the panel.
    void refreshPresets()
    while (!task.signal.aborted) {
      const before = stateRaw
      await refreshState()
      const detailLive = detail?.status === "working" || detail?.status === "queued"
      const running = Object.values(states).some((candidate) => candidate?.status === "running") || detailLive
      if (running) tick = (tick + 1) % SPIN.length
      if (detailViewer) {
        let dialogOpen = true
        if (!Dialog) dialogOpen = false
        else if (typeof Dialog.IsOpen === "function") {
          try {
            dialogOpen = !!Dialog.IsOpen("reviewer") || Date.now() - dialogOpenedAt < 1500
          } catch {
            dialogOpen = true
          }
        }
        if (!dialogOpen) {
          resetDetailState()
        } else {
          const now = Date.now()
          const interval = detailError || detailUnavailable ? 4000 : detailLive ? 450 : 1200
          if (shouldPollDetail() && now - lastDetailPoll >= interval) {
            lastDetailPoll = now
            void refreshDetail()
          }
        }
      }
      if (Date.now() - lastConfigPoll > 10_000) {
        await refreshConfig()
        // Keep retrying while presets are unavailable so the settings page recovers after a reload.
        if (presets.length === 0) void refreshPresets()
      }
      if (running || before !== stateRaw) changed.Fire()
      await task.wait(running ? 0.14 : 0.9)
    }
  })

  function panel(view: any, props?: any): any {
    // Desktop PanelProps uses `sessionId` (camelCase); accept `sessionID` too for host variants.
    const hasSessionProp = typeof props?.sessionId === "string" || typeof props?.sessionID === "string"
    const sessionID =
      typeof props?.sessionId === "string"
        ? props.sessionId
        : typeof props?.sessionID === "string"
          ? props.sessionID
          : ""
    return view.Memo("swarmi.panel", `${changed.Version()}:${sessionID}`, () => {
      const st = hasSessionProp ? stateFor(sessionID) : latestState()
      if (!st) {
        return ui.col({ gap: 8, pad: 12, w: "full" }, [
          ui.row({ gap: 6, align: "center" }, [
            ui.text("SWARMI", { weight: "bold", color: "text-strong" }),
            ui.text("reviewer fleet", { size: 12, color: "text-weak" }),
          ]),
          ui.text(hasSessionProp ? "No review run in this session yet." : "No review run yet.", { color: "text-weak" }),
          ui.text("Run /swarmi <task> in a session, or let the agent call the swarmi_review tool.", {
            color: "text-faint",
            size: 12,
            wrap: true,
          }),
        ])
      }

      const agents = st.agents ?? []
      const ignored = agents.filter((agent) => agent.status === "ignore").length
      const nodes: any[] = []
      const statusLabel = st.status === "running" ? "RUNNING" : st.status === "passed" ? "PASSED" : "FAILED"
      nodes.push(
        ui.row({ w: "full", align: "center", gap: 6 }, [
          ui.text("SWARMI", { weight: "bold", color: "text-strong" }),
          ui.grow ? ui.grow({}) : ui.spacer({ grow: 1 }),
          ui.badge({ text: statusLabel, variant: BADGE[st.status] ?? "neutral" } as any),
        ]),
      )
      nodes.push(
        ui.row({ gap: 6, wrap: true }, [
          ui.text(`mode ${st.mode}`, { size: 12, color: "text-weak" }),
          ui.text(`· ${st.approve}/${st.total} approve`, { size: 12, color: "text-weak" }),
          ...(st.block > 0 ? [ui.text(`· ${st.block} block`, { size: 12, color: "status-danger" })] : []),
          ...(st.missing > 0 ? [ui.text(`· ${st.missing} missing`, { size: 12, color: "status-warning" })] : []),
          ...(ignored > 0 ? [ui.text(`· ${ignored} ignored`, { size: 12, color: "text-faint" })] : []),
        ]),
      )
      if (st.failed && st.failed.length > 0) {
        nodes.push(
          ui.text(`FAILED: ${st.failed.join(" ")}`, {
            size: 12,
            color: "status-danger",
            mono: true,
            wrap: true,
          }),
        )
      }
      const clickable = dialogsReady && !!Dialog && typeof Dialog.Open === "function"
      for (const agent of agents) {
        const working = agent.status === "working"
        const ignoredAgent = agent.status === "ignore"
        const glyph = working ? SPIN[tick % SPIN.length] : GLYPH[agent.status] ?? "○"
        const strong = agent.status === "approve" || agent.status === "block"
        const canOpen = clickable && !ignoredAgent
        nodes.push(
          ui.frame(
            {
              key: `swarmi.agent.${agent.id}`,
              direction: "row",
              w: "full",
              px: 10,
              py: 6,
              gap: 8,
              align: "center",
              fill: "surface-1",
              radius: 8,
              ...(canOpen
                ? {
                    role: "button",
                    label: `Open details for ${agent.name ?? agent.id}`,
                    help: "Tokens, live activity, report and log",
                    cursor: "pointer",
                    hover: "surface-hover",
                    press: "surface-press",
                    onPress: view.Handler(() => openReviewerDetail(agent.id, st.runId)),
                  }
                : {}),
            },
            [
              ui.text("🤖", { size: 14 }),
              ui.text(glyph, {
                size: 13,
                weight: strong ? "bold" : "regular",
                color: (COLOR[agent.status] ?? "text-weak") as any,
              }),
              ui.text(agent.name ?? agent.id, {
                size: 13,
                color: ignoredAgent ? "text-faint" : "text-base",
                grow: 1,
              }),
              ...(agent.ms !== undefined
                ? [ui.text(`${(agent.ms / 1000).toFixed(0)}s`, { size: 11, color: "text-faint", mono: true })]
                : []),
              ...(canOpen ? [ui.text("›", { size: 12, color: "text-faint" })] : []),
            ],
          ) as any,
        )
      }
      if (clickable && agents.some((agent) => agent.status !== "ignore")) {
        nodes.push(ui.text("Click a robot to inspect its tokens, live activity and log.", { size: 11, color: "text-faint" }))
      }
      return ui.col({ gap: 8, pad: 12, w: "full" }, nodes)
    })
  }

  function settings(view: any): any {
    return view.Memo(
      "swarmi.settings",
      `${configChanged.Version()}`,
      () => {
      if (!config) {
        const loading: any[] = [ui.text("Loading Swarmi settings…", { color: "text-weak" })]
        if (configError) loading.push(ui.text(configError, { color: "status-danger", size: 12, wrap: true }))
        return ui.col({ gap: 8, pad: 12 }, loading)
      }
      const entries: any[] = (Models.List() as any[]) ?? []
      const modelOptions: any[] = [{ value: "", label: "— default / session model —" }]
      const seen = new Set<string>()
      for (const m of entries) {
        if (m?.enabled === false) continue
        const providerID = String(m?.providerId ?? m?.providerID ?? "")
        const modelID = String(m?.modelId ?? m?.modelID ?? m?.id ?? "")
        if (!providerID || !modelID) continue
        const value = `${providerID}/${modelID}`
        if (seen.has(value)) continue
        seen.add(value)
        modelOptions.push({ value, label: value })
      }
      // Ensure every configured reviewer model is selectable and visible even if Models.List()
      // omits it (variants, or models not in the current provider list).
      for (const rc of Object.values<any>(config.reviewers ?? {})) {
        const model = rc?.model
        if (!model?.providerID || !model?.id) continue
        const value = `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
        if (seen.has(value)) continue
        seen.add(value)
        modelOptions.push({ value, label: model.variant ? `${model.providerID}/${model.id} (${model.variant})` : value })
      }
      const core: string[] = Array.isArray(config.core) ? config.core : []
      const rows: any[] = []
      rows.push(ui.text("Presets", { weight: "semibold", color: "text-strong" }))
      rows.push(
        ui.text(
          "Start from a prebuilt fleet combination. Applying a preset replaces the reviewer mix and the core gate; per-reviewer model choices for built-in reviewers are kept.",
          { color: "text-weak", size: 12, wrap: true },
        ),
      )
      if (presets.length > 0) {
        rows.push(
          ui.select({
            key: "swarmi.preset",
            value: activePreset,
            options: [
              { value: "", label: "Choose a preset…" },
              ...presets.map((p) => ({ value: p.id, label: `${p.name} · ${p.reviewers.length} reviewers` })),
            ],
            w: 320,
            onChange: view.Handler(async (event: any) => {
              const id = String(event?.value ?? "")
              if (id) await applyPreset(id)
            }),
          }),
        )
        rows.push(
          ui.text(
            presets.map((p) => `${p.name}: ${p.reviewers.length} reviewers, core ${p.core.join(", ")}`).join(" · "),
            { size: 11, color: "text-faint", wrap: true },
          ),
        )
      } else if (presetsError) {
        rows.push(ui.text(`Presets unavailable: ${presetsError}`, { color: "status-danger", size: 12, wrap: true }))
      } else {
        rows.push(ui.text("Loading presets…", { color: "text-faint", size: 12 }))
      }
      if (presetError) rows.push(ui.text(`Preset failed: ${presetError}`, { color: "status-danger", size: 12, wrap: true }))

      // Run mechanics: scheduling, timeout, approval threshold, default model and reviewer agent.
      const ratio = typeof config.minApproveRatio === "number" ? config.minApproveRatio : 0.8
      const parallel = typeof config.parallel === "number" ? config.parallel : 4
      const timeoutMs = typeof config.timeoutMs === "number" ? config.timeoutMs : 300_000
      const timeoutSeconds = timeoutMs / 1000
      const timeoutLabel = (seconds: number) =>
        seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
      const timeoutValues = [30, 60, 120, 300, 600, 900, 1800]
      const timeoutOptions: any[] = timeoutValues.map((seconds) => ({
        value: String(seconds),
        label: timeoutLabel(seconds),
      }))
      if (!timeoutValues.includes(timeoutSeconds)) {
        timeoutOptions.push({ value: String(timeoutSeconds), label: `${timeoutLabel(timeoutSeconds)} (current)` })
      }
      const defaultModel = config.defaultModel
      const defaultModelValue =
        defaultModel?.providerID && defaultModel?.id
          ? `${defaultModel.providerID}/${defaultModel.id}${defaultModel.variant ? `#${defaultModel.variant}` : ""}`
          : ""
      const defaultModelOptions: any[] = [
        { value: "", label: "— calling session's model —" },
        ...modelOptions.slice(1),
      ]
      if (defaultModelValue && !defaultModelOptions.some((option) => option.value === defaultModelValue)) {
        defaultModelOptions.push({ value: defaultModelValue, label: `${defaultModelValue} (current)` })
      }
      if (configError) rows.push(ui.text(`Save failed: ${configError}`, { color: "status-danger", size: 12, wrap: true }))
      const mechanicRows: any[] = []
      mechanicRows.push(
        ui.settingsRow(
          {
            id: "swarmi-mechanics-ratio",
            key: "swarmi.mech.ratio",
            title: "Approval threshold",
            description:
              "Minimum share of the run's reviewers that must approve (rounded down, at least 1). Any block fails the run; missing reviewers count against it. 0.8 = 8 of 10 or 3 of 4; 1 = every reviewer.",
          },
          ui.slider({
            key: "swarmi.mech.ratioSlider",
            value: ratio,
            min: 0,
            max: 1,
            step: 0.05,
            showValue: true,
            w: 200,
            onChange: view.Handler(async (event: any) => {
              if (event?.committed === false) return
              const n = Number(event?.numberValue)
              if (!Number.isFinite(n)) return
              await patchConfig({ minApproveRatio: Math.round(Math.max(0, Math.min(1, n)) * 100) / 100 })
            }),
          }),
        ),
      )
      mechanicRows.push(
        ui.settingsRow(
          {
            id: "swarmi-mechanics-parallel",
            key: "swarmi.mech.parallel",
            title: "Parallel reviewers",
            description: "How many reviewer sessions run at once (1–10).",
          },
          ui.slider({
            key: "swarmi.mech.parallelSlider",
            value: parallel,
            min: 1,
            max: 10,
            step: 1,
            showValue: true,
            w: 180,
            onChange: view.Handler(async (event: any) => {
              if (event?.committed === false) return
              const n = Number(event?.numberValue)
              if (!Number.isFinite(n)) return
              await patchConfig({ parallel: Math.round(Math.max(1, Math.min(10, n))) })
            }),
          }),
        ),
      )
      mechanicRows.push(
        ui.settingsRow(
          {
            id: "swarmi-mechanics-timeout",
            key: "swarmi.mech.timeout",
            title: "Reviewer timeout",
            description:
              "Per-reviewer session limit; when it expires the reviewer is interrupted and counted missing.",
          },
          ui.select({
            key: "swarmi.mech.timeoutSelect",
            value: String(timeoutSeconds),
            options: timeoutOptions,
            w: 160,
            onChange: view.Handler(async (event: any) => {
              const seconds = Number(event?.value)
              if (!Number.isFinite(seconds) || seconds <= 0) return
              await patchConfig({ timeoutMs: Math.round(seconds * 1000) })
            }),
          }),
        ),
      )
      mechanicRows.push(
        ui.settingsRow(
          {
            id: "swarmi-mechanics-default-model",
            key: "swarmi.mech.defaultModel",
            title: "Default model",
            description:
              "Model used for reviewers that have no model of their own; when unset, the calling session's model is used.",
          },
          ui.select({
            key: "swarmi.mech.defaultModelSelect",
            value: defaultModelValue,
            options: defaultModelOptions,
            w: 270,
            onChange: view.Handler(async (event: any) => {
              const value = String(event?.value ?? "")
              await patchConfig({ defaultModel: value === "" ? null : value })
            }),
          }),
        ),
      )
      const agentRow = view.Memo(
        "swarmi.mech.agent",
        `${agentEditor.Version()}:${configChanged.Version()}`,
        () =>
          ui.settingsRow(
            {
              id: "swarmi-mechanics-session-agent",
              key: "swarmi.mech.agentRow",
              title: "Reviewer session agent",
              description:
                'OpenCode agent that hosts every reviewer session; default "explore" is the built-in read-only code explorer. Reviewers keep their own role from the Swarmi prompt (security, tests, …) — this only picks the agent shell. Must be an installed agent name; read-only, repo-confined permissions are always applied.',
            },
            ui.row({ gap: 8, align: "center" }, [
              ui.field({
                key: "swarmi.mech.agentField",
                editor: agentEditor,
                placeholder: "explore",
                mono: true,
                w: 180,
                onSubmit: view.Handler(async (event: any) => {
                  const value = String(event?.text ?? agentEditor.Text()).trim()
                  await patchConfig({ agent: value })
                }),
              }),
              ui.button({
                key: "swarmi.mech.agentSave",
                text: "Save",
                size: "small",
                variant: "outline",
                onPress: view.Handler(async () => {
                  await patchConfig({ agent: agentEditor.Text().trim() })
                }),
              }),
            ]),
          ) as any,
      ) as any
      if (agentRow) mechanicRows.push(agentRow)
      rows.push(
        ui.col({ key: "swarmi.mechanicsSection", w: "full", gap: 12 }, [
          ui.settingsList({ key: "swarmi.mechanics", title: "Run mechanics" }, mechanicRows),
          ui.text(
            "How runs are scheduled, timed out and judged. Changes apply to the next review.",
            { color: "text-weak", size: 12, wrap: true },
          ),
        ]),
      )

      rows.push(ui.text("Reviewer fleet", { weight: "semibold", color: "text-strong" }))
      rows.push(
        ui.text(
          'Pick the model each reviewer runs on ("default / session model" falls back to Default model above, then the calling session\'s model). Switch a reviewer off to drop it from the full gate and core; mark who belongs to the core gate. Use Edit to change a reviewer\'s name, title and instructions, or Add reviewer to create a custom reviewer.',
          { color: "text-weak", size: 12, wrap: true },
        ),
      )
      // Add custom reviewers and edit instructions (name, title, lens) of any reviewer.
      rows.push(
        ui.row({ gap: 10, align: "center" }, [
          ui.button({
            key: "swarmi.addReviewer",
            text: "Add reviewer",
            size: "small",
            variant: "outline",
            onPress: view.Handler(() => openNewReviewerEditor()),
          }),
          ui.text("Create a custom reviewer with its own name, title and instructions.", {
            size: 11,
            color: "text-faint",
            wrap: true,
            grow: 1,
          }),
        ]),
      )
      const editing = edit
      if (editing) {
        // The editor is a nested memo keyed by the host editors' versions, so typing only rebuilds
        // the form (not the whole fleet list), while external config changes refresh its fields.
        const editorNode = view.Memo(
          "swarmi.editor",
          `${editVersion}:${editing.token}:${pendingDeleteToken === editing.token ? 1 : 0}:${editIdEditor.Version()}:${editNameEditor.Version()}:${editTitleEditor.Version()}:${editLensEditor.Version()}`,
          () => {
            const isNew = editing.isNew
            const existing = isNew ? null : config.reviewers?.[editing.id]
            const confirming = pendingDeleteToken === editing.token && !isNew
            const deleteLabel = existing?.custom ? "Remove reviewer" : "Reset to default"
            const editorNodes: any[] = [
              ui.text(isNew ? "New reviewer" : `Edit ${existing?.name ?? editing.id}`, {
                weight: "semibold",
                color: "text-strong",
              }),
              ui.col({ gap: 4, w: "full" }, [
                ui.text(isNew ? "ID (lowercase letters, digits, hyphens)" : "ID (cannot be changed)", { size: 11, color: "text-faint" }),
                ui.field({
                  key: "swarmi.editorForm.id",
                  editor: editIdEditor,
                  placeholder: "rv-docs or a11y",
                  mono: true,
                  w: "full",
                  disabled: !isNew,
                }),
              ]),
              ui.row({ gap: 10, w: "full", align: "start" }, [
                ui.col({ gap: 4, grow: 1 }, [
                  ui.text("Display name", { size: 11, color: "text-faint" }),
                  ui.field({ key: "swarmi.editorForm.name", editor: editNameEditor, placeholder: "docs", w: "full" }),
                ]),
                ui.col({ gap: 4, grow: 1 }, [
                  ui.text("Title (lens header)", { size: 11, color: "text-faint" }),
                  ui.field({ key: "swarmi.editorForm.title", editor: editTitleEditor, placeholder: "documentation", w: "full" }),
                ]),
              ]),
              ui.col({ gap: 4, w: "full" }, [
                ui.text("Instructions (lens) — what this reviewer checks; the verdict format is added automatically", {
                  size: 11,
                  color: "text-faint",
                }),
                ui.field({
                  key: "swarmi.editorForm.lens",
                  editor: editLensEditor,
                  placeholder: "Check that docs and examples match the behaviour change. BLOCK only when a user-facing instruction is now wrong.",
                  multiline: true,
                  minH: 130,
                  w: "full",
                  mono: true,
                }),
              ]),
              ui.row({ gap: 8, align: "center", wrap: true }, [
                ui.button({
                  key: "swarmi.editorForm.save",
                  text: "Save",
                  size: "small",
                  variant: "primary",
                  onPress: view.Handler(async () => {
                    await saveReviewerEditor()
                  }),
                }),
                ui.button({
                  key: "swarmi.editorForm.cancel",
                  text: "Cancel",
                  size: "small",
                  variant: "ghost",
                  onPress: view.Handler(() => closeReviewerEditor()),
                }),
                ...(!isNew && !confirming
                  ? [
                      ui.button({
                        key: "swarmi.editorForm.delete",
                        text: deleteLabel,
                        size: "small",
                        variant: "danger",
                        onPress: view.Handler(() => requestDeleteReviewer(editing.token)),
                      }),
                    ]
                  : []),
                ...(confirming
                  ? [
                      ui.text(
                        existing?.custom
                          ? `Remove "${existing?.name ?? editing.id}"? Its instructions are deleted.`
                          : `Reset "${existing?.name ?? editing.id}" to the shipped definition? Name, title, instructions and model overrides are cleared and the reviewer is enabled again.`,
                        { size: 11, color: "text-weak", wrap: true, grow: 1 },
                      ),
                      ui.button({
                        key: "swarmi.editorForm.deleteConfirm",
                        text: existing?.custom ? "Confirm remove" : "Confirm reset",
                        size: "small",
                        variant: "danger",
                        onPress: view.Handler(async () => {
                          await deleteOrResetReviewer()
                        }),
                      }),
                      ui.button({
                        key: "swarmi.editorForm.deleteCancel",
                        text: "Keep",
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => cancelDeleteReviewer()),
                      }),
                    ]
                  : []),
              ]),
              ...(editError ? [ui.text(editError, { color: "status-danger", size: 12, wrap: true })] : []),
            ]
            return ui.frame(
              { direction: "col", w: "full", px: 12, py: 12, gap: 10, fill: "surface-1", radius: 8 },
              editorNodes,
            ) as any
          },
        ) as any
        if (editorNode) rows.push(editorNode)
      }
      for (const [reviewerId, rcRaw] of Object.entries<any>(config.reviewers ?? {})) {
        const reviewer = {
          id: reviewerId,
          name: rcRaw?.name ?? reviewerId,
          title: rcRaw?.title ?? reviewerId,
          custom: rcRaw?.custom === true,
        }
        const rc = rcRaw ?? { enabled: true, model: null }
        const current = rc.model ? `${rc.model.providerID}/${rc.model.id}${rc.model.variant ? `#${rc.model.variant}` : ""}` : ""
        const inCore = core.includes(reviewerId)
        rows.push(
          ui.settingsRow(
            {
              key: `swarmi.row.${reviewer.id}`,
              title: reviewer.name,
              description: reviewer.custom ? `${reviewer.title} · custom reviewer` : reviewer.title,
            },
            ui.row({ gap: 10, align: "center" }, [
              ui.select({
                key: `swarmi.model.${reviewer.id}`,
                value: current,
                options: modelOptions,
                w: 270,
                onChange: view.Handler(async (event: any) => {
                  const value = event?.value ?? ""
                  await patchConfig({ reviewers: { [reviewer.id]: { model: value === "" ? null : value } } })
                }),
              }),
              ui.text("on", { size: 11, color: "text-faint" }),
              ui.switch({
                key: `swarmi.enabled.${reviewer.id}`,
                checked: rc.enabled !== false,
                onChange: view.Handler(async (event: any) => {
                  const requested = typeof event?.checked === "boolean" ? event.checked : null
                  await patchConfig((current: any) => {
                    const latest = current?.reviewers?.[reviewer.id]
                    const next = requested !== null ? requested : !(latest?.enabled !== false)
                    return { reviewers: { [reviewer.id]: { enabled: next } } }
                  })
                }),
              }),
              ui.text("core", { size: 11, color: "text-faint" }),
              ui.switch({
                key: `swarmi.core.${reviewer.id}`,
                checked: inCore,
                onChange: view.Handler(async () => {
                  await patchConfig((current: any) => {
                    const nextCore = new Set<string>(Array.isArray(current?.core) ? current.core : [])
                    if (nextCore.has(reviewer.id)) nextCore.delete(reviewer.id)
                    else nextCore.add(reviewer.id)
                    if (nextCore.size === 0) return null
                    return { core: Array.from(nextCore) }
                  })
                }),
              }),
              ui.button({
                key: `swarmi.rowEdit.${reviewer.id}`,
                text: "Edit",
                size: "small",
                variant: "ghost",
                help: "Edit name, title and instructions",
                onPress: view.Handler(() => openReviewerEditor(reviewer.id)),
              }),
            ]),
          ),
        )
      }

      return ui.col({ gap: 10, pad: 12, w: "full" }, rows)
      },
    ) as any
  }

  function detailDialog(view: any): any {
    const changedVersion = detailChanged.Version()
    const d = detail
    const viewer = detailViewer
    const heading = d?.name ?? viewer?.reviewerId ?? "Reviewer"
    const descParts: string[] = []
    if (d?.title) descParts.push(d.title)
    if (d?.model) descParts.push(d.model)
    const nodes: any[] = [
      ui.dialogHeader({
        title: `🤖 ${heading}`,
        description: descParts.length > 0 ? descParts.join(" · ") : undefined,
      }),
    ]
    const closeButton = (key: string) =>
      ui.button({
        key,
        text: "Close",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => {
          try {
            if (Dialog && typeof Dialog.Close === "function") Dialog.Close()
          } catch {}
          resetDetailState()
        }),
      })
    if (!d) {
      nodes.push(
        ui.text(
          detailError
            ? `Could not load reviewer details: ${detailError}`
            : detailLoading
              ? "Loading reviewer details…"
              : "Reviewer details are not available for this run.",
          { size: 12, color: detailError ? "status-danger" : "text-weak", wrap: true },
        ),
      )
      nodes.push(ui.row({ w: "full", justify: "end" }, [closeButton("swarmi.detail.close.empty")]))
      return ui.col({ gap: 10, pad: 16, w: "full", h: "full" }, nodes)
    }
    if (detailError) {
      nodes.push(
        ui.text(`Update failed — showing last known details: ${detailError}`, {
          size: 11,
          color: "status-warning",
          wrap: true,
        }),
      )
    }
    const working = d.status === "working" || d.status === "queued"
    const statusLabel =
      d.status === "working"
        ? "RUNNING"
        : d.status === "approve"
          ? "APPROVED"
          : d.status === "block"
            ? "BLOCKED"
            : d.status === "error"
              ? "MISSING"
              : "QUEUED"
    const activity = working
      ? d.activity || (d.status === "queued" ? "Waiting for a free slot…" : "Working…")
      : d.status === "approve"
        ? "Approved"
        : d.status === "block"
          ? "Blocked — findings in the report below"
          : d.error || "Error"
    const elapsedMs =
      d.ms !== undefined && d.ms !== null
        ? d.ms
        : working && d.startedAt
          ? Math.max(0, Date.now() - d.startedAt)
          : d.startedAt && d.finishedAt
            ? Math.max(0, d.finishedAt - d.startedAt)
            : undefined
    nodes.push(
      ui.row({ gap: 8, align: "center", wrap: true }, [
        ui.badge({ text: statusLabel, variant: DETAIL_BADGE[d.status] ?? "neutral" } as any),
        ui.text(activity, {
          size: 13,
          color: (working ? "status-info" : COLOR[d.status] ?? "text-weak") as any,
          wrap: true,
          grow: 1,
        }),
        ui.text(elapsedMs !== undefined ? fmtDuration(elapsedMs) : "", {
          size: 11,
          color: "text-faint",
          mono: true,
        }),
      ]),
    )
    const t = d.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    nodes.push(
      ui.frame(
        { direction: "col", w: "full", px: 12, py: 10, gap: 6, fill: "surface-1", radius: 8 },
        [
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("Tokens", { size: 11, color: "text-faint" }),
            ui.text(fmtCount(t.total), { size: 18, weight: "bold", color: "text-strong", mono: true }),
            ...((d.cost ?? 0) > 0 ? [ui.text(`· ${fmtCost(d.cost ?? 0)}`, { size: 12, color: "text-weak", mono: true })] : []),
            ui.text(`· ${d.steps ?? 0} model step${(d.steps ?? 0) === 1 ? "" : "s"}`, {
              size: 11,
              color: "text-faint",
            }),
          ]),
          ui.text(
            `input ${fmtCount(t.input)} · output ${fmtCount(t.output)} · reasoning ${fmtCount(t.reasoning)} · cache read ${fmtCount(t.cacheRead)} · cache write ${fmtCount(t.cacheWrite)}`,
            { size: 11, color: "text-weak", mono: true, wrap: true },
          ),
        ],
      ) as any,
    )
    if (d.error) {
      nodes.push(
        ui.frame(
          { direction: "col", w: "full", px: 12, py: 8, gap: 4, fill: "status-danger-bg", radius: 8 },
          [ui.text(d.error, { size: 12, color: "status-danger", wrap: true })],
        ) as any,
      )
    }
    nodes.push(
      view.Memo("swarmi.detail.body", `${changedVersion}`, () => {
        const scrolled: any[] = []
        if (d.report) {
          scrolled.push(ui.text("Report", { size: 11, weight: "semibold", color: "text-weak" }))
          scrolled.push(ui.text(d.report, { size: 12, color: "text-base", wrap: true }))
        }
        scrolled.push(ui.text("Activity log", { size: 11, weight: "semibold", color: "text-weak" }))
        const log = Array.isArray(d.log) ? d.log : []
        if (log.length === 0) {
          scrolled.push(
            ui.text(
              working
                ? d.status === "queued"
                  ? "Waiting for a free slot — no activity yet."
                  : "Waiting for the first activity…"
                : "No activity recorded.",
              { size: 12, color: "text-faint", wrap: true },
            ),
          )
        } else {
          for (let i = 0; i < log.length; i++) {
            const entry = log[i]!
            const style = detailLogStyle(entry)
            const timeLabel = entry.at !== undefined && entry.at !== null ? `+${(entry.at / 1000).toFixed(1)}s` : ""
            scrolled.push(
              ui.row({ key: `swarmi.detail.log.${i}`, gap: 8, w: "full", align: "start" }, [
                ui.text(timeLabel, { size: 10, color: "text-faint", mono: true, w: 44 }),
                ui.text(style.glyph, { size: 12, color: style.color as any }),
                ui.text(entry.text ?? "", { size: 12, color: style.textColor as any, wrap: true, grow: 1 }),
              ]) as any,
            )
          }
        }
        return ui.col({ gap: 8, w: "full", grow: 1, minH: 0, scrollY: true }, scrolled)
      }),
    )
    nodes.push(
      ui.row({ w: "full", justify: "end", align: "center", gap: 8 }, [
        ui.text(
          detailError
            ? detailErrorPolls >= 4
              ? "Update failed — stopped retrying; reopen the dialog to try again"
              : "Update failed — retrying while the dialog is open"
            : working
              ? "Live — updates while the reviewer is running"
              : "",
          { size: 11, color: detailError ? "status-warning" : "text-faint", grow: 1 },
        ),
        closeButton("swarmi.detail.close"),
      ]),
    )
    return ui.col({ gap: 12, pad: 16, w: "full", h: "full" }, nodes)
  }

  ctx.AddPanel({
    id: "swarmi",
    title: "Swarmi",
    description: "Reviewer fleet status",
    icon: "swarmi:robot",
    order: 20,
    width: 340,
    mobile: { title: "Swarmi", order: 20, kind: "tab" },
    render: (view: any, props: any) => panel(view, props),
  })

  ctx.AddSettingsPage({
    id: "swarmi",
    title: "Swarmi",
    description: "Presets, run mechanics, reviewers, per-reviewer models, core gate and instructions",
    icon: "swarmi:robot",
    render: (view: any) => settings(view),
  })

  if (ctx && typeof ctx.AddDialog === "function") {
    try {
      ctx.AddDialog({
        id: "reviewer",
        title: "Reviewer details",
        size: "large",
        render: (view: any) => detailDialog(view),
        onDismiss: () => resetDetailState(),
      })
      dialogsReady = true
    } catch {
      // Older hosts may not support dialogs; the panel and settings still work.
    }
  }
})
