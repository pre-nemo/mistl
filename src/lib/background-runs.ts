// Conversation-scoped persistent background execution store.
// Decouples direct chat streaming and unified server-side agent sessions from mounted
// React components and active conversation selection, with per-runtime FIFO queueing,
// cross-conversation isolation, sidebar status indicators, and page-refresh reconnect.
import { complete, packMessages, type Connection, type Message, type Settings } from "./chat"
import { estimateTokens } from "./context"
import { createTokenMeter, type TurnUsage } from "./token-usage"
import {
  isAgentActive,
  type AgentEvent,
  type AgentPermissions,
  type AgentTaskSnapshot,
  type CapabilityInfo,
  type DecisionKind,
} from "./workspace-agent"

export type BackgroundStatusKind =
  "awaiting_approval" | "running" | "queued" | "paused" | "completed" | "interrupted" | "failed"

export type ConversationRunIndicator = {
  conversationId: string
  projectId?: string
  kind: BackgroundStatusKind
  unread: boolean
  label: string
}

export type ChatRunEntry = {
  conversationId: string
  projectId?: string
  temporary: boolean
  runtimeKey: string
  provider: "local" | "colab" | "server"
  status: "queued" | "running" | "completed" | "interrupted" | "failed"
  model: string
  baseMessages: Message[]
  content: string
  reasoning: string
  activity: string
  error: string
  turnUsage?: TurnUsage
  unread: boolean
  searchApproval?: {
    query: string
    resolve: (result?: { query: string; allowTask?: boolean }) => void
  }
  controller: AbortController
  startedAt: number
  reasoningStartedAt?: number
  thinkingMs?: number
}

export type AgentConvSession = {
  conversationId: string
  projectId: string
  mode?: "workspace" | "chat"
  workspacePath: string
  workspaceIdentity: string
  sessionId: string
  task: AgentTaskSnapshot | null
  liveReasoning: string
  liveAnswer: string
  liveTerminal: Record<number, string>
  permissions: AgentPermissions
  error: string
  unreadKind: "completed" | "failed" | "interrupted" | null
  eventSource: EventSource | null
  completedIds: Set<string>
  recordedChanges: Map<string, AgentTaskSnapshot["changes"]>
}

export type ChatCommitHandler = (
  conversationId: string,
  projectId: string | undefined,
  temporary: boolean,
  messages: Message[],
) => void

export type AgentCompleteHandler = (
  conversationId: string,
  projectId: string,
  task: AgentTaskSnapshot,
) => void

const DEFAULT_PERMISSIONS: AgentPermissions = {
  generation: 1,
  workspaceMode: "ask",
  terminalMode: "off",
  webMode: "off",
  remoteConsentDestinations: [],
}

const SESSION_STORAGE_SESSIONS = "mistl.agent.sessions.v1"
const SESSION_STORAGE_PERMS = "mistl.agent.perms.v1"

function readSessionJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeSessionJson(key: string, value: unknown) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

