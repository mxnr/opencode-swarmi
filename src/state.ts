export type AgentStatus = "queued" | "working" | "approve" | "block" | "error"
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
