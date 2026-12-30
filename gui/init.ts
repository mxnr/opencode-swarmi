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

interface ReviewerSettings {
  id: string
  name: string
  title: string
}

const REVIEWERS: ReviewerSettings[] = [
  { id: "rv-correctness", name: "correctness", title: "correctness and regressions" },
  { id: "rv-security", name: "security", title: "security" },
  { id: "rv-adversary", name: "adversary", title: "adversarial red team" },
  { id: "rv-tests", name: "tests", title: "tests and coverage gaps" },
  { id: "rv-concurrency", name: "concurrency", title: "async, concurrency and lifecycle" },
  { id: "rv-api-compat", name: "api-compat", title: "contracts and backward compatibility" },
  { id: "rv-errors", name: "errors", title: "error handling and resource safety" },
  { id: "rv-perf", name: "perf", title: "performance" },
  { id: "rv-simplicity", name: "simplicity", title: "simplicity and maintainability" },
  { id: "rv-integration", name: "integration", title: "cross-cutting integration and drift" },
]

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

const GLYPH: Record<string, string> = {
  approve: "✔",
  block: "✖",
  error: "⚠",
  queued: "○",
}

const COLOR: Record<string, string> = {
  approve: "status-success",
  block: "status-danger",
  error: "status-warning",
  working: "status-info",
  queued: "text-faint",
}

const BADGE: Record<string, string> = {
  passed: "success",
  failed: "danger",
  running: "accent",
}

