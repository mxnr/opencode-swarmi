/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { REVIEWERS, normalizeReviewerId } from "./reviewers.ts"
import { SwarmiRpc } from "./rpc.ts"

type FleetStatus = "queued" | "working" | "approve" | "block" | "error"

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
const POLL_MS = 900

const SHORT: Record<string, string> = {
  "rv-correctness": "correct",
  "rv-security": "security",
  "rv-adversary": "adversary",
  "rv-tests": "tests",
  "rv-concurrency": "async",
  "rv-api-compat": "api",
  "rv-errors": "errors",
  "rv-perf": "perf",
  "rv-simplicity": "simple",
  "rv-integration": "integr",
}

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
function FleetStrip(props: { state: FleetState | null }) {
  const ctx = usePlugin()
  const agents = createMemo(() => props.state?.agents ?? [])
  const working = createMemo(() => agents().some((a) => a.status === "working"))
  const frame = useSpinner(working)

  return (
    <Show when={agents().length > 0}>
      <text>
        <span style={{ fg: ctx.theme.text.faint }}>swarm </span>
        <For each={agents()}>
          {(agent) => (
            <>
              <span>🤖</span>
              <span
                style={{
                  fg: colorOf(ctx.theme, agent.status),
                  bold: agent.status === "approve" || agent.status === "block",
                }}
              >
                {glyphOf(agent.status, frame())}
              </span>
            </>
          )}
        </For>
      </text>
    </Show>
  )
}

/**
 * Sidebar section (session sidebar where context / usage live):
 * header + one row per reviewer: robot, status glyph, short name.
 */
