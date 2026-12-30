/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { resolveReviewerKey } from "./config.ts"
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
              <span style={{ fg: ctx.theme.text.base }}> {agent.name ?? agent.id}</span>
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
    let seq = 0
    let applied = 0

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
        const res: any = await callWithTimeout(() => rpc.getState({}))
        if (!res) return
        if (mine < applied) return
        applied = mine
        const raw = typeof res?.state === "string" ? res.state : JSON.stringify(res?.state ?? null)
        if (raw === lastRaw) return
        const parsed = JSON.parse(raw)
        lastRaw = raw
        setState(parsed && typeof parsed === "object" ? (parsed as FleetState) : null)
      } catch {
        // The server plugin may be unavailable while it reloads.
      }
    }

    // `changed` events are the fast path; polling is adaptive so an idle TUI
    // does not call the RPC every second. While a run is active (or hidden),
    // the delay switches automatically after each refresh.
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    function arm() {
      if (timer) clearTimeout(timer)
      if (stopped) return
      const running = state()?.status === "running"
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
        context.ui.toast.show({ message: "Swarmi: configuration saved", variant: "success" })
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
        return JSON.parse(res.config)
      } catch (error) {
        context.ui.toast.show({
          message: `Swarmi: config unavailable — ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
        return null
      }
    }

    async function configureFromArgs(args: string) {
      // `<reviewer> <value>`: the value is the last token, the reviewer name may contain spaces.
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      const rawValue = tokens.length > 1 ? tokens[tokens.length - 1] : undefined
      const rawName = (rawValue ? tokens.slice(0, -1) : tokens).join(" ")
      if (!rawName) {
        context.ui.toast.show({
          message: "Swarmi: /swarmi-config <reviewer> <provider/model | on | off | inherit>",
          variant: "info",
        })
        return
      }
      const cfg = await loadConfigForCommand()
      if (!cfg) return
      const id = resolveReviewerKey(cfg, rawName)
      if (!id) {
        context.ui.toast.show({ message: `Swarmi: unknown reviewer "${rawName}"`, variant: "error" })
        return
      }
      if (!rawValue) {
        context.ui.toast.show({ message: "Swarmi: give a model (provider/model) or on/off", variant: "info" })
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
      const pick = await context.ui.dialog.select<string>({
        title: "Swarmi · reviewer",
        options: Object.entries<any>(cfg?.reviewers ?? {}).map(([id, rc]) => {
          const model = rc?.model
            ? `${rc.model.providerID}/${rc.model.id}${rc.model.variant ? `#${rc.model.variant}` : ""}`
            : "—"
          const flag = rc?.enabled === false ? "disabled" : "enabled"
          const title = `${rc?.name ?? id.replace(/^rv-/, "")}${rc?.custom ? " (custom)" : ""}`
          return { title, value: id, description: `${rc?.title ?? id} · ${flag} · ${model}` }
        }),
      })
      if (!pick) return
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
      options.push({ title: "inherit / default model", value: "__inherit__", description: "use defaultModel or the session's model" })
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
          id: "swarmi.config",
          title: "Swarmi: configure reviewer models",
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
              context.ui.toast.show({ message: `Swarmi: preset "${id}" applied`, variant: "success" })
            } catch (error) {
              context.ui.toast.show({
                message: `Swarmi: preset "${id}" failed — ${error instanceof Error ? error.message : String(error)}`,
                variant: "error",
              })
            }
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
