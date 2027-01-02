import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import type { Connection, Message, Settings } from "./chat"
import type { Project } from "./projects"
import { backgroundRuns } from "./background-runs"

export type WorkspaceMode = "read_only" | "ask" | "workspace_write"
export type TerminalMode = "off" | "ask" | "allow_safe"
export type WebMode = "off" | "ask" | "allow"
export type DecisionKind = "allow_once" | "allow_task" | "remember_scope" | "deny" | "cancel_task"
export type AgentPhase =
  | "idle"
  | "planning"
  | "discovering"
  | "reading"
  | "executing"
  | "reviewing"
  | "verifying"
  | "awaiting_approval"
  | "evaluating"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"

export type AgentOutcome =
  | "completed"
  | "partial"
  | "awaiting_approval"
  | "unable_to_complete"
  | "cancelled"
  | "reverted"

export type AgentEventGroup =
  | "explore"
  | "read"
  | "edit"
  | "verify"
  | "search"
  | "approval"
  | "recovery"

export type AgentEvent = {
  seq: number
  at: number
  kind: "step" | "tool" | "approval" | "retry" | "terminal" | "web" | "info" | "error"
  group?: AgentEventGroup
  audience?: "consumer" | "diagnostic"
  label: string
  detail?: string
  tool?: string | null
  filePath?: string | null
  status: "running" | "done" | "waiting" | "denied" | "error"
  meta?: Record<string, any>
}

export type AgentChange = {
  id: string
  taskId: string | null
  kind: "edit_file" | "create_file" | "create_directory"
  path: string
  original: string
  updated: string
  added: number
  removed: number
  summary: string
  createdPaths: string[]
  verified?: boolean
  status: "applied" | "reverted" | "conflict"
  conflictReason: string
  appliedAt: number
  revertedAt: number | null
  canUndo: boolean
}

export type AgentCitation = {
  source?: string
  publishedAt?: string
  cited?: boolean
  requestedBy?: "model" | "app" | "user"
  query?: string
  id: number
  title: string
  url: string
  domain: string
  snippet: string
  fetchedAt: string
}

export type TerminalRecord = {
  seq: number
  command: string
  cwd: string
  exitCode: number
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  output: string
  truncated: boolean
}

export type PendingApproval = {
  id: string
  kind: "file_change" | "terminal_command" | "web_request" | "remote_consent"
  tool: string
  scope: string
  allowTaskOption: boolean
  allowRememberOption: boolean
  expiresAt: number
  preview: Record<string, any>
}

export type RequestTokenEntry = {
  turn: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  reasoningTokensEstimated: number
  answerTokensEstimated: number
  isRetry: boolean
  finishReason: string | null
  exact: boolean
  ttftMs: number | null
  durationMs: number
}

export type AgentBudgetSnapshot = {
  contextLimit: number
  replyLimit: number
  currentOccupancy: number
  peakOccupancy?: number
  remainingContext: number
  occupancyExact: boolean
  breakdown: {
    system: number
    history: number
    tools: number
    workspaceExcerpts?: number
    toolResults?: number
    retryOverhead?: number
    reasoning: number
    answer: number
    cachedTokens?: number
  }
  cumulative: {
    promptTokens: number
    completionTokens: number
    cachedTokens?: number
    reasoningTokensEstimated: number
    retryOverheadTokens?: number
    totalTokens: number
    requests: number
    exact: boolean
    measuredRequests: number
  }
  requests?: RequestTokenEntry[]
  compactions: number
}

export type LedgerEntry = {
  taskId: string
  opId: string
  action: string
  filePath: string | null
  validatedArgs: Record<string, unknown>
  fileRevision: string | null
  authState: string
  execState: string
  verifyState: string
  resultSummary: string
  failureCategory: string | null
  failureReason: string
  startedAt: number
  finishedAt: number | null
  durationMs: number
  undoAvailable: boolean
}

export type DiagnosticEntry = {
  seq: number
  at: number
  category: string
  tool?: string | null
  filePath?: string | null
  finishReason?: string | null
  source?: string | null
  reason?: string
  payload?: string
}

export type AgentPermissions = {
  generation: number
  workspaceMode: WorkspaceMode
  terminalMode: TerminalMode
  webMode: WebMode
  remoteConsentDestinations: string[]
}

