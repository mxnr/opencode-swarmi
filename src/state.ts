export type AgentStatus = "queued" | "working" | "approve" | "block" | "error" | "ignore"
export type RunMode = "core" | "full" | "only"
export type RunStatus = "running" | "passed" | "failed"

export interface AgentState {
  id: string
  name: string
  status: AgentStatus
  ms?: number
  sessionID?: string
  error?: string
}

export interface RunState {
  runId: string
  mode: RunMode
  sessionID?: string
  status: RunStatus
  startedAt: number
  finishedAt?: number
  total: number
  approve: number
  block: number
  missing: number
  passed?: boolean
  failed: string[]
  agents: AgentState[]
}

export const STATE_KEY = "swarmi.state"

export interface FleetReviewer {
  name?: string
  enabled?: boolean
}

/**
 * Append every enabled reviewer that did not take part in this run as an
 * `ignore` agent, so the UIs always show the whole fleet. Existing agents keep
 * their status and the run's counts (`total`, `approve`, `block`, `missing`)
 * are left untouched.
 */
export function withIgnoredAgents(
  state: RunState,
  reviewers: Record<string, FleetReviewer> | null | undefined,
): RunState {
  if (!reviewers) return state
  const seen = new Set(state.agents.map((agent) => agent.id))
  const ignored: AgentState[] = []
  for (const [id, reviewer] of Object.entries(reviewers)) {
    if (reviewer?.enabled === false || seen.has(id)) continue
    ignored.push({ id, name: reviewer?.name ?? id, status: "ignore" })
  }
  if (ignored.length === 0) return state
  return { ...state, agents: [...state.agents, ...ignored] }
}
