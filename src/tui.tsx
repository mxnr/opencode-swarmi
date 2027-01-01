/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { isValidCustomId, resolveReviewerKey } from "./config.ts"
import { formatCost, formatCount, formatDuration, type ReviewerDetail, type ReviewerLogEntry } from "./detail.ts"
import { SwarmiRpc } from "./rpc.ts"

type FleetStatus = "queued" | "working" | "approve" | "block" | "error" | "ignore"

interface FleetAgent {
  id: string
  name: string
  status: FleetStatus
  ms?: number
}

interface FleetState {
  runId: string
  mode: string
  status: "running" | "passed" | "failed"
  approve: number
  block: number
  missing: number
  total: number
  passed?: boolean
  failed: string[]
  agents: FleetAgent[]
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const SPIN_MS = 90
/** Poll cadence while a run is active; `changed` events still refresh immediately. */
const POLL_MS = 900
/** Slow fallback poll when nothing is running (or the strip is hidden). */
const POLL_IDLE_MS = 5000
const POLL_HIDDEN_MS = 10_000

function useSpinner(working: () => boolean) {
  const [frame, setFrame] = createSignal(0)
  createEffect(() => {
    if (!working()) {
      setFrame(0)
      return
    }
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPINNER.length), SPIN_MS)
    onCleanup(() => clearInterval(timer))
  })
  return frame
}

function glyphOf(status: FleetStatus, frame: number) {
  switch (status) {
    case "working":
      return SPINNER[frame]
    case "approve":
      return "✔"
    case "block":
      return "✖"
    case "error":
      return "⚠"
    case "ignore":
      return "–"
    case "queued":
    default:
      return "○"
  }
}

function colorOf(theme: any, status: FleetStatus) {
  const t = theme.text
  switch (status) {
    case "working":
      return t.feedback.info.base
    case "approve":
      return t.feedback.success.base
    case "block":
      return t.feedback.error.base
    case "error":
      return t.feedback.warning.base
    default:
      return t.faint
  }
}

/**
 * Footer strip: one small robot per reviewer with a themed status glyph.
 * Colour emoji keep their own colours in terminals, so the semantic colour
 * lives on the glyph next to the robot.
 */