export type AgentFileSummary = {
  path: string
  kind: AgentChange["kind"]
  added: number
  removed: number
  editCount: number
  verified: boolean
  status: "verified" | "applied" | "reverted" | "conflict"
  opId?: string
}

export type AgentPlanItem = {
  id: string
  content: string
  status: "pending" | "in_progress" | "completed"
}

export type AgentTaskSnapshot = {
  id: string | null
  state: AgentPhase
  outcome?: AgentOutcome | null
  goal?: string
  adapterMode?: string
  model?: string
  provider?: string
  sampling?: { temperature: number; topP?: number; topK?: number; reason?: string } | null
  startedAt?: number
  finishedAt?: number | null
  activeMs?: number
  thinkingMs?: number
  steps?: number
  usedTools?: boolean
  mode?: "workspace" | "chat"
  events: AgentEvent[]
  reasoning?: string
  liveAnswer?: string
  finalResponse?: string
  error?: string
  errorSource?: string
  failureCategory?: string
  pauseReason?: string
  pendingApproval?: PendingApproval | null
  changes: AgentChange[]
  fileSummaries?: AgentFileSummary[]
  plan?: AgentPlanItem[]
  allChanges?: AgentChange[]
  citations?: AgentCitation[]
  terminalHistory?: TerminalRecord[]
  budget?: AgentBudgetSnapshot
  permissions: AgentPermissions
  ledger?: LedgerEntry[]
  diagnostics?: DiagnosticEntry[]
  verification?: {
    filesRead: string[]
    filesModified: string[]
    filesFailed?: string[]
    filesRejected?: string[]
    filesReverted?: string[]
    commandsRun: number
    commandsPassed: number
    commandsFailed?: number
    sourcesRetrieved: number
    invalidAttempts?: number
    recoveryAttempts?: number
  }
}

export type CapabilityLevel = "verified" | "limited" | "unverified" | "unsupported"

export type CapabilityInfo = {
  key: string
  status: "recommended" | "limited" | "unverified" | "unsupported"
  adapterMode: string
  family: string
  paramsB: number | null
  sampling?: { temperature: number; topP?: number; topK?: number; reason?: string }
  capabilities?: Record<string, CapabilityLevel>
  reasons: string[]
  recommendedTools: string[]
  benchmark: {
    passed: number
    failed: number
    total: number
    unauthorized: number
    evaluatedAt: string
    durationMs: number
  } | null
  benchmarkEstimate: {
    estimated: boolean
    taskCount: number
    estimatedTotalTokens: number
    estimatedMinutes: number
    estimatedCcu: number
    note: string
  }
  benchmarkRunning?: BenchmarkStatus | null
}

export type BenchmarkStatus = {
  id: string
  running: boolean
  index: number
  total: number
  taskId: string
  category: string
  result: {
    passed: number
    failed: number
    total: number
    unauthorized: number
    durationMs: number
  } | null
  capability: CapabilityInfo | null
  error: string
}

// Non-sensitive summary persisted in chat history (never stores raw file contents or private reasoning).
export type SavedAgentRun = {
  taskId: string
  goal?: string
  state: AgentPhase
  outcome?: AgentOutcome
  adapterMode?: string
  steps: number
  durationMs?: number
  events: Array<{
    seq: number
    label: string
    status: AgentEvent["status"]
    kind: AgentEvent["kind"]
    group?: AgentEventGroup
    audience?: "consumer" | "diagnostic"
    tool?: string | null
    filePath?: string | null
    detail?: string
    meta?: Record<string, any>
  }>
  filesModified: Array<{
    path: string
    added: number
    removed: number
    kind: AgentChange["kind"]
    verified?: boolean
    editCount?: number
    status?: "verified" | "applied" | "reverted" | "conflict"
    opId?: string
  }>
  commands: Array<{ command: string; cwd: string; exitCode: number; durationMs: number }>
  citations: AgentCitation[]
  tokens?: { total: number; requests: number; exact: boolean; cached?: number }
  failedFiles?: string[]
  commandsFailed?: number
  error?: string
  errorSource?: string
  failureCategory?: string
}

