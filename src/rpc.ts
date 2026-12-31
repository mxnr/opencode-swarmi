import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const

const textOut = (key: string) =>
  ({
    type: "object",
    properties: { [key]: { type: "string" } },
    required: [key],
    additionalProperties: false,
  }) as const

/**
 * RPC contract shared by the server part, the TUI part and the Desktop GUI part.
 * All stateful payloads travel as JSON strings so the contract stays a tiny JSON
 * Schema and can grow without changing the schema.
 */
export const SwarmiRpc = Rpc.define({
  id: "swarmi",
  methods: {
    getState: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: textOut("state"),
    },
    getStates: {
      input: {
        type: "object",
        properties: { version: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { states: { type: "string" }, version: { type: "string" } },
        required: ["states", "version"],
        additionalProperties: false,
      },
    },
    getReviewer: {
      input: {
        type: "object",
        properties: { runId: { type: "string" }, reviewerId: { type: "string" } },
        required: ["reviewerId"],
        additionalProperties: false,
      },
      output: textOut("reviewer"),
    },
    getConfig: { input: empty, output: textOut("config") },
    listPresets: { input: empty, output: textOut("presets") },
    applyPreset: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: textOut("config"),
    },
    setConfig: {
      input: {
        type: "object",
        properties: { config: { type: "string" } },
        required: ["config"],
        additionalProperties: false,
      },
      output: textOut("config"),
    },
    review: {
      input: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["core", "full", "only"] },
          only: { type: "array", items: { type: "string" } },
          sessionID: { type: "string" },
          focus: { type: "string" },
          directory: { type: "string" },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { summary: { type: "string" }, state: { type: "string" } },
        required: ["summary", "state"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { version: { type: "number" } },
        required: ["version"],
        additionalProperties: false,
      },
    },
  },
})
