import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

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

/** Deep-merge a config patch over the cached config so the settings page can render immediately. */
function mergePatch(base: any, patch: any): any {
  if (!patch || typeof patch !== "object") return base
  const next = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "reviewers" && value && typeof value === "object") {
      next.reviewers = { ...(base.reviewers ?? {}) }
      for (const [rid, rv] of Object.entries(value as any)) {
        next.reviewers[rid] = { ...(next.reviewers[rid] ?? {}), ...(rv as any) }
      }
    } else {
      next[key] = value
    }
  }
  return next
}

export default plugin.defineWindow((ctx: any) => {
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  const changed = ctx.CreateSignal()

  let state: StateView | null = null
  let stateRaw = ""
  let config: any = null
  let configRaw = ""
  let configError = ""
  let tick = 0
  let pollCount = 0

  /** RpcAsync returns the parsed HTTP body; server RPC responses wrap the method output in `output`. */
  function rpcOutput(res: any): any {
    if (!res || !res.ok) return null
    const json = res.json
    if (json && typeof json === "object" && "output" in json) return json.output
    return json
  }

  async function refreshState(): Promise<boolean> {
    try {
      const res = await Server.RpcAsync("swarmi", "getState", {})
      const out = rpcOutput(res)
      if (out && typeof out.state === "string" && out.state !== stateRaw) {
        stateRaw = out.state
        const parsed = JSON.parse(stateRaw)
        state = parsed && typeof parsed === "object" ? (parsed as StateView) : null
        return true
      }
    } catch {
      // Server plugin may be reloading.
    }
    return false
  }

  async function refreshConfig(): Promise<void> {
    try {
      const res = await Server.RpcAsync("swarmi", "getConfig", {})
      const out = rpcOutput(res)
      if (out && typeof out.config === "string" && out.config !== configRaw) {
        configRaw = out.config
        config = JSON.parse(configRaw)
        changed.Fire()
      }
    } catch {
      // Ignore; settings page shows what it has.
    }
  }

  async function patchConfig(patch: unknown): Promise<void> {
    try {
      const res = await Server.RpcAsync("swarmi", "setConfig", { config: JSON.stringify(patch) })
      const out = rpcOutput(res)
      if (out && typeof out.config === "string") {
        configRaw = out.config
        config = JSON.parse(configRaw)
        configError = ""
      } else {
        configError = res?.error || res?.json?.error?.message || res?.json?.error || `setConfig failed (${res?.status ?? "?"})`
      }
    } catch (error: any) {
      configError = error?.message ?? String(error)
    }
    changed.Fire()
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
      pollCount += 1
      if (pollCount % 10 === 0) await refreshConfig()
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
    return view.Memo("swarmi.settings", `${changed.Version()}`, () => {
      if (!config) {
        return ui.col({ gap: 8, pad: 12 }, [ui.text("Loading Swarmi settings…", { color: "text-weak" })])
      }
      const entries: any[] = Models.List() as any[]
      const modelOptions: any[] = [{ value: "", label: "— inherit / default —" }]
      const seen = new Set<string>()
      for (const m of entries) {
        const value = `${m.providerId}/${m.modelId}`
        if (seen.has(value)) continue
        seen.add(value)
        modelOptions.push({ value, label: value })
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
                  const checked = typeof event?.checked === "boolean" ? event.checked : !(rc.enabled !== false)
                  await patchConfig({ reviewers: { [reviewer.id]: { enabled: checked } } })
                }),
              }),
              ui.text("core", { size: 11, color: "text-faint" }),
              ui.switch({
                key: `swarmi.core.${reviewer.id}`,
                checked: inCore,
                onChange: view.Handler(async () => {
                  const nextCore = new Set(core)
                  if (nextCore.has(reviewer.id)) nextCore.delete(reviewer.id)
                  else nextCore.add(reviewer.id)
                  if (nextCore.size === 0) return
                  await patchConfig({ core: Array.from(nextCore) })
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