export default plugin.defineWindow((ctx: any) => {
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  // `changed` drives the live panel (and its spinner animation); `configChanged`
  // drives the settings page so progress ticks do not rebuild the settings rows.
  const changed = ctx.CreateSignal()
  const configChanged = ctx.CreateSignal()

  let state: StateView | null = null
  let stateRaw = ""
  let config: any = null
  let configRaw = ""
  let configError = ""
  let tick = 0
  let lastConfigPoll = 0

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
      const res = await rpcWithTimeout("getState", {})
      const out = rpcOutput(res)
      if (out && typeof out.state === "string" && out.state !== stateRaw) {
        const parsed = JSON.parse(out.state)
        stateRaw = out.state
        state = parsed && typeof parsed === "object" ? (parsed as StateView) : null
        return true
      }
    } catch {
      // Server plugin may be reloading.
    }
    return false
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
        } else {
          configError = res?.error || res?.json?.error?.message || res?.json?.error || `setConfig failed (${res?.status ?? "?"})`
        }
      } catch (error: any) {
        configError = error?.message ?? String(error)
      }
      configChanged.Fire()
    })
  }

  task.spawn(async () => {
    await refreshState()
    await refreshConfig()
    changed.Fire()
    while (!task.signal.aborted) {
      const before = stateRaw
      await refreshState()
      const running = state?.status === "running"
      if (running) tick = (tick + 1) % SPIN.length
      if (Date.now() - lastConfigPoll > 10_000) await refreshConfig()
      if (running || before !== stateRaw) changed.Fire()
      await task.wait(running ? 0.14 : 0.9)
    }
  })

  function panel(view: any): any {
    return view.Memo("swarmi.panel", `${changed.Version()}`, () => {
      if (!state) {
        return ui.col({ gap: 8, pad: 12, w: "full" }, [
          ui.row({ gap: 6, align: "center" }, [
            ui.text("SWARMI", { weight: "bold", color: "text-strong" }),
            ui.text("reviewer fleet", { size: 12, color: "text-weak" }),
          ]),
          ui.text("No review run yet.", { color: "text-weak" }),
          ui.text("Run /swarmi <task> in a session, or let the agent call the swarmi_review tool.", {
            color: "text-faint",
            size: 12,
            wrap: true,
          }),
        ])
      }

      const nodes: any[] = []
      const st = state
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
      for (const agent of st.agents ?? []) {
        const working = agent.status === "working"
        const glyph = working ? SPIN[tick % SPIN.length] : GLYPH[agent.status] ?? "○"
        const strong = agent.status === "approve" || agent.status === "block"
        nodes.push(
          ui.frame(
            {
              direction: "row",
              w: "full",
              px: 10,
              py: 6,
              gap: 8,
              align: "center",
              fill: "surface-1",
              radius: 8,
            },
            [
              ui.text("🤖", { size: 14 }),
              ui.text(glyph, {
                size: 13,
                weight: strong ? "bold" : "regular",
                color: (COLOR[agent.status] ?? "text-weak") as any,
              }),
              ui.text(agent.name ?? agent.id, { size: 13, color: "text-base", grow: 1 }),
              ...(agent.ms !== undefined
                ? [ui.text(`${(agent.ms / 1000).toFixed(0)}s`, { size: 11, color: "text-faint", mono: true })]
                : []),
            ],
          ) as any,
        )
      }
      return ui.col({ gap: 8, pad: 12, w: "full" }, nodes)
    })
  }

  function settings(view: any): any {
    return view.Memo("swarmi.settings", `${configChanged.Version()}`, () => {
      if (!config) {
        const loading: any[] = [ui.text("Loading Swarmi settings…", { color: "text-weak" })]
        if (configError) loading.push(ui.text(configError, { color: "status-danger", size: 12, wrap: true }))
        return ui.col({ gap: 8, pad: 12 }, loading)
      }
      const entries: any[] = (Models.List() as any[]) ?? []
      const modelOptions: any[] = [{ value: "", label: "— inherit / default —" }]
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
      // Keep variant-qualified values selectable: Models.List() only lists base model ids.
      for (const rc of Object.values<any>(config.reviewers ?? {})) {
        const model = rc?.model
        if (!model?.providerID || !model?.id || !model?.variant) continue
        const value = `${model.providerID}/${model.id}#${model.variant}`
        if (seen.has(value)) continue
        seen.add(value)
        modelOptions.push({ value, label: `${model.providerID}/${model.id} (${model.variant})` })
      }
      const core: string[] = Array.isArray(config.core) ? config.core : []
      const rows: any[] = []
      rows.push(
        ui.text("Reviewer fleet", { weight: "semibold", color: "text-strong" }),
      )
      rows.push(
        ui.text(
          "Pick the model each reviewer runs on and switch a reviewer off if you do not want it in the full gate. The core gate is the fast first pass.",
          { color: "text-weak", size: 12, wrap: true },
        ),
      )
      if (configError) rows.push(ui.text(`Save failed: ${configError}`, { color: "status-danger", size: 12, wrap: true }))
      for (const reviewer of REVIEWERS) {
        const rc = config.reviewers?.[reviewer.id] ?? { enabled: true, model: null }
        const current = rc.model ? `${rc.model.providerID}/${rc.model.id}${rc.model.variant ? `#${rc.model.variant}` : ""}` : ""
        const inCore = core.includes(reviewer.id)
        rows.push(
          ui.settingsRow(
            {
              key: `swarmi.row.${reviewer.id}`,
              title: reviewer.name,
              description: reviewer.title,
            },
            ui.row({ gap: 10, align: "center" }, [
              ui.select({
                key: `swarmi.model.${reviewer.id}`,
                value: current,
                options: modelOptions,
                w: 230,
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
            ]),
          ),
        )
      }
      return ui.col({ gap: 10, pad: 12, w: "full" }, rows)
    }) as any
  }

  ctx.AddPanel({
    id: "swarmi",
    title: "Swarmi",
    description: "Reviewer fleet status",
    icon: "swarmi:robot",
    order: 20,
    width: 340,
    mobile: { title: "Swarmi", order: 20, kind: "tab" },
    render: (view: any) => panel(view),
  })

  ctx.AddSettingsPage({
    id: "swarmi",
    title: "Swarmi",
    description: "Reviewer models, core gate and enabled reviewers",
    icon: "swarmi:robot",
    render: (view: any) => settings(view),
  })
})