function FleetSidebar(props: { state: FleetState | null }) {
  const ctx = usePlugin()
  const agents = createMemo(() => props.state?.agents ?? [])
  const working = createMemo(() => agents().some((a) => a.status === "working"))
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
          </span>
        </text>
        <For each={agents()}>
          {(agent) => (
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
              <span style={{ fg: ctx.theme.text.base }}> {SHORT[agent.id] ?? agent.name ?? agent.id}</span>
              <Show when={agent.ms !== undefined}>
                <span style={{ fg: ctx.theme.text.faint }}> {(agent.ms! / 1000).toFixed(0)}s</span>
              </Show>
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "swarmi.tui",
  setup(context) {
    const [settings, setSettings] = context.storage.store("swarmi.ui", {
      initial: { enabled: true },
    })
    const [state, setState] = createSignal<FleetState | null>(null)
    const rpc = context.client.rpc(SwarmiRpc)
    let lastRaw = ""

    async function refresh() {
      try {
        const res: any = await rpc.getState({})
        const raw = typeof res?.state === "string" ? res.state : JSON.stringify(res?.state ?? null)
        if (raw === lastRaw) return
        lastRaw = raw
        const parsed = JSON.parse(raw)
        setState(parsed && typeof parsed === "object" ? (parsed as FleetState) : null)
      } catch {
        // The server plugin may be unavailable while it reloads.
      }
    }

    void refresh()
    const poll = setInterval(() => void refresh(), POLL_MS)
    let offChanged: (() => void) | undefined
    try {
      offChanged = rpc.events.on("changed", () => {
        void refresh()
      })
    } catch {
      // Events are a fast path; polling still keeps the strip fresh.
    }
    onCleanup(() => {
      clearInterval(poll)
      try {
        offChanged?.()
      } catch {}
    })

    async function applyConfigPatch(patch: unknown): Promise<boolean> {
      try {
        await rpc.setConfig({ config: JSON.stringify(patch) })
        context.ui.toast.show({ message: "Swarmi: конфігурацію збережено", variant: "success" })
        return true
      } catch (error) {
        context.ui.toast.show({
          message: `Swarmi: не вдалося зберегти — ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
        return false
      }
    }

    async function configureFromArgs(args: string) {
      const [rawName, rawValue] = args.trim().split(/\s+/)
      if (!rawName) {
        context.ui.toast.show({
          message: "Swarmi: /swarmi-config <рев'юер> <provider/model | on | off>",
          variant: "info",
        })
        return
      }
      const id = normalizeReviewerId(rawName)
      if (!id) {
        context.ui.toast.show({ message: `Swarmi: невідомий рев'юер «${rawName}»`, variant: "error" })
        return
      }
      if (!rawValue) {
        context.ui.toast.show({ message: "Swarmi: вкажи модель (provider/model) або on/off", variant: "info" })
        return
      }
      if (rawValue === "on" || rawValue === "off") {
        await applyConfigPatch({ reviewers: { [id]: { enabled: rawValue === "on" } } })
        return
      }
      await applyConfigPatch({ reviewers: { [id]: { model: rawValue } } })
    }

    async function configureWithDialog() {
      let cfg: any
      try {
        const res: any = await rpc.getConfig({})
        cfg = JSON.parse(res.config)
      } catch (error) {
        context.ui.toast.show({
          message: `Swarmi: конфіг недоступний — ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
        return
      }
      const pick = await context.ui.dialog.select<string>({
        title: "Swarmi · рев'юер",
        options: REVIEWERS.map((r) => {
          const rc = cfg?.reviewers?.[r.id]
          const model = rc?.model ? `${rc.model.providerID}/${rc.model.id}` : "—"
          const flag = rc?.enabled === false ? "вимкнено" : "увімкнено"
          return { title: r.id.replace(/^rv-/, ""), value: r.id, description: `${r.title} · ${flag} · ${model}` }
        }),
      })
      if (!pick) return
      const models = (context.data.location.model.list(context.location) ?? []) as any[]
      const options: any[] = []
      const seen = new Set<string>()
      for (const m of models) {
        if (m?.enabled === false) continue
        const providerID = String(m.providerID ?? "")
        const modelID = String(m.modelID ?? m.id ?? "")
        if (!providerID || !modelID) continue
        const value = `${providerID}/${modelID}`
        if (seen.has(value)) continue
        seen.add(value)
        options.push({ title: value, value, description: m.name })
      }
      options.push({ title: "вимкнути рев'юера", value: "__off__" })
      options.push({ title: "увімкнути рев'юера", value: "__on__" })
      const model = await context.ui.dialog.select<string>({
        title: `Swarmi · модель для ${pick}`,
        options,
        placeholder: "пошук моделі…",
      })
      if (!model) return
      if (model === "__off__") {
        await applyConfigPatch({ reviewers: { [pick]: { enabled: false } } })
      } else if (model === "__on__") {
        await applyConfigPatch({ reviewers: { [pick]: { enabled: true } } })
      } else {
        await applyConfigPatch({ reviewers: { [pick]: { model } } })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "swarmi.strip",
          title: "Swarmi: стрічка роботів (on/off)",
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
              message: next ? "Swarmi: стрічку роботів увімкнено" : "Swarmi: стрічку роботів вимкнено",
              variant: "info",
            })
          },
        },
        {
          id: "swarmi.config",
          title: "Swarmi: налаштувати моделі рев'юерів",
          group: "Swarmi",
          palette: true,
          slash: { name: "swarmi-config", arguments: true },
          run: async (input) => {
            const args = (input ?? "").trim()
            if (args) await configureFromArgs(args)
            else await configureWithDialog()
          },
        },
      ],
    }))

    const stopPromptFooter = context.ui.slot({
      append: "prompt.footer.status",
      render: () => (
        <Show when={settings.enabled}>
          <FleetStrip state={state()} />
        </Show>
      ),
    })

    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <Show when={settings.enabled}>
          <FleetSidebar state={state()} />
        </Show>
      ),
    })

    return () => {
      clearInterval(poll)
      try {
        offChanged?.()
      } catch {}
      stopPromptFooter()
      stopSidebar()
    }
  },
})
