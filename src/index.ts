import { Plugin } from "@opencode/plugin"
import { applyConfigPatch, loadConfig, loadOverlay, saveOverlay } from "./config.ts"
import { buildPresetOverlay, listPresets } from "./presets.ts"
import { SwarmiEngine } from "./engine.ts"
import { SwarmiRpc } from "./rpc.ts"
import { buildOrchestratorPrompt } from "./workflow.ts"

const REVIEW_TOOL_INPUT = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: ["core", "full", "only"],
      description: 'Which reviewers to run: "core" (the configured core gate), "full" (all enabled reviewers), or "only" (list of reviewer ids or names).',
    },
    only: {
      type: "array",
      items: { type: "string" },
      description: 'Reviewer ids for mode "only" (rv-correctness, rv-tests, …; short names like "tests" work too).',
    },
    focus: {
      type: "string",
      description: "Optional extra focus hint appended to every reviewer prompt.",
    },
  },
  required: ["mode"],
  additionalProperties: false,
} as const

export default Plugin.define({
  id: "swarmi",
  async setup(ctx) {
    const engine = new SwarmiEngine(ctx)
    await engine.init()

    let version = 0
    let emitChanged: (() => Promise<void>) | undefined
    engine.onChange(() => {
      version += 1
      const emit = emitChanged
      if (emit) void emit().catch(() => {})
    })

    let rpcRegistration: { events: { emit: (name: "changed", data: { version: number }) => Promise<void> }; dispose: () => Promise<void> } | undefined
    emitChanged = async () => {
      await rpcRegistration?.events.emit("changed", { version })
    }

    // Config updates are serialized: read-modify-write must not interleave or a
    // quick second toggle would overwrite the first one. Only the overlay delta
    // is persisted, so plugin `options` keep applying to keys the UI never touched.
    let configQueue: Promise<void> = Promise.resolve()
    function enqueueConfig<T>(work: () => Promise<T>): Promise<T> {
      const task = configQueue.then(work, work)
      configQueue = task.then(
        () => undefined,
        () => undefined,
      )
      return task
    }
    function updateConfig(rawConfig: string): Promise<{ config: string }> {
      return enqueueConfig(async () => ({ config: JSON.stringify(await applyConfigPatch(ctx, rawConfig)) }))
    }
    function applyPresetById(id: string): Promise<{ config: string }> {
      return enqueueConfig(async () => {
        const overlay = buildPresetOverlay(await loadOverlay(ctx), id)
        await saveOverlay(ctx, overlay)
        return { config: JSON.stringify(await loadConfig(ctx)) }
      })
    }

    rpcRegistration = (await ctx.rpc.register(SwarmiRpc, {
      getState: async (input) => ({ state: JSON.stringify(engine.getState(input?.sessionID)) }),
      getStates: async (input) => {
        const version = engine.getStatesVersion()
        if (typeof input?.version === "string" && input.version === version) return { states: "", version }
        return { states: JSON.stringify(engine.getStates()), version }
      },
      getReviewer: async (input) => ({
        reviewer: JSON.stringify(await engine.getReviewer(input?.runId, input?.reviewerId)),
      }),
      getConfig: async () => ({ config: JSON.stringify(await loadConfig(ctx)) }),
      listPresets: async () => ({ presets: JSON.stringify(listPresets()) }),
      applyPreset: async (input) => applyPresetById(input.id),
      setConfig: async (input) => updateConfig(input.config),
      review: async (input) => {
        const outcome = await engine.review({
          mode: input.mode as any,
          only: input.only,
          sessionID: input.sessionID,
          focus: input.focus,
          directory: input.directory,
        })
        return { summary: outcome.summary, state: JSON.stringify(outcome.state) }
      },
    })) as any

    let commandRegistration: { dispose: () => Promise<void> } | undefined
    let toolRegistration: { dispose: () => Promise<void> } | undefined
    try {
      commandRegistration = await ctx.command.transform((editor) => {
        editor.add({
          name: "swarmi",
          description: "Run a task through the Swarmi reviewer fleet loop",
          execute: async ({ sessionID, prompt, delivery }) => {
            const config = await loadConfig(ctx)
            const text = buildOrchestratorPrompt(prompt.text ?? "", config)
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text,
              delivery,
            })
          },
        })
      })

      toolRegistration = await ctx.tool.transform((editor) => {
        editor.add({
          name: "swarmi_review",
          description:
            'Run the Swarmi reviewer fleet on the current uncommitted changes (staged + unstaged vs HEAD, plus untracked files). mode="core" runs the configured core gate, mode="full" runs all enabled reviewers (built-in and custom), mode="only" reruns the reviewer ids or names from the previous FAILED line. Returns a verdict table and the BLOCK findings.',
          input: REVIEW_TOOL_INPUT as any,
          execute: async (input: any, toolContext: any) => {
            const outcome = await engine.review({
              mode: input?.mode,
              only: Array.isArray(input?.only) ? input.only : undefined,
              focus: typeof input?.focus === "string" ? input.focus : undefined,
              sessionID: toolContext?.sessionID,
            })
            return {
              content: outcome.summary,
              metadata: {
                runId: outcome.state.runId,
                passed: outcome.state.passed === true,
                approve: outcome.state.approve,
                block: outcome.state.block,
                missing: outcome.state.missing,
                failed: outcome.state.failed,
              },
            }
          },
        })
      })
    } catch (error) {
      // Do not leave a half-registered plugin (RPC contract, commands or tools) behind.
      try {
        await toolRegistration?.dispose()
      } catch {}
      try {
        await commandRegistration?.dispose()
      } catch {}
      try {
        await rpcRegistration?.dispose()
      } catch {}
      try {
        await engine.dispose()
      } catch {}
      throw error
    }

    return async () => {
      // Stop reviewers first so an in-flight run does not keep spawning sessions
      // after the plugin is reloaded or disabled.
      try {
        await engine.dispose()
      } catch {}
      try {
        await commandRegistration?.dispose()
      } catch {}
      try {
        await toolRegistration?.dispose()
      } catch {}
      try {
        await rpcRegistration?.dispose()
      } catch {}
    }
  },
})