export function isAgentActive(state?: AgentPhase | null) {
  return (
    !!state &&
    [
      "planning",
      "discovering",
      "reading",
      "executing",
      "reviewing",
      "verifying",
      "awaiting_approval",
      "evaluating",
    ].includes(state)
  )
}

export function summarizeRunForHistory(task: AgentTaskSnapshot): SavedAgentRun {
  // Prefer backend-computed unique-path net summaries so multi-edit files never duplicate
  // or inflate addition/deletion counts.
  const filesModified =
    Array.isArray(task.fileSummaries) && task.fileSummaries.length > 0
      ? task.fileSummaries
          .filter((f) => f.status !== "reverted")
          .map((f) => ({
            path: f.path,
            added: f.added,
            removed: f.removed,
            kind: f.kind,
            verified: f.verified,
            editCount: f.editCount,
            status: f.status,
            opId: f.opId,
          }))
      : (() => {
          const byPath = new Map<string, SavedAgentRun["filesModified"][number]>()
          for (const c of task.changes || []) {
            if (c.status === "reverted") continue
            const prev = byPath.get(c.path)
            if (!prev) {
              byPath.set(c.path, {
                path: c.path,
                added: c.added,
                removed: c.removed,
                kind: c.kind,
                verified: c.verified,
                editCount: 1,
                status: c.status === "applied" && c.verified ? "verified" : c.status,
                opId: c.id,
              })
            } else {
              prev.added += c.added
              prev.removed += c.removed
              prev.editCount = (prev.editCount || 1) + 1
              prev.verified = Boolean(prev.verified && c.verified)
              prev.opId = c.id
            }
          }
          return [...byPath.values()]
        })()

  return {
    taskId: task.id || "",
    goal: task.goal,
    state: task.state,
    outcome:
      task.outcome ||
      (task.state === "completed"
        ? "completed"
        : task.state === "cancelled"
          ? "cancelled"
          : filesModified.length > 0
            ? "partial"
            : "unable_to_complete"),
    adapterMode: task.adapterMode,
    steps: task.steps || 0,
    ...(typeof task.activeMs === "number"
      ? { durationMs: task.activeMs }
      : task.startedAt && task.finishedAt
        ? { durationMs: Math.max(0, task.finishedAt - task.startedAt) }
        : {}),
    events: (task.events || []).slice(-48).map((e) => ({
      seq: e.seq,
      label: e.label,
      status: e.status,
      kind: e.kind,
      group: e.group,
      audience: e.audience,
      tool: e.tool,
      filePath: e.filePath,
      ...(e.kind === "terminal" && e.detail ? { detail: e.detail } : {}),
      ...(e.meta ? { meta: e.meta } : {}),
    })),
    filesModified,
    commands: (task.terminalHistory || []).map((h) => ({
      command: h.command,
      cwd: h.cwd,
      exitCode: h.exitCode,
      durationMs: h.durationMs,
    })),
    citations: task.citations || [],
    tokens: task.budget
      ? {
          total: task.budget.cumulative.totalTokens,
          requests: task.budget.cumulative.requests,
          exact: task.budget.cumulative.exact,
          cached: task.budget.cumulative.cachedTokens || 0,
        }
      : undefined,
    ...(task.verification?.filesFailed?.length
      ? { failedFiles: task.verification.filesFailed }
      : {}),
    ...(task.verification?.commandsFailed
      ? { commandsFailed: task.verification.commandsFailed }
      : {}),
    ...(task.error ? { error: task.error, errorSource: task.errorSource } : {}),
    ...(task.failureCategory ? { failureCategory: task.failureCategory } : {}),
  }
}

async function agentFetch<T>(route: string, body: object, signal?: AbortSignal): Promise<T> {
  let res
  try {
    res = await fetch("/api/workspace-agent/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: route === "close",
      signal,
    })
  } catch {
    throw Error("Can’t reach the local Mistl server.")
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) throw Error(data?.message || data?.error || "Agent request failed.")
  return data
}