async function agentFetch<T>(route: string, body: object, signal?: AbortSignal): Promise<T> {
  let res: Response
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

function runtimeKeyFor(connection: Connection): string {
  if (connection.provider === "colab") return `colab:${connection.managedJob || "default"}`
  if (connection.managedJob) return `local:${connection.managedJob}`
  return `server:${connection.url}`
}

function sleepAbortable(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

class BackgroundRunManager {
  private chatRuns = new Map<string, ChatRunEntry>()
  private runtimeQueues = new Map<string, Array<() => Promise<void>>>()
  private runtimeRunning = new Set<string>()
  private agentSessions = new Map<string, AgentConvSession>()
  private workspacePermissions = new Map<string, AgentPermissions>()
  private listeners = new Set<() => void>()
  private version = 0
  private activeConversationId = ""
  private onChatCommit: ChatCommitHandler | null = null
  private onAgentProgress: AgentCompleteHandler | null = null
  private onAgentComplete: AgentCompleteHandler | null = null
  private onColabRefresh: (() => void) | null = null
  private lastProgressSig = new Map<string, string>()

  constructor() {
    if (typeof window !== "undefined") {
      const savedPerms = readSessionJson<Record<string, AgentPermissions>>(
        SESSION_STORAGE_PERMS,
        {},
      )
      for (const [k, v] of Object.entries(savedPerms)) {
        if (v && typeof v === "object") {
          this.workspacePermissions.set(k, { ...DEFAULT_PERMISSIONS, ...v })
        }
      }
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getVersion = () => this.version

  private emit() {
    this.version++
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  setCallbacks({
    onChatCommit,
    onAgentProgress,
    onAgentComplete,
    onColabRefresh,
  }: {
    onChatCommit: ChatCommitHandler
    onAgentProgress?: AgentCompleteHandler
    onAgentComplete: AgentCompleteHandler
    onColabRefresh: () => void
  }) {
    this.onChatCommit = onChatCommit
    this.onAgentProgress = onAgentProgress || null
    this.onAgentComplete = onAgentComplete
    this.onColabRefresh = onColabRefresh
  }

  private emitAgentProgress(entry: AgentConvSession) {
    const task = entry.task
    if (!task?.id) return
    if (["completed", "failed", "cancelled"].includes(task.state)) return
    const sig = `${task.id}:${task.state}:${task.pauseReason || ""}:${task.steps || 0}:${task.events?.length || 0}:${task.changes?.length || 0}:${task.budget?.cumulative?.totalTokens || 0}`
    if (this.lastProgressSig.get(entry.conversationId) === sig) return
    this.lastProgressSig.set(entry.conversationId, sig)
    this.onAgentProgress?.(entry.conversationId, entry.projectId, task)
  }

  setActiveConversation(conversationId: string) {
    this.activeConversationId = conversationId
    let changed = false
    const chat = this.chatRuns.get(conversationId)
    if (chat?.unread) {
      chat.unread = false
      changed = true
    }
    const agent = this.agentSessions.get(conversationId)
    if (agent?.unreadKind) {
      agent.unreadKind = null
      changed = true
    }
    if (changed) this.emit()
  }

  private permKey(projectId: string, identity: string) {
    return `${projectId}:${identity || "none"}`
  }

  getWorkspacePermissions(projectId?: string, identity?: string): AgentPermissions {
    if (!projectId) return { ...DEFAULT_PERMISSIONS }
    const saved = this.workspacePermissions.get(this.permKey(projectId, identity || ""))
    return saved ? { ...saved } : { ...DEFAULT_PERMISSIONS }
  }

  private saveWorkspacePermissions(projectId: string, identity: string, perms: AgentPermissions) {
    const key = this.permKey(projectId, identity)
    this.workspacePermissions.set(key, { ...perms })
    const serialized: Record<string, AgentPermissions> = {}
    for (const [k, v] of this.workspacePermissions.entries()) {
      serialized[k] = {
        generation: v.generation,
        workspaceMode: v.workspaceMode,
        terminalMode: v.terminalMode,
        webMode: v.webMode,
        remoteConsentDestinations: [],
      }
    }
    writeSessionJson(SESSION_STORAGE_PERMS, serialized)
  }

  private persistSessionRefs() {
    const list = []
    for (const s of this.agentSessions.values()) {
      if (!s.sessionId) continue
      list.push({
        conversationId: s.conversationId,
        projectId: s.projectId,
        workspacePath: s.workspacePath,
        workspaceIdentity: s.workspaceIdentity,
        sessionId: s.sessionId,
      })
    }
    writeSessionJson(SESSION_STORAGE_SESSIONS, list)
  }

  // --- Regular Chat Persistent Execution & Per-Runtime Queueing ---

  getChatRun(conversationId: string): ChatRunEntry | undefined {
    return this.chatRuns.get(conversationId)
  }

  hasAnyActiveChat(): boolean {
    for (const r of this.chatRuns.values()) {
      if (r.status === "running" || r.status === "queued") return true
    }
    return false
  }

  hasAnyActiveWorkForProvider(provider: "local" | "colab"): boolean {
    for (const r of this.chatRuns.values()) {
      if ((r.status === "running" || r.status === "queued") && r.provider === provider) return true
    }
    for (const s of this.agentSessions.values()) {
      if (s.task && isAgentActive(s.task.state) && s.task.provider === provider) return true
    }
    return false
  }

  private enqueueRuntime(runtimeKey: string, job: () => Promise<void>) {
    let q = this.runtimeQueues.get(runtimeKey)
    if (!q) {
      q = []
      this.runtimeQueues.set(runtimeKey, q)
    }
    q.push(job)
    if (!this.runtimeRunning.has(runtimeKey)) {
      void this.drainRuntimeQueue(runtimeKey)
    }
  }

  private async drainRuntimeQueue(runtimeKey: string) {
    if (this.runtimeRunning.has(runtimeKey)) return
    this.runtimeRunning.add(runtimeKey)
    try {
      while (true) {
        const q = this.runtimeQueues.get(runtimeKey)
        const next = q?.shift()
        if (!next) {
          this.runtimeQueues.delete(runtimeKey)
          break
        }
        await next()
      }
    } finally {
      this.runtimeRunning.delete(runtimeKey)
    }
  }

  startChatRun({
    conversationId,
    projectId,
    temporary,
    connection,
    baseMessages,
    settings,
    budget,
    initialPromptTokens,
    windowSize,
  }: {
    conversationId: string
    projectId?: string
    temporary: boolean
    connection: Connection
    baseMessages: Message[]
    settings: Settings
    budget: { window?: number; reply: number; turns: number }
    initialPromptTokens: number
    windowSize: number
  }) {
    const existing = this.chatRuns.get(conversationId)
    if (existing && (existing.status === "running" || existing.status === "queued")) {
      return existing
    }
    const runtimeKey = runtimeKeyFor(connection)
    const provider: "local" | "colab" | "server" =
      connection.provider === "colab" ? "colab" : connection.managedJob ? "local" : "server"
    const controller = new AbortController()
    const isQueued = this.runtimeRunning.has(runtimeKey)
    let meter = createTokenMeter(
      initialPromptTokens >= 0
        ? initialPromptTokens
        : estimateTokens(packMessages(baseMessages, settings.instructions, budget.turns)),
      initialPromptTokens >= 0,
      windowSize,
      budget.reply,
    )

    const entry: ChatRunEntry = {
      conversationId,
      projectId,
      temporary,
      runtimeKey,
      provider,
      status: isQueued ? "queued" : "running",
      model: connection.model,
      baseMessages,
      content: "",
      reasoning: "",
      activity: isQueued ? "Waiting for another chat to finish…" : "",
      error: "",
      turnUsage: meter.read(),
      unread: false,
      controller,
      startedAt: Date.now(),
    }
    this.chatRuns.set(conversationId, entry)
    this.onChatCommit?.(conversationId, projectId, temporary, baseMessages)
    this.emit()

    const execute = async () => {
      if (controller.signal.aborted) {
        entry.status = "interrupted"
        entry.error = "Stopped"
        entry.activity = ""
        const finalMsgs: Message[] = [
          ...baseMessages,
          {
            role: "assistant",
            model: entry.model,
            content: entry.content,
            reasoning: entry.reasoning,
            error: entry.error,
          },
        ]
        this.onChatCommit?.(conversationId, projectId, temporary, finalMsgs)
        this.emit()
        return
      }

      entry.status = "running"
      entry.activity = ""
      this.emit()

      let frame = 0
      const scheduleEmit = () => {
        if (frame) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          entry.turnUsage = meter.read()
          this.emit()
        })
      }

      try {
        // Direct tool-free chat stream (pure Turn-1 payload, zero tool overhead).
        // All tool-enabled turns (Chat+Web and Workspace) use the unified engine.mjs loop.
        await new Promise<void>((resolve, reject) => {
          if (this.runtimeRunning.has(runtimeKey)) {
            entry.status = "queued"
            entry.activity = "Waiting for another chat to finish…"
            this.emit()
          }
          this.enqueueRuntime(runtimeKey, async () => {
            try {
              controller.signal.throwIfAborted()
              if (entry.status === "queued") {
                entry.status = "running"
                entry.activity = ""
                this.emit()
              }
              for (let attempt = 0; attempt < 90; attempt++) {
                let pending = ""
                try {
                  await complete(
                    connection,
                    baseMessages,
                    settings,
                    controller.signal,
                    (chunk, replace) => {
                      meter.answer(chunk, replace)
                      pending = replace ? chunk : pending + chunk
                      if (entry.reasoningStartedAt && entry.thinkingMs == null && pending.trim()) {
                        entry.thinkingMs = Math.max(0, Date.now() - entry.reasoningStartedAt)
                      }
                      entry.content = pending
                      scheduleEmit()
                    },
                    budget,
                    (text, label) => {
                      meter.reason(text)
                      if (!entry.reasoningStartedAt) entry.reasoningStartedAt = Date.now()
                      entry.reasoning += text
                      entry.activity = label
                      scheduleEmit()
                    },
                    (data) => {
                      meter.report(data)
                      scheduleEmit()
                    },
                  )
                  resolve()
                  return
                } catch (e) {
                  const msg = e instanceof Error ? e.message : ""
                  if (
                    !controller.signal.aborted &&
                    !entry.content &&
                    /Wait for the current reply|busy|409/i.test(msg) &&
                    attempt < 89
                  ) {
                    entry.status = "queued"
                    entry.activity = "Waiting for active task on GPU…"
                    this.emit()
                    await sleepAbortable(800, controller.signal)
                    entry.status = "running"
                    entry.activity = ""
                    this.emit()
                    continue
                  }
                  throw e
                }
              }
              throw Error("The model is still busy.")
            } catch (error) {
              reject(error)
            }
          })
        })
      } catch (e) {
        if (!controller.signal.aborted) {
          entry.error =
            e instanceof TypeError
              ? "Connection lost. Reconnect and try again."
              : (e as Error).message
        }
      } finally {
        if (frame) window.cancelAnimationFrame(frame)
        if (connection.provider === "colab") this.onColabRefresh?.()
        entry.turnUsage = meter.read()
        entry.activity = ""
        if (controller.signal.aborted && !entry.error) {
          entry.error = "Stopped"
        } else if (!entry.content && !entry.error) {
          entry.error = "Empty reply."
        }
        if (controller.signal.aborted) {
          entry.status = "interrupted"
        } else if (entry.error) {
          entry.status = "failed"
        } else {
          entry.status = "completed"
        }
        if (this.activeConversationId !== conversationId) {
          entry.unread = true
        }
        if (entry.reasoningStartedAt && entry.thinkingMs == null) {
          entry.thinkingMs = Math.max(0, Date.now() - entry.reasoningStartedAt)
        }
        const finalMsgs: Message[] = [
          ...baseMessages,
          {
            role: "assistant",
            model: entry.model,
            content: entry.content,
            reasoning: entry.reasoning,
            ...(entry.thinkingMs != null ? { thinkingMs: entry.thinkingMs } : {}),
            error: entry.error || undefined,
          },
        ]
        // A queued or cancelled turn must not recreate a deleted conversation.
        if (this.chatRuns.get(conversationId) === entry)
          this.onChatCommit?.(conversationId, projectId, temporary, finalMsgs)
        if (!entry.content && !entry.reasoning && !entry.turnUsage?.output) {
          entry.turnUsage = undefined
        }
        this.emit()
      }
    }

    void execute()
    return entry
  }

  stopChatRun(conversationId: string) {
    const entry = this.chatRuns.get(conversationId)
    if (!entry) return
    if (entry.status === "queued" || entry.status === "running") {
      entry.controller.abort()
      if (entry.status === "queued") {
        entry.status = "interrupted"
        entry.activity = ""
        entry.error = "Stopped"
      }
      this.emit()
    }
  }

  clearChatRun(conversationId: string) {
    const entry = this.chatRuns.get(conversationId)
    if (entry && (entry.status === "queued" || entry.status === "running")) {
      entry.controller.abort()
    }
    if (this.chatRuns.delete(conversationId)) this.emit()
  }

  // --- Persistent Conversation-Scoped Autonomous Agent Sessions ---

  getRecordedChanges(conversationId: string, taskId?: string | null) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry) return []
    const liveAll = entry.task?.allChanges?.length
      ? entry.task.allChanges
      : entry.task?.changes || []
    if (taskId) {
      const fromLive = liveAll.filter((c) => !c.taskId || c.taskId === taskId)
      if (fromLive.length) return fromLive
      const fromCache = entry.recordedChanges.get(taskId)
      if (fromCache?.length) return fromCache
    }
    if (liveAll.length) return liveAll
    const merged = []
    const seen = new Set<string>()
    for (const list of entry.recordedChanges.values()) {
      for (const c of list) {
        if (!seen.has(c.id)) {
          seen.add(c.id)
          merged.push(c)
        }
      }
    }
    return merged
  }

  getAgentSession(conversationId: string): AgentConvSession | undefined {
    return this.agentSessions.get(conversationId)
  }

  getOrCreateAgentSlot({
    conversationId,
    projectId,
    workspacePath,
    workspaceIdentity,
    mode = workspacePath ? "workspace" : "chat",
  }: {
    conversationId: string
    projectId: string
    workspacePath: string
    workspaceIdentity: string
    mode?: "workspace" | "chat"
  }): AgentConvSession {
    let entry = this.agentSessions.get(conversationId)
    if (entry && entry.projectId === projectId && entry.workspaceIdentity === workspaceIdentity) {
      return entry
    }
    if (entry) {
      this.closeAgentSession(conversationId)
    }
    entry = {
      conversationId,
      projectId,
      mode,
      workspacePath,
      workspaceIdentity,
      sessionId: "",
      task: null,
      liveReasoning: "",
      liveAnswer: "",
      liveTerminal: {},
      permissions:
        mode === "chat"
          ? { ...DEFAULT_PERMISSIONS, workspaceMode: "read_only", terminalMode: "off", webMode: "ask" }
          : this.getWorkspacePermissions(projectId, workspaceIdentity),
      error: "",
      unreadKind: null,
      eventSource: null,
      completedIds: new Set(),
      recordedChanges: new Map(),
    }
    this.agentSessions.set(conversationId, entry)
    return entry
  }

  clearAgentError(conversationId: string) {
    const entry = this.agentSessions.get(conversationId)
    if (entry && entry.error) {
      entry.error = ""
      this.emit()
    }
  }

  private applyAgentSnapshot(entry: AgentConvSession, next: AgentTaskSnapshot) {
    const prev = entry.task
    if (prev && prev.id && prev.id === next.id) {
      const prevTerminal = ["completed", "failed", "cancelled"].includes(prev.state)
      const nextTerminal = ["completed", "failed", "cancelled"].includes(next.state)
      if (prevTerminal && !nextTerminal) return
      if (!nextTerminal && (prev.events?.length ?? 0) > (next.events?.length ?? 0)) return
    }
    entry.task = next
    entry.liveReasoning = next.reasoning || ""
    if (typeof next.liveAnswer === "string" && (next.liveAnswer || !entry.liveAnswer)) {
      entry.liveAnswer = next.liveAnswer
    }
    const list = next.allChanges?.length ? next.allChanges : next.changes || []
    if (list.length > 0) {
      for (const ch of list) {
        const key = ch.taskId || next.id || "__session"
        const existing = entry.recordedChanges.get(key) || []
        const merged = [ch, ...existing.filter((e) => e.id !== ch.id)]
        entry.recordedChanges.set(key, merged)
      }
      if (entry.recordedChanges.size > 24) {
        const oldest = entry.recordedChanges.keys().next().value
        if (oldest) entry.recordedChanges.delete(oldest)
      }
    }
    if (next.permissions) {
      entry.permissions = next.permissions
      this.saveWorkspacePermissions(entry.projectId, entry.workspaceIdentity, next.permissions)
    }
  }

  private attachAgentEvents(entry: AgentConvSession) {
    entry.eventSource?.close()
    const es = new EventSource(
      `/api/workspace-agent/events?session=${encodeURIComponent(entry.sessionId)}`,
    )
    entry.eventSource = es
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data)
        if (es !== entry.eventSource) return
        if (msg.type === "snapshot" || msg.type === "state" || msg.type === "done") {
          const snap = (msg.type === "snapshot" ? msg.payload : msg.payload.snapshot) as AgentTaskSnapshot
          const isTerminal = Boolean(snap.id && ["completed", "failed", "cancelled"].includes(snap.state))
          const isLiveTaskMatch = !entry.task || !entry.task.id || entry.task.id === snap.id
          if (
            snap.id &&
            isTerminal &&
            !entry.completedIds.has(snap.id) &&
            (msg.type === "done" || (msg.type === "snapshot" && isLiveTaskMatch))
          ) {
            entry.completedIds.add(snap.id)
            this.applyAgentSnapshot(entry,snap)
            if (snap.permissions) {
              entry.permissions = snap.permissions
              this.saveWorkspacePermissions(
                entry.projectId,
                entry.workspaceIdentity,
                snap.permissions,
              )
            }
            entry.liveReasoning = ""
            entry.liveAnswer = ""
            if (this.activeConversationId !== entry.conversationId) {
              entry.unreadKind =
                snap.state === "completed" && snap.outcome !== "unable_to_complete"
                  ? "completed"
                  : snap.state === "cancelled"
                    ? "interrupted"
                    : "failed"
            }
            this.onAgentComplete?.(entry.conversationId, entry.projectId, snap)
            this.lastProgressSig.delete(entry.conversationId)
            this.onColabRefresh?.()
            this.emit()
          } else {
            this.applyAgentSnapshot(entry, snap)
            this.emitAgentProgress(entry)
            this.emit()
          }
        } else if (msg.type === "event") {
          const incoming = msg.payload.event as AgentEvent
          if (entry.task) {
            entry.task = {
              ...entry.task,
              events: [...entry.task.events.filter((e) => e.seq !== incoming.seq), incoming].slice(-120),
            }
            this.emitAgentProgress(entry)
            this.emit()
          }
        } else if (msg.type === "event_update") {
          const updated = msg.payload.event as AgentEvent
          if (entry.task) {
            entry.task = {
              ...entry.task,
              events: entry.task.events.map((e) => (e.seq === updated.seq ? updated : e)),
            }
            this.emitAgentProgress(entry)
            this.emit()
          }
        } else if (msg.type === "reasoning") {
          if (msg.payload.taskId !== entry.task?.id) return
          entry.liveReasoning = msg.payload.delta ? entry.liveReasoning + msg.payload.delta : msg.payload.text || ""
          this.emit()
        } else if (msg.type === "answer") {
          if (msg.payload.taskId !== entry.task?.id) return
          entry.liveAnswer = msg.payload.text || ""
          this.emit()
        } else if (msg.type === "plan") {
          if (msg.payload.taskId !== entry.task?.id || !entry.task) return
          entry.task = { ...entry.task, plan: msg.payload.plan || [] }
          this.emit()
        } else if (msg.type === "terminal_output") {
          const { seq, chunk } = msg.payload
          entry.liveTerminal = {
            ...entry.liveTerminal,
            [seq]: ((entry.liveTerminal[seq] || "") + chunk).slice(-16000),
          }
          this.emit()
        }
      } catch {
        // ignore malformed SSE packet
      }
    }
    es.onerror = () => {}
  }

  async ensureAgentSession({
    conversationId,
    projectId,
    workspacePath,
    workspaceIdentity,
    mode = workspacePath ? "workspace" : "chat",
    webMode,
  }: {
    conversationId: string
    projectId: string
    workspacePath: string
    workspaceIdentity: string
    mode?: "workspace" | "chat"
    webMode?: AgentPermissions["webMode"]
  }): Promise<AgentConvSession> {
    const entry = this.getOrCreateAgentSlot({
      conversationId,
      projectId,
      workspacePath,
      workspaceIdentity,
      mode,
    })
    if (entry.sessionId) {
      if (mode === "chat" && webMode && entry.permissions.webMode !== webMode) {
        const res = await agentFetch<{ task: AgentTaskSnapshot }>("permissions", {
          session: entry.sessionId,
          patch: { webMode },
        })
        this.applyAgentSnapshot(entry, res.task)
      }
      return entry
    }
    if (mode === "chat") {
      const targetWeb = webMode || entry.permissions.webMode || "ask"
      const res = await agentFetch<{ session: string; task: AgentTaskSnapshot }>("open", {
        mode: "chat",
        conversationId,
        permissions: {
          workspaceMode: "read_only",
          terminalMode: "off",
          webMode: targetWeb,
        },
      })
      entry.sessionId = res.session
      this.applyAgentSnapshot(entry, res.task)
      this.attachAgentEvents(entry)
      this.emit()
      return entry
    }
    if (!workspacePath) throw Error("Reconnect the workspace folder first.")
    const latestPerms = this.getWorkspacePermissions(projectId, workspaceIdentity)
    const res = await agentFetch<{ session: string; task: AgentTaskSnapshot }>("open", {
      conversationId,
      projectId,
      path: workspacePath,
      identity: workspaceIdentity,
      permissions: {
        workspaceMode: latestPerms.workspaceMode,
        terminalMode: latestPerms.terminalMode,
        webMode: latestPerms.webMode,
      },
    })
    if (
      this.agentSessions.get(conversationId) !== entry ||
      latestPerms.workspaceMode !== entry.permissions.workspaceMode ||
      latestPerms.terminalMode !== entry.permissions.terminalMode ||
      latestPerms.webMode !== entry.permissions.webMode
    ) {
      void agentFetch("close", { session: res.session }).catch(() => {})
      throw Error("Workspace access changed. Check permissions and try again.")
    }
    entry.sessionId = res.session
    this.applyAgentSnapshot(entry, res.task)
    this.attachAgentEvents(entry)
    this.persistSessionRefs()
    this.emit()
    return entry
  }

  async updateAgentPermissions(
    {
      conversationId,
      projectId,
      workspacePath,
      workspaceIdentity,
    }: {
      conversationId: string
      projectId: string
      workspacePath: string
      workspaceIdentity: string
    },
    patch: Partial<Pick<AgentPermissions, "workspaceMode" | "terminalMode" | "webMode">>,
  ) {
    const entry = this.getOrCreateAgentSlot({
      conversationId,
      projectId,
      workspacePath,
      workspaceIdentity,
    })
    entry.error = ""
    const slots = [...this.agentSessions.values()].filter(
      (s) => s.projectId === projectId && s.workspaceIdentity === workspaceIdentity,
    )
    // Apply to all live sessions. A rejected update must never leave a permissive
    // client-side setting active for a session that did not acknowledge it.
    await Promise.all(
      slots.map(async (slot) => {
        if (!slot.sessionId) {
          slot.permissions = { ...slot.permissions, ...patch }
          return
        }
        try {
          const result = await agentFetch<{ task: AgentTaskSnapshot }>("permissions", {
            session: slot.sessionId,
            patch,
          })
          if (this.agentSessions.get(slot.conversationId) === slot)
            this.applyAgentSnapshot(slot, result.task)
        } catch {
          slot.error = "Couldn’t update access. Check permissions before trying again."
          entry.error = slot.error
        }
      }),
    )
    if (this.agentSessions.get(conversationId) === entry)
      this.saveWorkspacePermissions(projectId, workspaceIdentity, entry.permissions)
    this.emit()
  }

  async revokeAgentPermissions(conversationId: string) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry) return
    entry.error = ""
    const slots = [...this.agentSessions.values()].filter(
      s => s.projectId === entry.projectId && s.workspaceIdentity === entry.workspaceIdentity,
    )
    await Promise.all(slots.map(async slot => {
      if (!slot.sessionId) return
      try {
        const res = await agentFetch<{task: AgentTaskSnapshot}>("permissions", {
          session: slot.sessionId, revokeAll: true,
        })
        if (this.agentSessions.get(slot.conversationId) === slot)
          this.applyAgentSnapshot(slot, res.task)
      } catch {
        slot.error = "Couldn’t confirm revocation for this conversation."
        entry.error = "Check the connection and revoke approvals again."
      }
    }))
    this.emit()
  }

  async startAgentTask({
    conversationId,
    projectId,
    workspacePath,
    workspaceIdentity,
    mode = workspacePath ? "workspace" : "chat",
    webMode,
    goal,
    scope,
    history,
    connection,
    settings,
    contextLimit,
    replyLimit,
  }: {
    conversationId: string
    projectId: string
    workspacePath: string
    workspaceIdentity: string
    mode?: "workspace" | "chat"
    webMode?: AgentPermissions["webMode"]
    goal: string
    scope?: { inspectOnly?: boolean; offline?: boolean; forceTool?: string }
    history: Message[]
    connection: Connection
    settings: Settings
    contextLimit: number
    replyLimit: number
  }): Promise<{ task: AgentTaskSnapshot; capability?: CapabilityInfo }> {
    const entry = await this.ensureAgentSession({
      conversationId,
      projectId,
      workspacePath,
      workspaceIdentity,
      mode,
      webMode,
    })
    entry.error = ""
    entry.liveReasoning = ""
    entry.liveAnswer = ""
    entry.liveTerminal = {}
    entry.unreadKind = null
    const cleanHistory = history
      .filter((m) => !m.error && !m.workspaceAction && m.content.trim())
      .slice(-10)
      .map(({ role, content }) => ({ role, content }))
    const provider = connection.provider || (connection.managedJob ? "local" : "server")
    const target = {
      provider,
      model: connection.model,
      url: connection.url,
      key: connection.key,
      job: connection.managedJob,
      temperature: settings.style === "Precise" ? 0.2 : settings.style === "Creative" ? 0.8 : 0.4,
      maxTokens: replyLimit || 2048,
      contextWindow: contextLimit || 8192,
    }
    const res = await agentFetch<{ task: AgentTaskSnapshot; capability?: CapabilityInfo }>(
      "start",
      {
        session: entry.sessionId,
        goal,
        scope,
        history: cleanHistory,
        target,
        profile: {
          modelId: connection.model,
          provider,
          accelerator: connection.accelerator || "T4",
          contextSize: contextLimit || 8192,
        },
        userInstructions: settings.instructions,
        contextLimit: contextLimit || 8192,
        replyLimit: replyLimit || 2048,
      },
    )
    this.applyAgentSnapshot(entry, res.task)
    if (
      res.task?.id &&
      ["completed", "failed", "cancelled"].includes(res.task.state) &&
      !entry.completedIds.has(res.task.id)
    ) {
      entry.completedIds.add(res.task.id)
      this.onAgentComplete?.(entry.conversationId, entry.projectId, res.task)
      this.lastProgressSig.delete(entry.conversationId)
      this.onColabRefresh?.()
    } else if (res.task?.id) {
      this.emitAgentProgress(entry)
    }
    if (mode === "workspace") this.persistSessionRefs()
    this.emit()
    return res
  }

  async decideAgentApproval(
    conversationId: string,
    proposalId: string,
    decision: DecisionKind,
    query?: string,
  ) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry?.sessionId || !entry.task?.id) return
    entry.error = ""
    try {
      const res = await agentFetch<{ task: AgentTaskSnapshot }>("decide", {
        session: entry.sessionId,
        taskId: entry.task.id,
        proposalId,
        decision,
        ...(typeof query === "string" ? { query } : {}),
      })
      this.applyAgentSnapshot(entry, res.task)
      this.emit()
    } catch (e) {
      entry.error = e instanceof Error ? e.message : "Could not record approval."
      this.emit()
    }
  }

  async resumeAgentTask(conversationId: string, { compact = false }: { compact?: boolean } = {}) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry?.sessionId || !entry.task?.id) return
    entry.error = ""
    try {
      const res = await agentFetch<{ task: AgentTaskSnapshot }>("resume", {
        session: entry.sessionId,
        taskId: entry.task.id,
        compact,
      })
      this.applyAgentSnapshot(entry, res.task)
      this.emit()
    } catch (e) {
      entry.error = e instanceof Error ? e.message : "Could not resume task."
      this.emit()
    }
  }

  async stopAgentTask(conversationId: string) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry?.sessionId || !entry.task?.id) return
    try {
      const res = await agentFetch<{ task: AgentTaskSnapshot }>("stop", {
        session: entry.sessionId,
        taskId: entry.task.id,
      })
      this.applyAgentSnapshot(entry, res.task)
      this.emit()
    } catch {
      // ignore if already ended
    }
  }

  async undoAgentChange(
    conversationId: string,
    opts: { opId?: string; taskId?: string; path?: string },
  ) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry?.sessionId) throw Error("Workspace session expired.")
    const res = await agentFetch<{ outcome: any; task: AgentTaskSnapshot }>("undo", {
      session: entry.sessionId,
      ...opts,
    })
    entry.task = res.task
    if (res.task?.allChanges?.length || res.task?.changes?.length) {
      const fresh = res.task.allChanges?.length ? res.task.allChanges : res.task.changes
      const byId = new Map(fresh.map((c) => [c.id, c]))
      for (const [k, list] of entry.recordedChanges.entries()) {
        entry.recordedChanges.set(
          k,
          list.map((c) => byId.get(c.id) || c),
        )
      }
    }
    this.emit()
    return res.outcome
  }

  closeAgentSession(conversationId: string) {
    const entry = this.agentSessions.get(conversationId)
    if (!entry) return
    entry.eventSource?.close()
    entry.eventSource = null
    const sid = entry.sessionId
    this.agentSessions.delete(conversationId)
    this.persistSessionRefs()
    this.emit()
    if (sid) void agentFetch("close", { session: sid }).catch(() => {})
  }

  closeProjectSessions(projectId: string) {
    for (const [key] of this.workspacePermissions) {
      if (key.startsWith(projectId + ":")) this.workspacePermissions.delete(key)
    }
    writeSessionJson(SESSION_STORAGE_PERMS, Object.fromEntries(this.workspacePermissions))
    let changed = false
    for (const [convId, entry] of [...this.agentSessions.entries()]) {
      if (entry.projectId === projectId) {
        entry.eventSource?.close()
        entry.eventSource = null
        const sid = entry.sessionId
        this.agentSessions.delete(convId)
        changed = true
        if (sid) void agentFetch("close", { session: sid }).catch(() => {})
      }
    }
    if (changed) {
      this.persistSessionRefs()
      this.emit()
    }
  }

  closeConversation(conversationId: string) {
    this.clearChatRun(conversationId)
    this.closeAgentSession(conversationId)
  }

  async rehydrateAgentSessions(projects: Array<{ id: string; path: string; identity: string }>) {
    try {
      const savedRefs = readSessionJson<
        Array<{
          conversationId: string
          projectId: string
          workspacePath: string
          workspaceIdentity: string
          sessionId: string
        }>
      >(SESSION_STORAGE_SESSIONS, [])
      const res = await agentFetch<{
        sessions: Array<{
          session: string
          mode?: "workspace" | "chat"
          conversationId: string
          projectId: string
          identity: string
          task: AgentTaskSnapshot
        }>
      }>("sessions", {})
      const serverById = new Map((res.sessions || []).map((s) => [s.session, s]))
      let restored = false

      for (const srv of res.sessions || []) {
        const ref = savedRefs.find((r) => r.sessionId === srv.session)
        const convId = srv.conversationId || ref?.conversationId
        const projId = srv.projectId || ref?.projectId || ""
        const mode: "workspace" | "chat" = srv.mode || (projId ? "workspace" : "chat")
        if (!convId) continue
        const proj =
          mode === "workspace"
            ? projects.find((p) => p.id === projId && p.identity === srv.identity)
            : undefined
        if (mode === "workspace" && (!proj || !proj.path)) continue
        if (this.agentSessions.has(convId)) continue

        const isTerminal = Boolean(
          srv.task?.id && ["completed", "failed", "cancelled"].includes(srv.task.state),
        )
        const entry: AgentConvSession = {
          conversationId: convId,
          projectId: proj?.id || "",
          mode,
          workspacePath: proj?.path || "",
          workspaceIdentity: proj?.identity || "chat",
          sessionId: srv.session,
          task: srv.task,
          liveReasoning: srv.task.reasoning || "",
          liveAnswer: srv.task.liveAnswer || "",
          liveTerminal: {},
          permissions:
            srv.task.permissions ||
            (proj
              ? this.getWorkspacePermissions(proj.id, proj.identity)
              : { ...DEFAULT_PERMISSIONS, workspaceMode: "read_only", terminalMode: "off", webMode: "ask" }),
          error: "",
          unreadKind: null,
          eventSource: null,
          completedIds: new Set(isTerminal && srv.task.id ? [srv.task.id] : []),
          recordedChanges: new Map(),
        }
        const initialChanges = srv.task.allChanges?.length
          ? srv.task.allChanges
          : srv.task.changes || []
        for (const ch of initialChanges) {
          const k = ch.taskId || srv.task.id || "__session"
          const prev = entry.recordedChanges.get(k) || []
          entry.recordedChanges.set(k, [...prev, ch])
        }
        this.agentSessions.set(convId, entry)
        this.attachAgentEvents(entry)
        if (isTerminal && srv.task.id) {
          // Ensure tasks that finished while the tab was away/reloading are committed idempotently.
          this.onAgentComplete?.(convId, entry.projectId, srv.task)
        } else if (srv.task?.id) {
          this.emitAgentProgress(entry)
        }
        restored = true
      }

      // Drop stale refs that no longer exist on the server
      const aliveRefs = savedRefs.filter((r) => serverById.has(r.sessionId))
      writeSessionJson(SESSION_STORAGE_SESSIONS, aliveRefs)
      if (restored) this.emit()
    } catch {
      // Server offline or no sessions; stay quiet
    }
  }

  // --- Sidebar Indicators & Pending Approvals ---

  getConversationIndicator(conversationId: string): ConversationRunIndicator | null {
    const agent = this.agentSessions.get(conversationId)
    const chat = this.chatRuns.get(conversationId)

    if (agent?.task) {
      const st = agent.task.state
      if (st === "awaiting_approval") {
        return {
          conversationId,
          projectId: agent.projectId,
          kind: "awaiting_approval",
          unread: true,
          label: "Approval needed",
        }
      }
      if (isAgentActive(st)) {
        return {
          conversationId,
          projectId: agent.projectId,
          kind: "running",
          unread: false,
          label: "Agent running",
        }
      }
      if (st === "paused") {
        return {
          conversationId,
          projectId: agent.projectId,
          kind: "paused",
          unread: true,
          label: "Paused",
        }
      }
    }

    if (chat) {
      if (chat.searchApproval) {
        return {conversationId,projectId:chat.projectId,kind:"awaiting_approval",unread:false,label:"Review search"}
      }
      if (chat.status === "running") {
        return {
          conversationId,
          projectId: chat.projectId,
          kind: "running",
          unread: false,
          label: "Generating reply",
        }
      }
      if (chat.status === "queued") {
        return {
          conversationId,
          projectId: chat.projectId,
          kind: "queued",
          unread: false,
          label: "Queued",
        }
      }
    }

    if (agent?.unreadKind) {
      return {
        conversationId,
        projectId: agent.projectId,
        kind: agent.unreadKind,
        unread: true,
        label:
          agent.unreadKind === "completed"
            ? "Finished"
            : agent.unreadKind === "interrupted"
              ? "Stopped"
              : "Needs attention",
      }
    }

    if (chat?.unread) {
      return {
        conversationId,
        projectId: chat.projectId,
        kind:
          chat.status === "completed"
            ? "completed"
            : chat.status === "interrupted"
              ? "interrupted"
              : "failed",
        unread: true,
        label:
          chat.status === "completed"
            ? "Reply ready"
            : chat.status === "interrupted"
              ? "Stopped"
              : "Failed",
      }
    }

    return null
  }

  getAllIndicators(): Map<string, ConversationRunIndicator> {
    const map = new Map<string, ConversationRunIndicator>()
    const ids = new Set<string>([...this.chatRuns.keys(), ...this.agentSessions.keys()])
    for (const id of ids) {
      const ind = this.getConversationIndicator(id)
      if (ind) map.set(id, ind)
    }
    return map
  }

  getPendingApprovals(excludeConversationId = ""): Array<{
    conversationId: string
    projectId: string
    label: string
  }> {
    const list = []
    for (const chat of this.chatRuns.values()) {
      if (chat.conversationId === excludeConversationId) continue
      if ((chat.status === "running" || chat.status === "queued") && chat.searchApproval) {
        list.push({
          conversationId: chat.conversationId,
          projectId: chat.projectId || "",
          label: "search the web",
        })
      }
    }
    for (const s of this.agentSessions.values()) {
      if (s.conversationId === excludeConversationId) continue
      if (s.task?.state === "awaiting_approval" && s.task.pendingApproval) {
        const p = s.task.pendingApproval
        const label =
          p.kind === "file_change"
            ? `update ${p.preview.path || "a file"}`
            : p.kind === "terminal_command"
              ? "run a terminal command"
              : p.kind === "web_request"
                ? "search the web"
                : "share selected files"
        list.push({
          conversationId: s.conversationId,
          projectId: s.projectId,
          label,
        })
      }
    }
    return list
  }
}

export const backgroundRuns = new BackgroundRunManager()
