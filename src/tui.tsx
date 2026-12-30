/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { isValidCustomId, resolveReviewerKey } from "./config.ts"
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