function FleetStrip(props: {
  state: FleetState | null
  onOpen?: (agent: FleetAgent, runId: string) => void
}) {
  const ctx = usePlugin()
  const agents = createMemo(() => props.state?.agents ?? [])
  const working = createMemo(() => agents().some((a) => a.status === "working"))
  const frame = useSpinner(working)

  return (
    <Show when={agents().length > 0}>
      <box style={{ flexDirection: "row" }}>
        <text fg={ctx.theme.text.faint}>swarm </text>
        <For each={agents()}>
          {(agent) => (
            <box flexShrink={0} onMouseUp={() => props.onOpen?.(agent, props.state?.runId ?? "")}>
              <text>
                <span>🤖</span>
                <span
                  style={{
                    fg: colorOf(ctx.theme, agent.status),
                    bold: agent.status === "approve" || agent.status === "block",
                  }}
                >
                  {glyphOf(agent.status, frame())}
                </span>
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

/**
 * Sidebar section (session sidebar where context / usage live):
 * header + one row per reviewer: robot, status glyph, short name.
 */
function FleetSidebar(props: {
  state: FleetState | null
  onOpen?: (agent: FleetAgent, runId: string) => void
}) {
  const ctx = usePlugin()
  const agents = createMemo(() => props.state?.agents ?? [])
  const working = createMemo(() => agents().some((a) => a.status === "working"))
  const ignored = createMemo(() => agents().filter((a) => a.status === "ignore").length)
  const frame = useSpinner(working)

  return (
    <Show when={agents().length > 0}>
      <box style={{ flexDirection: "column" }}>
        <text>
          <span style={{ fg: ctx.theme.text.feedback.info.base, bold: true }}>SWARMI</span>
          <span style={{ fg: ctx.theme.text.muted }}>
            {" "}
            {props.state?.mode ?? ""}
            {props.state?.status === "running" ? " · running" : ""}
            {props.state?.status === "passed" ? " · pass" : ""}
            {props.state?.status === "failed" ? " · fail" : ""}
          </span>
        </text>
        <text>
          <span style={{ fg: ctx.theme.text.faint }}>
            {props.state?.approve ?? 0}/{props.state?.total ?? 0} approve
            {props.state?.block ? ` · ${props.state.block} block` : ""}
            {props.state?.missing ? ` · ${props.state.missing} missing` : ""}
            {ignored() ? ` · ${ignored()} ignored` : ""}
          </span>
        </text>
        <For each={agents()}>
          {(agent) => (
            <box onMouseUp={() => props.onOpen?.(agent, props.state?.runId ?? "")}>
              <text>
                <span>🤖</span>
                <span
                  style={{
                    fg: colorOf(ctx.theme, agent.status),
                    bold: agent.status === "approve" || agent.status === "block",
                  }}
                >
                  {glyphOf(agent.status, frame())}
                </span>
                <span style={{ fg: agent.status === "ignore" ? ctx.theme.text.faint : ctx.theme.text.base }}>
                  {" "}
                  {agent.name ?? agent.id}
                </span>
                <Show when={agent.ms !== undefined}>
                  <span style={{ fg: ctx.theme.text.faint }}> {(agent.ms! / 1000).toFixed(0)}s</span>
                </Show>
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

function detailStatus(theme: any, status: string) {
  switch (status) {
    case "working":
      return { label: "RUNNING", color: theme.text.feedback.info.base }
    case "approve":
      return { label: "APPROVED", color: theme.text.feedback.success.base }
    case "block":
      return { label: "BLOCKED", color: theme.text.feedback.error.base }
    case "error":
      return { label: "MISSING", color: theme.text.feedback.warning.base }
    case "queued":
      return { label: "QUEUED", color: theme.text.faint }
    case "ignore":
      return { label: "IGNORED", color: theme.text.faint }
    default:
      return { label: String(status || "unknown").toUpperCase(), color: theme.text.muted }
  }
}

function detailLogStyle(theme: any, entry: ReviewerLogEntry) {
  if (entry.kind === "tool") {
    if (entry.state === "error") return { glyph: "✖", color: theme.text.feedback.error.base, textColor: theme.text.base }
    if (entry.state === "running") return { glyph: "…", color: theme.text.feedback.info.base, textColor: theme.text.base }
    return { glyph: "✔", color: theme.text.feedback.success.base, textColor: theme.text.base }
  }
  if (entry.kind === "reasoning") return { glyph: "✧", color: theme.text.muted, textColor: theme.text.muted }
  if (entry.kind === "text") return { glyph: "›", color: theme.text.faint, textColor: theme.text.base }
  if (entry.kind === "prompt") return { glyph: "▶", color: theme.text.faint, textColor: theme.text.muted }
  if (entry.kind === "error") return { glyph: "✖", color: theme.text.feedback.error.base, textColor: theme.text.feedback.error.base }
  return { glyph: "•", color: theme.text.faint, textColor: theme.text.muted }
}

function ReviewerDetailDialog(props: {
  context: Plugin.Context
  reviewerId: string
  runId: string
  load: (reviewerId: string, runId: string) => Promise<{ raw: string; detail: ReviewerDetail | null }>
}) {
  const context = props.context
  const theme = context.theme
  const [detail, setDetail] = createSignal<ReviewerDetail | null>(null)
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [clock, setClock] = createSignal(Date.now())
  const [scroll, setScroll] = createSignal<any>()
  let stopped = false
  let lastRaw = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposeLayer: (() => void) | undefined
  const maxHeight = () => {
    const h = context.renderer?.height ?? 24
    return Math.max(8, Math.min(Math.floor(h * 0.6), h - 16))
  }
  onMount(() => {
    try {
      if (typeof context.ui.dialog.set === "function") context.ui.dialog.set({ size: "large", centered: true } as any)
    } catch {
      // Older TUI hosts may not support resizing the dialog.
    }
    let errors = 0
    let missing = 0
    const poll = async () => {
      if (stopped) return
      try {
        const result = await props.load(props.reviewerId, props.runId)
        if (stopped) return
        errors = 0
        if (result.raw !== lastRaw) {
          lastRaw = result.raw
          setDetail(result.detail)
        }
        if (result.detail) missing = 0
        else missing += 1
        setClock(Date.now())
        setError("")
        setLoading(false)
        const current = result.detail
        if (current && (current.status === "working" || current.status === "queued")) {
          timer = setTimeout(poll, 600)
        } else if (!current && missing < 4) {
          timer = setTimeout(poll, 4000)
        }
      } catch (err) {
        if (stopped) return
        errors += 1
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
        if (errors < 4) timer = setTimeout(poll, 4000)
      }
    }
    void poll()
  })
  onCleanup(() => {
    stopped = true
    if (timer) clearTimeout(timer)
    try {
      disposeLayer?.()
    } catch {}
  })
  try {
    const layer = context.keymap.layer(() => ({
      mode: "modal",
      priority: 20,
      commands: [
        ...["up", "k"].map((bind) => ({ bind, title: "Scroll up", group: "Dialog", run: () => scroll()?.scrollBy(-1) })),
        ...["down", "j"].map((bind) => ({ bind, title: "Scroll down", group: "Dialog", run: () => scroll()?.scrollBy(1) })),
        { bind: "pageup", title: "Previous page", group: "Dialog", run: () => scroll()?.scrollBy(-maxHeight()) },
        { bind: "pagedown", title: "Next page", group: "Dialog", run: () => scroll()?.scrollBy(maxHeight()) },
      ],
    })) as any
    if (typeof layer === "function") disposeLayer = layer
  } catch {}
  const status = () => detailStatus(theme, detail()?.status ?? "queued")
  const tokens = () => detail()?.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  const elapsed = () => {
    const d = detail()
    if (!d) return undefined
    if (typeof d.ms === "number") return d.ms
    if (d.status === "working" || d.status === "queued") return d.startedAt ? Math.max(0, clock() - d.startedAt) : undefined
    if (typeof d.startedAt === "number" && typeof d.finishedAt === "number") return Math.max(0, d.finishedAt - d.startedAt)
    return undefined
  }
  const activityText = () => {
    const d = detail()
    if (!d) return ""
    if (d.status === "working" || d.status === "queued") return d.activity || (d.status === "queued" ? "Waiting for a free slot…" : "Working…")
    if (d.status === "approve") return "Approved"
    if (d.status === "block") return "Blocked — findings in the report below"
    return d.error ? `Error: ${d.error}` : "Error"
  }
  return (
    <box flexDirection="column" paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={theme.text.base}>
          <b>🤖 {detail()?.name ?? props.reviewerId}</b>
          {detail()?.title ? <span style={{ fg: theme.text.muted }}> · {detail()!.title}</span> : ""}
        </text>
        <text fg={theme.text.muted} onMouseUp={() => context.ui.dialog.clear()}>esc</text>
      </box>
      {detail()?.model ? <text fg={theme.text.muted}>{detail()!.model}</text> : null}
      <Show
        when={detail()}
        fallback={
          <text fg={error() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
            {error() ? `Could not load reviewer details: ${error()}` : loading() ? "Loading reviewer details…" : "Reviewer details are not available for this run."}
          </text>
        }
      >
        <text>
          <span style={{ fg: status().color, bold: true }}>{status().label}</span>
          <span style={{ fg: theme.text.base }}> · {activityText()}</span>
          {elapsed() !== undefined ? <span style={{ fg: theme.text.faint }}> · {formatDuration(elapsed()!)}</span> : ""}
        </text>
        <text>
          <span style={{ fg: theme.text.muted }}>Tokens </span>
          <span style={{ fg: theme.text.base, bold: true }}>{formatCount(tokens().total)}</span>
          <span style={{ fg: theme.text.faint }}> · {detail()?.steps ?? 0} step{(detail()?.steps ?? 0) === 1 ? "" : "s"}</span>
          {(detail()?.cost ?? 0) > 0 ? <span style={{ fg: theme.text.muted }}> · {formatCost(detail()!.cost ?? 0)}</span> : ""}
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          {`input ${formatCount(tokens().input)} · output ${formatCount(tokens().output)} · reasoning ${formatCount(tokens().reasoning)} · cache read ${formatCount(tokens().cacheRead)} · cache write ${formatCount(tokens().cacheWrite)}`}
        </text>
        <Show when={error() && detail()}>
          <text fg={theme.text.feedback.warning.base} wrapMode="word">
            {`Update failed — showing last known details: ${error()}`}
          </text>
        </Show>
        <Show when={detail()?.error}><text fg={theme.text.feedback.error.base} wrapMode="word">{detail()!.error}</text></Show>
        <scrollbox ref={setScroll} maxHeight={maxHeight()} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: false }}>
          <box flexDirection="column" gap={1}>
            <Show when={detail()?.report}>
              <text fg={theme.text.feedback.info.base}><b>Report</b></text>
              <text fg={theme.text.base} wrapMode="word">{detail()!.report}</text>
            </Show>
            <text fg={theme.text.feedback.info.base}><b>Activity log</b></text>
            <Show
              when={(detail()?.log ?? []).length > 0}
              fallback={<text fg={theme.text.muted} wrapMode="word">{detail()?.status === "queued" ? "Waiting for a free slot — no activity yet." : "No activity recorded."}</text>}
            >
              <For each={detail()?.log ?? []}>
                {(entry) => {
                  const style = detailLogStyle(theme, entry)
                  return (
                    <text fg={theme.text.base} wrapMode="word">
                      {entry.at !== undefined ? <span style={{ fg: theme.text.faint }}>{`+${(entry.at! / 1000).toFixed(1)}s `}</span> : ""}
                      <span style={{ fg: style.color, bold: entry.kind === "error" }}>{style.glyph} </span>
                      <span style={{ fg: style.textColor }}>{entry.text}</span>
                    </text>
                  )
                }}
              </For>
            </Show>
          </box>
        </scrollbox>
      </Show>
      <text fg={theme.text.faint}>up/down scroll · esc close</text>
    </box>
  )
}

export default Plugin.define({
  id: "swarmi.tui",
  setup(context) {
    const [settings, setSettings] = context.storage.store("swarmi.ui", {
      initial: { enabled: true },
    })
    const [states, setStates] = createSignal<Record<string, FleetState>>({})
    const rpc = context.client.rpc(SwarmiRpc)
    let lastRaw = ""
    let stateVersion = ""
    let seq = 0
    let applied = 0

    function stateFor(sessionID?: string): FleetState | null {
      if (sessionID === undefined) return null
      const all = states()
      return Object.hasOwn(all, sessionID) ? (all[sessionID] ?? null) : null
    }

    function latestState(): FleetState | null {
      let latest: FleetState | null = null
      let latestAt = -Infinity
      for (const candidate of Object.values(states())) {
        if (!candidate) continue
        const at = candidate.finishedAt ?? candidate.startedAt ?? 0
        if (at >= latestAt) {
          latest = candidate
          latestAt = at
        }
      }
      return latest
    }

    function currentSessionID(): string | undefined {
      try {
        const route = context.ui.router.current()
        if (route.type === "session") return route.sessionID
      } catch {
        // Router may be unavailable while the TUI reloads.
      }
      return undefined
    }

    function slotSessionID(props: any): string | undefined {
      if (typeof props?.sessionID === "string") return props.sessionID
      if (typeof props?.sessionId === "string") return props.sessionId
      return undefined
    }

    function currentState(): FleetState | null {
      const id = currentSessionID()
      return id === undefined ? latestState() : stateFor(id)
    }

    function slotState(props: any): FleetState | null {
      const id = slotSessionID(props)
      return id === undefined ? latestState() : stateFor(id)
    }

    /** Bound every RPC so a hung server plugin cannot stall the UI or the poll loop. */
    async function callWithTimeout<T>(run: () => Promise<T>, ms = 10_000): Promise<T | null> {
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          Promise.resolve().then(run),
          new Promise<null>((resolve) => {
            timeout = setTimeout(() => resolve(null), ms)
            ;(timeout as any)?.unref?.()
          }),
        ])
      } finally {
        if (timeout) clearTimeout(timeout)
      }
    }

    async function refresh() {
      // Requests can overlap (timer + `changed` event); never apply an older response.
      const mine = ++seq
      try {
        const res: any = await callWithTimeout(() =>
          rpc.getStates(stateVersion ? { version: stateVersion } : {}),
        )
        if (!res) return
        if (mine < applied) return
        applied = mine
        const version = typeof res?.version === "string" ? res.version : ""
        if (res?.states === "") {
          if (version) stateVersion = version
          return
        }
        const raw = typeof res?.states === "string" ? res.states : ""
        if (!raw) return
        if (raw === lastRaw) {
          if (version) stateVersion = version
          return
        }
        const parsed = JSON.parse(raw)
        lastRaw = raw
        if (version) stateVersion = version
        setStates(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, FleetState>) : {})
      } catch {
        // The server plugin may be unavailable while it reloads.
      }
    }

    /** Extract the server's error message from an RPC response, falling back to a generic one. */
    function rpcError(res: any, fallback: string): Error {
      const raw = res?.error ?? res?.json?.error?.message ?? res?.json?.error
      const message =
        typeof raw === "string" && raw.trim()
          ? raw
          : raw && typeof raw === "object" && typeof raw.message === "string" && raw.message.trim()
            ? raw.message
            : fallback
      return new Error(message)
    }

    async function loadReviewerDetail(
      reviewerId: string,
      runId: string,
    ): Promise<{ raw: string; detail: ReviewerDetail | null }> {
      const res: any = await callWithTimeout(() => rpc.getReviewer({ reviewerId, runId }), 8000)
      if (!res) throw new Error("request timed out")
      if (typeof res.reviewer !== "string") {
        throw rpcError(res, `getReviewer failed (${res?.status ?? "?"})`)
      }
      const raw = res.reviewer
      let parsed: unknown = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error("getReviewer returned an invalid JSON payload")
      }
      return { raw, detail: parsed && typeof parsed === "object" ? (parsed as ReviewerDetail) : null }
    }

    function openReviewerDetail(reviewerId: string, runId?: string) {
      const current = runId
        ? (Object.values(states()).find((candidate) => candidate?.runId === runId) ?? null)
        : currentState()
      if (!current) {
        context.ui.toast.show({ message: "Swarmi: no review run in this session", variant: "info" })
        return
      }
      const query = reviewerId.trim().toLowerCase()
      const exact = current.agents.find(
        (candidate) => candidate.id.toLowerCase() === query || candidate.id.toLowerCase() === `rv-${query}`,
      )
      const agent = exact ?? current.agents.find((candidate) => String(candidate.name ?? "").toLowerCase() === query)
      if (!agent) {
        context.ui.toast.show({ message: `Swarmi: unknown reviewer "${reviewerId}"`, variant: "error" })
        return
      }
      if (agent.status === "ignore") {
        context.ui.toast.show({
          message: `Swarmi: ${agent.name ?? agent.id} did not run in this review`,
          variant: "info",
        })
        return
      }
      context.ui.dialog.show(() => (
        <ReviewerDetailDialog
          context={context}
          reviewerId={agent.id}
          runId={current.runId}
          load={loadReviewerDetail}
        />
      ))
    }

    // `changed` events are the fast path; polling is adaptive so an idle TUI
    // does not call the RPC every second. While a run is active (or hidden),
    // the delay switches automatically after each refresh.
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    function arm() {
      if (timer) clearTimeout(timer)
      if (stopped) return
      const running =
        currentState()?.status === "running" ||
        Object.values(states()).some((candidate) => candidate?.status === "running")
      const ms = !settings.enabled ? POLL_HIDDEN_MS : running ? POLL_MS : POLL_IDLE_MS
      timer = setTimeout(() => {
        void refresh().finally(arm)
      }, ms)
    }
    void refresh().finally(arm)
    let offChanged: (() => void) | undefined
    try {
      offChanged = rpc.events.on("changed", () => {
        void refresh().finally(arm)
      })
    } catch {
      // Events are a fast path; polling still keeps the strip fresh.
    }
    onCleanup(() => {
      stopped = true
      if (timer) clearTimeout(timer)
      try {
        offChanged?.()
      } catch {}
    })

    async function applyConfigPatch(patch: unknown): Promise<boolean> {
      try {
        const res: any = await callWithTimeout(() => rpc.setConfig({ config: JSON.stringify(patch) }))
        if (!res) throw new Error("request timed out")
        if (typeof res.config !== "string") throw rpcError(res, `setConfig failed (${res?.status ?? "?"})`)
        context.ui.toast.show({ message: "Swarmi: configuration saved", variant: "success" })
        void refresh()
        return true
      } catch (error) {
        context.ui.toast.show({
          message: `Swarmi: save failed — ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
        return false
      }
    }

    async function loadConfigForCommand(): Promise<any | null> {
      try {
        const res: any = await callWithTimeout(() => rpc.getConfig({}))
        if (!res) throw new Error("request timed out")
        if (typeof res.config !== "string") throw rpcError(res, `getConfig failed (${res?.status ?? "?"})`)
        return JSON.parse(res.config)
      } catch (error) {
        context.ui.toast.show({
          message: `Swarmi: config unavailable — ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
        return null
      }
    }

    type MechanicKey = "minApproveRatio" | "parallel" | "timeoutMs" | "defaultModel" | "agent"
    const MECHANIC_ALIASES: Record<string, MechanicKey> = {
      ratio: "minApproveRatio",
      minapproveratio: "minApproveRatio",
      parallel: "parallel",
      timeout: "timeoutMs",
      timeoutms: "timeoutMs",
      "default-model": "defaultModel",
      defaultmodel: "defaultModel",
      agent: "agent",
    }

    async function pickMechanicPatch(key: MechanicKey, cfg: any, raw: string): Promise<unknown | null> {
      if (key === "minApproveRatio") {
        const current = typeof cfg?.minApproveRatio === "number" ? cfg.minApproveRatio : 0.8
        let value: number
        if (raw) {
          value = Number(raw)
          if (!Number.isFinite(value) || value < 0 || value > 1) {
            context.ui.toast.show({ message: "Swarmi: ratio must be a number 0..1", variant: "error" })
            return null
          }
        } else {
          const values = [0.5, 0.6, 0.7, 0.8, 0.9, 1]
          if (!values.includes(current)) values.push(current)
          values.sort((a, b) => a - b)
          const pick = await context.ui.dialog.select<string>({
            title: "Swarmi · approval threshold",
            options: values.map((v) => ({
              title: String(v),
              value: String(v),
              description: `${Math.round(v * 100)}% required (floor of reviewers, min 1; any block fails)${v === current ? " · current" : ""}`,
            })),
          })
          if (!pick) return null
          value = Number(pick)
        }
        return { minApproveRatio: value }
      }
      if (key === "parallel") {
        let value: number
        if (raw) {
          value = Number(raw)
          if (!Number.isInteger(value) || value < 1 || value > 10) {
            context.ui.toast.show({ message: "Swarmi: parallel must be a whole number 1..10", variant: "error" })
            return null
          }
        } else {
          const current = typeof cfg?.parallel === "number" ? cfg.parallel : 4
          const pick = await context.ui.dialog.select<string>({
            title: "Swarmi · parallel reviewers",
            options: Array.from({ length: 10 }, (_, i) => i + 1).map((n) => ({
              title: String(n),
              value: String(n),
              description: n === current ? "current" : `${n} reviewer session${n === 1 ? "" : "s"} at once`,
            })),
          })
          if (!pick) return null
          value = Number(pick)
        }
        return { parallel: value }
      }
      if (key === "timeoutMs") {
        let value: number
        if (raw) {
          value = Number(raw)
          if (!Number.isFinite(value) || value < 1_000 || value > 1_800_000) {
            context.ui.toast.show({ message: "Swarmi: timeout must be milliseconds 1000..1800000", variant: "error" })
            return null
          }
        } else {
          const current = typeof cfg?.timeoutMs === "number" ? cfg.timeoutMs : 300_000
          const currentSeconds = Math.max(0.001, current / 1000)
          const secondsList = [30, 60, 120, 300, 600, 900, 1800]
          if (!secondsList.includes(currentSeconds)) secondsList.push(currentSeconds)
          secondsList.sort((a, b) => a - b)
          const pick = await context.ui.dialog.select<string>({
            title: "Swarmi · reviewer timeout",
            options: secondsList.map((seconds) => ({
              title: seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`,
              value: String(seconds),
              description: `${seconds} seconds per reviewer${Math.round(seconds * 1000) === Math.round(current) ? " · current" : ""}`,
            })),
          })
          if (!pick) return null
          value = Number(pick) * 1000
        }
        return { timeoutMs: Math.round(value) }
      }
      if (key === "defaultModel") {
        const current = cfg?.defaultModel
        const currentValue =
          current?.providerID && current?.id
            ? `${current.providerID}/${current.id}${current.variant ? `#${current.variant}` : ""}`
            : ""
        let value: string
        if (raw) {
          value = raw
        } else {
          const models = (context.data.location.model.list(context.location) ?? []) as any[]
          const options: any[] = [
            {
              title: "calling session's model",
              value: "__none__",
              description: currentValue ? "no default model" : "current",
            },
          ]
          const seen = new Set<string>()
          for (const m of models) {
            if (m?.enabled === false) continue
            const providerID = String(m.providerId ?? m.providerID ?? "")
            const modelID = String(m.modelId ?? m.modelID ?? m.id ?? "")
            if (!providerID || !modelID) continue
            const v = `${providerID}/${modelID}`
            if (seen.has(v)) continue
            seen.add(v)
            options.push({ title: v, value: v, description: m.name })
          }
          if (currentValue && !seen.has(currentValue)) {
            options.push({ title: currentValue, value: currentValue, description: "current" })
          }
          const pick = await context.ui.dialog.select<string>({
            title: "Swarmi · default model",
            options,
            placeholder: "search models…",
          })
          if (!pick) return null
          value = pick
        }
        if (["inherit", "none", "default", "reset"].includes(value.toLowerCase())) value = "__none__"
        return { defaultModel: value === "__none__" ? null : value }
      }
      let value = raw
      if (!value) {
        const prompted = await context.ui.dialog.prompt({
          title: "Swarmi · reviewer session agent",
          description:
            'OpenCode agent hosting reviewer sessions; "explore" is the built-in read-only code explorer. Reviewer roles come from Swarmi prompts; must be an installed agent name; read-only permissions are always applied.',
          placeholder: "explore",
          value: String(cfg?.agent ?? "explore"),
        })
        if (prompted === undefined) return null
        value = prompted
      }
      value = value.trim()
      if (!value) {
        context.ui.toast.show({ message: "Swarmi: agent must be non-empty", variant: "error" })
        return null
      }
      return { agent: value }
    }

    async function configureFromArgs(args: string) {
      // `<reviewer> <value>`: the value is the last token, the reviewer name may contain spaces.
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 0) {
        context.ui.toast.show({
          message:
            "Swarmi: /swarmi-config <reviewer> <provider/model | on | off | inherit> · mechanics: ratio <0..1> | parallel <1..10> | timeout <ms> | default-model <provider/model|inherit> | agent <name>",
          variant: "info",
        })
        return
      }
      const cfg = await loadConfigForCommand()
      if (!cfg) return
      const mechanic = MECHANIC_ALIASES[tokens[0]!.toLowerCase()]
      if (mechanic) {
        const patch = await pickMechanicPatch(mechanic, cfg, tokens.slice(1).join(" ").trim())
        if (patch) await applyConfigPatch(patch)
        return
      }
      const rawValue = tokens.length > 1 ? tokens[tokens.length - 1] : undefined
      const rawName = (rawValue ? tokens.slice(0, -1) : tokens).join(" ")
      if (!rawName) {
        context.ui.toast.show({
          message: "Swarmi: /swarmi-config <reviewer> <provider/model | on | off | inherit>",
          variant: "info",
        })
        return
      }
      const id = resolveReviewerKey(cfg, rawName)
      if (!id) {
        context.ui.toast.show({ message: `Swarmi: unknown reviewer "${rawName}"`, variant: "error" })
        return
      }
      if (!rawValue) {
        context.ui.toast.show({ message: "Swarmi: give a model (provider/model), inherit, or on/off", variant: "info" })
        return
      }
      if (rawValue === "on" || rawValue === "off") {
        await applyConfigPatch({ reviewers: { [id]: { enabled: rawValue === "on" } } })
        return
      }
      if (rawValue === "inherit" || rawValue === "default" || rawValue === "reset") {
        await applyConfigPatch({ reviewers: { [id]: { model: null } } })
        return
      }
      await applyConfigPatch({ reviewers: { [id]: { model: rawValue } } })
    }

    async function configureWithDialog() {
      const cfg = await loadConfigForCommand()
      if (!cfg) return
      const defaultModel = cfg?.defaultModel
      const defaultModelLabel =
        defaultModel?.providerID && defaultModel?.id
          ? `${defaultModel.providerID}/${defaultModel.id}${defaultModel.variant ? `#${defaultModel.variant}` : ""}`
          : "calling session's model"
      const pick = await context.ui.dialog.select<string>({
        title: "Swarmi · settings",
        options: [
          {
            title: "Approval threshold",
            value: "__mech:minApproveRatio",
            description: `${cfg?.minApproveRatio ?? 0.8} · minimum share that must approve (any block fails; missing count against it)`,
          },
          {
            title: "Parallel reviewers",
            value: "__mech:parallel",
            description: `${cfg?.parallel ?? 4} · reviewer sessions at once`,
          },
          {
            title: "Reviewer timeout",
            value: "__mech:timeoutMs",
            description: `${Math.round((cfg?.timeoutMs ?? 300000) / 1000)} s per reviewer`,
          },
          { title: "Default model", value: "__mech:defaultModel", description: defaultModelLabel },
          {
            title: "Reviewer session agent",
            value: "__mech:agent",
            description: `${cfg?.agent ?? "explore"} · OpenCode agent hosting reviewer sessions (explore = read-only code explorer; roles come from Swarmi prompts)`,
          },
          ...Object.entries<any>(cfg?.reviewers ?? {}).map(([id, rc]) => {
            const model = rc?.model
              ? `${rc.model.providerID}/${rc.model.id}${rc.model.variant ? `#${rc.model.variant}` : ""}`
              : "—"
            const flag = rc?.enabled === false ? "disabled" : "enabled"
            const title = `${rc?.name ?? id.replace(/^rv-/, "")}${rc?.custom ? " (custom)" : ""}`
            return { title, value: id, description: `${rc?.title ?? id} · ${flag} · ${model}` }
          }),
        ],
      })
      if (!pick) return
      if (pick.startsWith("__mech:")) {
        const patch = await pickMechanicPatch(pick.slice("__mech:".length) as MechanicKey, cfg, "")
        if (patch) await applyConfigPatch(patch)
        return
      }
      const models = (context.data.location.model.list(context.location) ?? []) as any[]
      const options: any[] = []
      const seen = new Set<string>()
      for (const m of models) {
        if (m?.enabled === false) continue
        const providerID = String(m.providerId ?? m.providerID ?? "")
        const modelID = String(m.modelId ?? m.modelID ?? m.id ?? "")
        if (!providerID || !modelID) continue
        const value = `${providerID}/${modelID}`
        if (seen.has(value)) continue
        seen.add(value)
        options.push({ title: value, value, description: m.name })
      }
      options.push({ title: "default / session model", value: "__inherit__", description: "use Default model, then the calling session's model" })
      options.push({ title: "disable reviewer", value: "__off__" })
      options.push({ title: "enable reviewer", value: "__on__" })
      const configured = cfg?.reviewers?.[pick]?.model
      if (configured?.providerID && configured?.id && configured?.variant) {
        const value = `${configured.providerID}/${configured.id}#${configured.variant}`
        if (!seen.has(value)) {
          seen.add(value)
          options.push({ title: value, value, description: "current variant override" })
        }
      }
      const model = await context.ui.dialog.select<string>({
        title: `Swarmi · model for ${pick}`,
        options,
        placeholder: "search models…",
      })
      if (!model) return
      if (model === "__off__") {
        await applyConfigPatch({ reviewers: { [pick]: { enabled: false } } })
      } else if (model === "__on__") {
        await applyConfigPatch({ reviewers: { [pick]: { enabled: true } } })
      } else if (model === "__inherit__") {
        await applyConfigPatch({ reviewers: { [pick]: { model: null } } })
      } else {
        await applyConfigPatch({ reviewers: { [pick]: { model } } })
      }
    }

    function escapeLensText(text: string): string {
      return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")
    }

    function unescapeLensText(text: string): string {
      let out = ""
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!
        if (ch === "\\" && i + 1 < text.length) {
          const next = text[i + 1]!
          if (next === "n") {
            out += "\n"
            i += 1
            continue
          }
          if (next === "\\") {
            out += "\\"
            i += 1
            continue
          }
        }
        out += ch
      }
      return out
    }

    async function manageAgent(args: string) {
      const words = args.trim().split(/\s+/).filter(Boolean)
      let action = (words[0] ?? "").toLowerCase()
      const rest = action ? words.slice(1).join(" ") : ""
      if (!action) {
        const pick = await context.ui.dialog.select<string>({
          title: "Swarmi · reviewer actions",
          options: [
            { title: "Add a custom reviewer", value: "add", description: "new agent with its own instructions" },
            { title: "Edit a reviewer", value: "edit", description: "display name, title or instructions" },
            { title: "Remove a custom reviewer", value: "remove", description: "delete a custom agent" },
            { title: "Reset a built-in reviewer", value: "reset", description: "restore the shipped definition" },
          ],
        })
        if (!pick) return
        action = pick
      }
      if (!["add", "edit", "remove", "reset"].includes(action)) {
        context.ui.toast.show({
          message: "Swarmi: /swarmi-agent [add | edit <name> | remove <name> | reset <name>]",
          variant: "info",
        })
        return
      }
      const cfg = await loadConfigForCommand()
      if (!cfg) return
      const reviewers = Object.entries<any>(cfg.reviewers ?? {})

      async function pickReviewer(restInput: string): Promise<{ id: string; rc: any } | null> {
        let id = restInput ? resolveReviewerKey(cfg, restInput) : null
        if (!id) {
          if (restInput) {
            context.ui.toast.show({ message: `Swarmi: unknown reviewer "${restInput}"`, variant: "error" })
            return null
          }
          const pick = await context.ui.dialog.select<string>({
            title: "Swarmi · pick a reviewer",
            options: reviewers.map(([rid, r]) => ({
              title: `${r.name ?? rid}${r.custom ? " (custom)" : ""}`,
              value: rid,
              description: `${r.title ?? rid} · ${r.enabled === false ? "disabled" : "enabled"}`,
            })),
          })
          if (!pick) return null
          id = pick
        }
        return { id, rc: cfg.reviewers[id] }
      }

      if (action === "add") {
        const idRaw = await context.ui.dialog.prompt({
          title: "New reviewer · ID",
          description: "Lowercase letters, digits and hyphens (e.g. rv-docs or a11y)",
          placeholder: "rv-docs",
        })
        if (idRaw === undefined) return
        const id = idRaw.trim().toLowerCase()
        if (!isValidCustomId(id)) {
          context.ui.toast.show({
            message:
              "Swarmi: reviewer id must be 2–32 lowercase letters, digits and single hyphens, and not a reserved name",
            variant: "error",
          })
          return
        }
        if (Object.hasOwn(cfg.reviewers ?? {}, id) || resolveReviewerKey(cfg, id) !== null) {
          context.ui.toast.show({
            message: `Swarmi: reviewer id "${id}" is already used or reserved — pick a new id`,
            variant: "error",
          })
          return
        }
        const name = await context.ui.dialog.prompt({
          title: "New reviewer · display name",
          description: "Shown in the sidebar and summaries (optional, defaults to the id without the rv- prefix)",
          placeholder: "docs",
        })
        if (name === undefined) return
        const title = await context.ui.dialog.prompt({
          title: "New reviewer · title",
          description: "Lens heading in prompts and settings (optional)",
          placeholder: "documentation",
        })
        if (title === undefined) return
        const lensRaw = await context.ui.dialog.prompt({
          title: "New reviewer · instructions",
          description: "What should this reviewer check? Use \\n for line breaks and \\\\ for a backslash.",
          placeholder: "Check that docs and examples match the behaviour change.",
        })
        if (lensRaw === undefined) return
        const lens = unescapeLensText(lensRaw.trim())
        if (!lens.trim()) {
          context.ui.toast.show({ message: "Swarmi: instructions are required for a custom reviewer", variant: "error" })
          return
        }
        // createOnly makes the server refuse the save if the id was taken while the prompts were open.
        const effectiveName = (name.trim() || id.replace(/^rv-/, "")).toLowerCase()
        const nameClash =
          Object.hasOwn(cfg.reviewers ?? {}, effectiveName) ||
          Object.entries<any>(cfg.reviewers ?? {}).some(
            ([rid, r]) => rid.toLowerCase() === effectiveName || String(r.name ?? "").toLowerCase() === effectiveName,
          )
        if (nameClash) {
          context.ui.toast.show({
            message: `Swarmi: display name "${effectiveName}" is already used — pick another name`,
            variant: "error",
          })
          return
        }
        const entry: Record<string, unknown> = { createOnly: true, lens }
        if (name.trim()) entry.name = name.trim()
        if (title.trim()) entry.title = title.trim()
        await applyConfigPatch({ reviewers: { [id]: entry } })
        return
      }

      if (action === "edit") {
        const target = await pickReviewer(rest)
        if (!target) return
        const field = await context.ui.dialog.select<string>({
          title: `Swarmi · edit ${target.rc.name ?? target.id}`,
          options: [
            { title: "Instructions (lens)", value: "lens", description: target.rc.lens ?? "" },
            { title: "Display name", value: "name", description: target.rc.name ?? target.id },
            { title: "Title", value: "title", description: target.rc.title ?? "" },
          ],
        })
        if (!field) return
        const current = String(target.rc[field] ?? "")
        const value = await context.ui.dialog.prompt({
          title: `Swarmi · ${field} for ${target.rc.name ?? target.id}`,
          description: field === "lens" ? "Use \\n for line breaks and \\\\ for a backslash." : "Enter the new value.",
          placeholder: field === "lens" ? "What should this reviewer check?" : "",
          value: field === "lens" ? escapeLensText(current) : current,
        })
        if (value === undefined) return
        const next = field === "lens" ? unescapeLensText(value.trim()) : value.trim()
        if (!next) {
          context.ui.toast.show({
            message: target.rc.custom
              ? `Swarmi: ${field} cannot be empty — enter a value, or remove the reviewer with /swarmi-agent remove ${target.id}`
              : `Swarmi: ${field} cannot be empty — use /swarmi-agent reset ${target.id} to restore shipped values`,
            variant: "error",
          })
          return
        }
        // The prompts above can take a while; make sure the reviewer still exists before saving.
        const fresh = await loadConfigForCommand()
        if (!fresh) return
        if (!fresh.reviewers || !Object.hasOwn(fresh.reviewers, target.id)) {
          context.ui.toast.show({ message: `Swarmi: reviewer ${target.id} no longer exists`, variant: "error" })
          return
        }
        await applyConfigPatch({ reviewers: { [target.id]: { updateOnly: true, [field]: next } } })
        return
      }

      if (action === "remove" || action === "reset") {
        const target = await pickReviewer(rest)
        if (!target) return
        if (action === "remove" && !target.rc.custom) {
          context.ui.toast.show({ message: `Swarmi: ${target.id} is a built-in reviewer; use reset instead`, variant: "info" })
          return
        }
        if (action === "reset" && target.rc.custom) {
          context.ui.toast.show({ message: `Swarmi: ${target.id} is a custom reviewer; use remove instead`, variant: "info" })
          return
        }
        const ok = await context.ui.dialog.confirm({
          title: action === "remove" ? `Remove ${target.rc.name ?? target.id}?` : `Reset ${target.rc.name ?? target.id}?`,
          message:
            action === "remove"
              ? "The custom reviewer is removed from the fleet and the core gate."
              : "Name, title, instructions and model return to the shipped definition and the reviewer is enabled again.",
          label: { confirm: action === "remove" ? "Remove" : "Reset", cancel: "Cancel" },
        })
        if (!ok) return
        await applyConfigPatch({ reviewers: { [target.id]: null } })
        return
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "swarmi.strip",
          title: "Swarmi: robot strip (on/off)",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-strip", arguments: true },
          run: async (input) => {
            const arg = (input ?? "").trim().toLowerCase()
            const next = arg === "on" ? true : arg === "off" ? false : !settings.enabled
            await setSettings((draft) => {
              draft.enabled = next
            })
            context.ui.toast.show({
              message: next ? "Swarmi: robot strip on" : "Swarmi: robot strip off",
              variant: "info",
            })
          },
        },
        {
          id: "swarmi.inspect",
          title: "Swarmi: inspect a reviewer (tokens, activity, log)",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-inspect", arguments: true },
          run: async (input) => {
            const arg = (input ?? "").trim()
            if (arg) {
              openReviewerDetail(arg)
              return
            }
            const current = currentState()
            if (!current || current.agents.length === 0) {
              context.ui.toast.show({ message: "Swarmi: no review run in this session", variant: "info" })
              return
            }
            const pick = await context.ui.dialog.select<string>({
              title: "Swarmi · inspect reviewer",
              options: current.agents.map((agent) => ({
                title: agent.name ?? agent.id,
                value: agent.id,
                description:
                  agent.status === "ignore"
                    ? "not run in this review"
                    : `${agent.status}${agent.ms !== undefined ? ` · ${(agent.ms / 1000).toFixed(0)}s` : ""}`,
              })),
            })
            if (pick) openReviewerDetail(pick)
          },
        },
        {
          id: "swarmi.config",
          title: "Swarmi: configure reviewers and run mechanics",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-config", arguments: true },
          run: async (input) => {
            const args = (input ?? "").trim()
            if (args) await configureFromArgs(args)
            else await configureWithDialog()
          },
        },
        {
          id: "swarmi.preset",
          title: "Swarmi: apply a reviewer preset",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-preset", arguments: true },
          run: async (input) => {
            const arg = (input ?? "").trim().toLowerCase()
            let id = arg
            if (!id) {
              // Only the picker needs the preset list; an explicit id goes straight to applyPreset.
              let presets: any[] = []
              try {
                const res: any = await callWithTimeout(() => rpc.listPresets({}))
                if (!res) throw new Error("request timed out")
                if (typeof res.presets !== "string") throw rpcError(res, `listPresets failed (${res?.status ?? "?"})`)
                presets = JSON.parse(res.presets)
              } catch (error) {
                context.ui.toast.show({
                  message: `Swarmi: presets unavailable — ${error instanceof Error ? error.message : String(error)}`,
                  variant: "error",
                })
                return
              }
              const pick = await context.ui.dialog.select<string>({
                title: "Swarmi · preset",
                options: presets.map((p) => ({
                  title: p.name,
                  value: p.id,
                  description: `${p.description} · ${p.reviewers.length} reviewers · core: ${(p.core ?? []).join(", ")}`,
                })),
              })
              if (!pick) return
              id = pick
            }
            try {
              const res: any = await callWithTimeout(() => rpc.applyPreset({ id }))
              if (!res) throw new Error("request timed out")
              if (typeof res.config !== "string") throw rpcError(res, `applyPreset failed (${res?.status ?? "?"})`)
              context.ui.toast.show({ message: `Swarmi: preset "${id}" applied`, variant: "success" })
              void refresh()
            } catch (error) {
              context.ui.toast.show({
                message: `Swarmi: preset "${id}" failed — ${error instanceof Error ? error.message : String(error)}`,
                variant: "error",
              })
            }
          },
        },
        {
          id: "swarmi.agent",
          title: "Swarmi: add or edit a reviewer",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-agent", arguments: true },
          run: async (input) => {
            await manageAgent(input ?? "")
          },
        },
      ],
    }))

    const stopPromptFooter = context.ui.slot({
      append: "prompt.footer.status",
      render: (props: any) => {
        const state = () => slotState(props)
        return (
          <Show when={settings.enabled && state()}>
            <FleetStrip state={state()} onOpen={(agent, runId) => openReviewerDetail(agent.id, runId)} />
          </Show>
        )
      },
    })

    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (props: any) => {
        const state = () => slotState(props)
        return (
          <Show when={settings.enabled && state()}>
            <FleetSidebar state={state()} onOpen={(agent, runId) => openReviewerDetail(agent.id, runId)} />
          </Show>
        )
      },
    })

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      try {
        offChanged?.()
      } catch {}
      stopPromptFooter()
      stopSidebar()
    }
  },
})