export function useWorkspaceAgent({
  conversationId,
  project,
  connection,
  settings,
  contextLimit,
  replyLimit,
}: {
  conversationId: string
  project?: Project
  connection: Connection | null
  settings: Settings
  contextLimit: number
  replyLimit: number
}) {
  useSyncExternalStore(backgroundRuns.subscribe, backgroundRuns.getVersion)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerFocusPath, setDrawerFocusPath] = useState<string | null>(null)
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [capability, setCapability] = useState<CapabilityInfo | null>(null)
  const [benchmark, setBenchmark] = useState<BenchmarkStatus | null>(null)

  const rawSlot = backgroundRuns.getAgentSession(conversationId)
  const matchesProject = project?.path
    ? rawSlot && rawSlot.projectId === project.id && rawSlot.workspaceIdentity === project.identity
      ? rawSlot
      : undefined
    : rawSlot && rawSlot.mode === "chat"
      ? rawSlot
      : undefined

  const session = matchesProject?.sessionId || ""
  const task = matchesProject?.task || null
  const liveReasoning = matchesProject?.liveReasoning || ""
  const liveAnswer = matchesProject?.liveAnswer || ""
  const liveTerminal = matchesProject?.liveTerminal || {}
  const error = matchesProject?.error || ""
  const permissions =
    matchesProject?.permissions ||
    backgroundRuns.getWorkspacePermissions(project?.id, project?.identity)

  // Close transient drawers on conversation switch WITHOUT terminating background execution.
  useEffect(() => {
    setDrawerOpen(false)
    setDrawerFocusPath(null)
    setDrawerTaskId(null)
    setDiagnosticsOpen(false)
  }, [conversationId, project?.id])

  const refreshCapabilities = useCallback(async () => {
    if (!connection) {
      setCapability(null)
      return
    }
    try {
      const profile = {
        modelId: connection.model,
        provider: connection.provider || (connection.managedJob ? "local" : "server"),
        accelerator: connection.accelerator || "T4",
        contextSize: contextLimit || 8192,
      }
      const res = await agentFetch<CapabilityInfo>("capabilities", { profile })
      setCapability(res)
      if (res.benchmarkRunning) setBenchmark(res.benchmarkRunning)
    } catch {
      // Optional metadata; leave existing state
    }
  }, [connection, contextLimit])

  useEffect(() => {
    if (project?.path && connection) {
      void refreshCapabilities()
    }
  }, [project?.path, connection, refreshCapabilities])

  useEffect(() => {
    if (!benchmark?.running) return
    const timer = window.setInterval(async () => {
      try {
        const res = await agentFetch<{ benchmark: BenchmarkStatus | null }>("benchmark/status", {})
        if (res.benchmark) {
          setBenchmark(res.benchmark)
          if (!res.benchmark.running && res.benchmark.capability) {
            setCapability(res.benchmark.capability)
          }
        }
      } catch {
        // ignore transient poll error
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [benchmark?.running])

  const updatePermissions = useCallback(
    async (patch: Partial<Pick<AgentPermissions, "workspaceMode" | "terminalMode" | "webMode">>) => {
      if (!project?.path) return
      await backgroundRuns.updateAgentPermissions(
        {
          conversationId,
          projectId: project.id,
          workspacePath: project.path,
          workspaceIdentity: project.identity,
        },
        patch,
      )
    },
    [conversationId, project],
  )

  const revokePermissions = useCallback(async () => {
    await backgroundRuns.revokeAgentPermissions(conversationId)
  }, [conversationId])

  const startTask = useCallback(
    async (
      goal: string,
      history: Message[],
      scope?: { inspectOnly?: boolean; offline?: boolean; forceTool?: string },
    ) => {
      if (!connection) throw Error("Connect a model first.")
      if (!project?.path) throw Error("Reconnect the workspace folder first.")
      const res = await backgroundRuns.startAgentTask({
        conversationId,
        projectId: project.id,
        workspacePath: project.path,
        workspaceIdentity: project.identity,
        mode: "workspace",
        goal,
        scope,
        history,
        connection,
        settings,
        contextLimit: contextLimit || 8192,
        replyLimit: replyLimit || 2048,
      })
      if (res.capability) setCapability(res.capability)
      return res.task
    },
    [conversationId, project, connection, settings, contextLimit, replyLimit],
  )

  const startChatTask = useCallback(
    async (
      goal: string,
      history: Message[],
      opts: { webMode: WebMode; forceTool?: string },
    ) => {
      if (!connection) throw Error("Connect a model first.")
      const res = await backgroundRuns.startAgentTask({
        conversationId,
        projectId: "",
        workspacePath: "",
        workspaceIdentity: "chat",
        mode: "chat",
        webMode: opts.webMode,
        goal,
        scope: { forceTool: opts.forceTool },
        history,
        connection,
        settings,
        contextLimit: contextLimit || 8192,
        replyLimit: replyLimit || 2048,
      })
      return res.task
    },
    [conversationId, connection, settings, contextLimit, replyLimit],
  )

  const decide = useCallback(
    async (proposalId: string, decision: DecisionKind, query?: string) => {
      await backgroundRuns.decideAgentApproval(conversationId, proposalId, decision, query)
    },
    [conversationId],
  )

  const resume = useCallback(
    async ({ compact = false }: { compact?: boolean } = {}) => {
      await backgroundRuns.resumeAgentTask(conversationId, { compact })
    },
    [conversationId],
  )

  const stop = useCallback(async () => {
    await backgroundRuns.stopAgentTask(conversationId)
  }, [conversationId])

  const undo = useCallback(
    async (opts: { opId?: string; taskId?: string; path?: string }) => {
      return await backgroundRuns.undoAgentChange(conversationId, opts)
    },
    [conversationId],
  )

  const closeAgentSession = useCallback(() => {
    backgroundRuns.closeAgentSession(conversationId)
    setDrawerOpen(false)
    setDrawerFocusPath(null)
    setDiagnosticsOpen(false)
  }, [conversationId])

  const closeProjectSessions = useCallback((projectId: string) => {
    backgroundRuns.closeProjectSessions(projectId)
    setDrawerOpen(false)
    setDrawerFocusPath(null)
    setDiagnosticsOpen(false)
  }, [])

  const openChangeForPath = useCallback((filePath?: string | null, taskId?: string | null) => {
    setDrawerFocusPath(filePath || null)
    setDrawerTaskId(taskId || null)
    setDrawerOpen(true)
  }, [])

  const hasChangesForTask = useCallback(
    (taskId?: string | null) =>
      backgroundRuns.getRecordedChanges(conversationId, taskId).length > 0,
    [conversationId],
  )

  const drawerChanges = backgroundRuns.getRecordedChanges(conversationId, drawerTaskId)

  const startBenchmark = useCallback(async () => {
    if (!connection) return
    const provider = connection.provider || (connection.managedJob ? "local" : "server")
    const res = await agentFetch<{ benchmark: BenchmarkStatus }>("benchmark/start", {
      profile: {
        modelId: connection.model,
        provider,
        accelerator: connection.accelerator || "T4",
        contextSize: contextLimit || 8192,
      },
      target: {
        provider,
        model: connection.model,
        url: connection.url,
        key: connection.key,
        job: connection.managedJob,
        temperature: 0.2,
        maxTokens: 1024,
        contextWindow: contextLimit || 8192,
      },
    })
    setBenchmark(res.benchmark)
  }, [connection, contextLimit])

  const stopBenchmark = useCallback(async () => {
    try {
      await agentFetch("benchmark/stop", {})
    } catch {
      // ignore
    }
  }, [])

  return {
    session,
    task,
    active: isAgentActive(task?.state),
    paused: task?.state === "paused",
    liveReasoning,
    liveAnswer,
    liveTerminal,
    error,
    clearError: () => backgroundRuns.clearAgentError(conversationId),
    drawerOpen,
    setDrawerOpen: (open: boolean) => {
      if (!open) {
        setDrawerFocusPath(null)
        setDrawerTaskId(null)
      }
      setDrawerOpen(open)
    },
    drawerFocusPath,
    drawerTaskId,
    drawerChanges,
    hasChangesForTask,
    getRecordedChangesForTask: (taskId?: string | null) =>
      backgroundRuns.getRecordedChanges(conversationId, taskId),
    openChangeForPath,
    diagnosticsOpen,
    setDiagnosticsOpen,
    permissions,
    updatePermissions,
    revokePermissions,
    capability,
    refreshCapabilities,
    benchmark,
    startBenchmark,
    stopBenchmark,
    startTask,
    startChatTask,
    decide,
    resume,
    stop,
    undo,
    closeAgentSession,
    closeProjectSessions,
  }
}

export type WorkspaceAgent = ReturnType<typeof useWorkspaceAgent>
