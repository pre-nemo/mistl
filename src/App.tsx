import { useCallback, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { CodeXml, Feather, Lightbulb, ShieldAlert, TextAlignStart } from "lucide-react"
import { Activity, Notice } from "./components/Feedback"
import { Input } from "./components/ui/input"
import { Button } from "./components/ui/button"
import { Mistl } from "./components/Mistl"
import { readLook, type Look } from "./components/mascot/look"
import { classifyTurn } from "./lib/route.mjs"
import { AgentControls } from "./components/agent/AgentControls"
import { ProjectDialog } from "./components/agent/Projects"
import type { WebMode } from "./lib/workspace-agent"
import { Composer } from "./components/Composer"
import { ContextButton, ContextManager } from "./components/ContextManager"
import { type TurnUsage } from "./lib/token-usage"
import {
  activeContext,
  useContextPrefs,
  usePreview,
  useUsage,
  windowFor,
  formatTokens,
} from "./lib/context"
import { Sidebar } from "./components/Sidebar"
import { currentSection, SettingsPage, type Section } from "./components/SettingsPanel"
import { Connect } from "./components/Connect"
import { SearchChats } from "./components/History"
import { Navigation, type View } from "./components/Navigation"
import { RuntimeMonitor } from "./components/RuntimeMonitor"
import { useColab, isColabActive } from "./lib/colab"
import { useRuntime } from "./components/library/use-runtime"
import {
  newId,
  defaults,
  load,
  save,
  notebookConnection,
  type Message,
  type Thread,
  type Connection,
  type Attachment,
} from "./lib/chat"
import type { Platform } from "./lib/models"
import { restoreReply } from "./lib/reasoning.mjs"
import {
  useProjects,
  modelPreference,
  sameModel,
  closeSession,
  type SavedModel,
} from "./lib/projects"
import { summarizeRunForHistory, useWorkspaceAgent } from "./lib/workspace-agent"
import { backgroundRuns } from "./lib/background-runs"
import { ModelChoice, ProjectManager } from "./components/agent/Projects"
import ProjectTools, { useProjectTurn } from "./components/agent/ProjectTools"

const ModelLibrary = lazy(() => import("./components/library/ModelLibrary"))
const Conversation = lazy(() => import("./components/Conversation"))
const starters = [
  { Icon: Feather, label: "Write", prompt: "Help me write " },
  { Icon: Lightbulb, label: "Brainstorm", prompt: "Brainstorm ideas for " },
  { Icon: CodeXml, label: "Code", prompt: "Write code that " },
  { Icon: TextAlignStart, label: "Summarize", prompt: "Summarize this in a few key points:\n" },
]

function ReviewSearch({
  query,
  resolve,
}: {
  query: string
  resolve: (result?: { query: string; allowTask?: boolean }) => void
}) {
  const [value, setValue] = useState(query)
  return (
    <ProjectDialog title={query ? "Review search" : "Choose search terms"} close={() => resolve()}>
      <p>
        {query
          ? "Review or edit your model’s search before it goes online."
          : "The model couldn’t suggest a usable search. Enter your own or cancel to answer offline."}
      </p>
      <form
        className="grid gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim()) resolve({ query: value.trim(), allowTask: false })
        }}
      >
        <Input
          aria-label="Search terms"
          autoFocus
          autoComplete="off"
          maxLength={300}
          placeholder="Search the web"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <div className="project-pair">
          <Button type="button" variant="ghost" onClick={() => resolve()}>
            Cancel
          </Button>
          {query && (
            <Button
              type="button"
              variant="secondary"
              disabled={!value.trim()}
              onClick={() => value.trim() && resolve({ query: value.trim(), allowTask: true })}
            >
              Allow for chat
            </Button>
          )}
          <Button type="submit" disabled={!value.trim()}>
            Allow once
          </Button>
        </div>
      </form>
    </ProjectDialog>
  )
}

export default function App() {
  const [view, setView] = useState<View>(null)
  const [monitor, setMonitor] = useState<Platform | null>(null)
  function showRuntime(platform: Platform) {
    setView(null)
    setMonitor(platform)
  }
  const [browsing, browse] = useState(() => !notebookConnection && location.hash === "#library")
  const [initial, setInitial] = useState<Platform>()
  const [preferred, prefer] = useState("")

  function showLibrary(platform?: Platform, model = "") {
    prefer(model)
    setView(null)
    setMonitor(null)
    setInitial(platform)
    setSection(null)
    if (section)
      window.history.replaceState({ fromApp: !!window.history.state?.fromChat }, "", "#library")
    else if (location.hash !== "#library")
      window.history.pushState({ fromApp: true }, "", "#library")
    browse(true)
  }
  const leaveLibrary = useCallback(() => {
    browse(false)
    if (window.history.state?.fromApp) window.history.back()
    else window.history.replaceState(null, "", location.pathname + location.search)
  }, [])
  const [section, setSection] = useState<Section | null>(currentSection)
  function navigate(value: Section | null) {
    setSection(value)
    setMonitor(null)
    if (!notebookConnection) {
      const url = value ? "#settings/" + value : location.pathname + location.search
      if (!section && value) window.history.pushState({ fromChat: true }, "", url)
      else if (!value && window.history.state?.fromChat) window.history.back()
      else window.history.replaceState(window.history.state, "", url)
    }
  }
  function open(value: View) {
    setMonitor(null)
    if (value === "library") {
      showLibrary()
      return
    }
    if (value === "settings") {
      navigate("Responses")
      return
    }
    setView(value)
  }
  useEffect(() => {
    function back() {
      setMonitor(null)
      setSection(currentSection())
      browse(!notebookConnection && location.hash === "#library")
    }
    window.addEventListener("popstate", back)
    return () => window.removeEventListener("popstate", back)
  }, [])

  const [connection, setConnection] = useState<Connection | null>(() => {
    if (notebookConnection) return notebookConnection
    try {
      const raw = sessionStorage.getItem("ember.serverConnection")
      if (!raw) return null
      const parsed = JSON.parse(raw) as Connection
      if (
        parsed &&
        parsed.provider !== "colab" &&
        !parsed.managedJob &&
        !parsed.key &&
        typeof parsed.url === "string" &&
        typeof parsed.model === "string"
      ) {
        return parsed
      }
    } catch {
      // ignore storage errors
    }
    return null
  })
  const [settings, setSettings] = useState(() => {
    const saved = load("settings", defaults)
    return { ...defaults, ...saved, mascot: readLook(saved.mascot) }
  })
  const saveMascot = useCallback((mascot: Look) => {
    setSettings((previous) => ({ ...previous, mascot }))
  }, [])
  useSyncExternalStore(backgroundRuns.subscribe, backgroundRuns.getVersion)
  const [history, setHistory] = useState(() => load<Thread[]>("history", []))
  const [restoredThread] = useState<Thread | undefined>(() => {
    if (notebookConnection) return undefined
    try {
      const savedId = sessionStorage.getItem("ember.activeThread")
      if (!savedId) return undefined
      return load<Thread[]>("history", []).find((t) => t.id === savedId)
    } catch {
      return undefined
    }
  })
  const [id, setId] = useState(() => restoredThread?.id ?? newId())
  const [temporary, setTemporary] = useState(() => (restoredThread ? false : settings.private))
  const [messages, setMessages] = useState<Message[]>(() =>
    restoredThread ? restoredThread.messages.map(restoreReply) : [],
  )
  const [draft, setDraft] = useState("")
  const [file, attach] = useState<Attachment>()
  const [turnUsage, setTurnUsage] = useState<TurnUsage>()
  useEffect(
    () => setTurnUsage(undefined),
    [connection?.managedJob, connection?.model, connection?.url, connection?.provider],
  )
  const projects = useProjects()
  const project = projects.current
  const [workspaceSlot, setWorkspaceSlot] = useState<HTMLDivElement | null>(null)
  const [modelChoice, chooseModel] = useState<{ connection: Connection; retry: boolean }>()
  useEffect(() => chooseModel(undefined), [connection, id])
  const [settingsError, setSettingsError] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)

  const currentChatRun = backgroundRuns.getChatRun(id)
  const chatBusy =
    currentChatRun?.status === "running" || currentChatRun?.status === "queued"
  const displayedMessages: Message[] =
    chatBusy && currentChatRun
      ? [
          ...currentChatRun.baseMessages,
          {
            role: "assistant",
            model: currentChatRun.model,
            content: currentChatRun.content,
            reasoning: currentChatRun.reasoning,
            ...(currentChatRun.thinkingMs != null
              ? { thinkingMs: currentChatRun.thinkingMs }
              : currentChatRun.reasoningStartedAt != null
                ? { thinkingStartedAt: currentChatRun.reasoningStartedAt }
                : {}),
            error: currentChatRun.error || undefined,
          },
        ]
      : messages
  const activity = chatBusy ? currentChatRun?.activity || "" : ""
  const activeTurnUsage = currentChatRun?.turnUsage ?? turnUsage
  const empty = !displayedMessages.length

  const handleConnect = useCallback(
    (value: Connection | null, openChat = false) => {
      setConnection(value)
      if (value && openChat) {
        if (location.hash === "#library") leaveLibrary()
        else if (location.hash.startsWith("#settings")) {
          setSection(null)
          window.history.replaceState(null, "", location.pathname + location.search)
        }
        setMonitor(null)
        setView(null)
        requestAnimationFrame(() => input.current?.focus())
      }
    },
    [leaveLibrary],
  )

  const localRunner = useRuntime(handleConnect, connection)
  const colab = useColab(handleConnect, connection)
  const [contextOpen, setContextOpen] = useState(false)
  const context = activeContext(connection, localRunner.runtime, colab.status)
  const { prefs } = useContextPrefs(connection?.model || "")
  const preview = usePreview(connection, displayedMessages, draft, file, settings, chatBusy)
  const usage = useUsage(preview, prefs.turns)
  const windowSize = windowFor(context, prefs.size, !!connection?.managedJob)
  // A completed turn is useful even when it ended in reasoning only. Once
  // drafting starts the meter switches back to the next prompt's budget.
  const shownTurn =
    chatBusy || (!draft.trim() && !file && windowSize === activeTurnUsage?.size)
      ? activeTurnUsage
      : undefined
  const budget = {
    turns: prefs.turns,
    reply: prefs.reply || preview?.defaultReply || 2048,
    window: context && (!context.fixed || notebookConnection) ? windowSize : undefined,
  }
  const turn = useProjectTurn({
    p: projects,
    connection,
    settings,
    request: draft,
    budget,
    refresh: () => void colab.refreshStatus(),
    record: (result, edit, model) => {
      setTurnUsage(undefined)
      const next: Message[] = [
        ...messages,
        { role: "user", content: draft.trim(), workspaceAction: true },
        {
          role: "assistant",
          content: result,
          model: model ?? connection?.model,
          edit,
          workspaceAction: true,
          reasoning: "",
        },
      ]
      setMessages(next)
      remember(next)
      setDraft("")
      focus()
    },
  })
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const historyRef = useRef(history)
  historyRef.current = history
  const currentIdRef = useRef(id)
  currentIdRef.current = id
  const connectionRef = useRef(connection)
  connectionRef.current = connection
  const projectsRef = useRef(projects)
  projectsRef.current = projects
  const temporaryConvIdsRef = useRef(new Set<string>())
  if (temporary) temporaryConvIdsRef.current.add(id)
  else temporaryConvIdsRef.current.delete(id)

  useEffect(() => {
    if (restoredThread?.projectId) {
      projectsRef.current.activate(restoredThread.projectId)
    }
  }, [restoredThread])

  useEffect(() => {
    if (notebookConnection) return
    try {
      if (!temporary && messages.length > 0) sessionStorage.setItem("ember.activeThread", id)
      else sessionStorage.removeItem("ember.activeThread")
    } catch {
      // ignore storage errors
    }
  }, [id, temporary, messages.length])

  useEffect(() => {
    if (notebookConnection) return
    try {
      if (connection && connection.provider !== "colab" && !connection.managedJob && !connection.key) {
        sessionStorage.setItem("ember.serverConnection", JSON.stringify(connection))
      } else {
        sessionStorage.removeItem("ember.serverConnection")
      }
    } catch {
      // ignore storage errors
    }
  }, [connection])

  useEffect(() => {
    backgroundRuns.setActiveConversation(id)
  }, [id])

  const rehydratedRef = useRef(false)

  useEffect(() => {
    const upsertAgentMessage = (
      convId: string,
      projId: string,
      taskSnap: Parameters<typeof summarizeRunForHistory>[0],
      isFinal: boolean,
    ) => {
      if (!taskSnap.id) return
      const isChatMode = taskSnap.mode === "chat" || !projId
      const usedTools = taskSnap.usedTools === true
      const isAgentFailure =
        taskSnap.state === "failed" || taskSnap.outcome === "unable_to_complete"
      const content = isFinal
        ? taskSnap.finalResponse ||
          taskSnap.error ||
          (taskSnap.state === "cancelled"
            ? isChatMode
              ? "Stopped."
              : "Task stopped. Your files haven't been changed."
            : "Done.")
        : taskSnap.state === "paused"
          ? taskSnap.pauseReason === "context_limit"
            ? "Paused at context window limit."
            : "Task paused before finishing."
          : ""
      const citations = taskSnap.citations?.length ? taskSnap.citations : undefined
      // Direct 0-tool replies feel indistinguishable from pure chat (no agent chrome).
      const directReasoning = taskSnap.reasoning?.trim() ? taskSnap.reasoning : ""
      const directThinkingMs =
        directReasoning && typeof taskSnap.thinkingMs === "number"
          ? taskSnap.thinkingMs
          : directReasoning && typeof taskSnap.activeMs === "number"
            ? taskSnap.activeMs
            : undefined
      const assistantMsg: Message =
        isFinal && !usedTools && !isAgentFailure && taskSnap.state === "completed"
          ? {
              role: "assistant",
              content,
              model: taskSnap.model || connectionRef.current?.model,
              reasoning: directReasoning,
              ...(directThinkingMs != null ? { thinkingMs: directThinkingMs } : {}),
              ...(citations ? { citations } : {}),
            }
          : {
              role: "assistant",
              content,
              model: taskSnap.model || connectionRef.current?.model,
              ...(isFinal && isChatMode && !usedTools
                ? {}
                : { agentRun: summarizeRunForHistory(taskSnap) }),
              ...(isChatMode && citations ? { citations } : {}),
              reasoning: "",
              ...(!isAgentFailure && taskSnap.error ? { error: taskSnap.error } : {}),
            }
      const mergeInto = (baseMsgs: Message[]): Message[] | null => {
        const idx = baseMsgs.findIndex((m) => m.agentRun?.taskId === taskSnap.id)
        if (idx >= 0) {
          const prevRun = baseMsgs[idx].agentRun
          const prevTerminal =
            prevRun && ["completed", "failed", "cancelled"].includes(prevRun.state)
          if (!isFinal && prevTerminal) return null
          const copy = baseMsgs.slice()
          copy[idx] = assistantMsg
          return copy
        }
        return [...baseMsgs, assistantMsg]
      }
      if (!temporaryConvIdsRef.current.has(convId)) {
        setHistory((prev) => {
          const existing = prev.find((t) => t.id === convId)
          const base = existing
            ? existing.messages.map(restoreReply)
            : convId === currentIdRef.current
              ? messagesRef.current
              : []
          const next = mergeInto(base)
          if (!next) return prev
          return [
            {
              ...existing,
              id: convId,
              projectId: projId || existing?.projectId || undefined,
              messages: next,
              updated: Date.now(),
            },
            ...prev.filter((t) => t.id !== convId),
          ]
        })
      }
      if (isFinal && projId && !isAgentFailure && taskSnap.state === "completed" && connectionRef.current) {
        const found = projectsRef.current.items.find((p) => p.id === projId)
        if (found && found.model === undefined) {
          projectsRef.current.rememberModel(projId, modelPreference(connectionRef.current))
        }
      }
      if (convId === currentIdRef.current) {
        setMessages((prev) => {
          const next = mergeInto(prev)
          if (!next) return prev
          messagesRef.current = next
          return next
        })
        if (isFinal) requestAnimationFrame(() => input.current?.focus())
      }
    }

    backgroundRuns.setCallbacks({
      onChatCommit: (convId, projId, isTemp, nextMsgs) => {
        const proj = projId ? projectsRef.current.items.find((p) => p.id === projId) : undefined
        const conn = connectionRef.current
        if (
          proj &&
          proj.model === undefined &&
          conn &&
          nextMsgs.at(-1)?.role === "assistant" &&
          !nextMsgs.at(-1)?.error
        ) {
          projectsRef.current.rememberModel(proj.id, modelPreference(conn))
        }
        if (!isTemp) {
          setHistory((prev) => [
            {
              ...prev.find((t) => t.id === convId),
              id: convId,
              projectId: projId,
              messages: nextMsgs,
              updated: Date.now(),
            },
            ...prev.filter((t) => t.id !== convId),
          ])
        }
        if (convId === currentIdRef.current) {
          setMessages(nextMsgs)
        }
      },
      onAgentProgress: (convId, projId, taskSnap) => {
        upsertAgentMessage(convId, projId, taskSnap, false)
      },
      onAgentComplete: (convId, projId, completedTask) => {
        upsertAgentMessage(convId, projId, completedTask, true)
      },
      onColabRefresh: () => void colab.refreshStatus(),
    })

    if (!rehydratedRef.current && !notebookConnection) {
      rehydratedRef.current = true
      void backgroundRuns.rehydrateAgentSessions(projectsRef.current.items)
    }
  }, [colab])

  const workspaceAgent = useWorkspaceAgent({
    conversationId: id,
    project,
    connection,
    settings,
    contextLimit: windowSize || 8192,
    replyLimit: budget.reply,
  })
  const [webModes, setWebModes] = useState<Record<string, WebMode>>({})
  const webMode = project?.path ? workspaceAgent.permissions.webMode : webModes[id] ?? "ask"
  const [force, chooseTool] = useState("")
  const [reviewWeb, setReviewWeb] = useState<{target:string;retry:boolean}>()
  const [toolNotice, setToolNotice] = useState("")
  const [starting, setStarting] = useState<string>()
  useEffect(() => {
    if (projects.file && workspaceAgent.permissions.workspaceMode === "read_only") projects.setMode("read")
  }, [projects.file, workspaceAgent.permissions.workspaceMode, projects.setMode])
  const busy = workspaceAgent.paused || starting === id || chatBusy || !!turn.progress || turn.saving || workspaceAgent.active
  function recall(saved: SavedModel) {
    if (saved.target === "Server") {
      if (connection && !connection.managedJob && connection.models.includes(saved.id))
        setConnection({ ...connection, model: saved.id })
      else open("connect")
    } else showLibrary(saved.target, saved.id)
  }
  function stop() {
    backgroundRuns.stopChatRun(id)
    turn.stop()
    void workspaceAgent.stop()
  }
  const checking = useRef(false)
  const manageContext = () => setContextOpen(true)
  useEffect(() => {
    if (!connection) setContextOpen(false)
  }, [connection])
  async function resize(size: number, token: string) {
    const cloud = connection?.provider === "colab"
    const ok = cloud ? await colab.resize(size, token) : await localRunner.resize(size)
    if (ok) {
      if (section) navigate(null)
      showRuntime(cloud ? "Colab" : "Local")
    }
    return ok
  }

  useEffect(() => {
    setStorageError(!save("history", history))
  }, [history])
  useEffect(() => {
    setSettingsError(!save("settings", settings))
  }, [settings])

  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (document.querySelector('[role="dialog"],[role="menu"]')) return
      if (browsing) {
        if (e.key === "Escape" && !e.defaultPrevented) leaveLibrary()
        return
      }
      if (section) {
        if (e.key === "Escape" && !view) navigate(null)
        return
      }
      if (!view && e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
        e.preventDefault()
        switchChat(project ? false : settings.private, { projectId: project?.id })
      }
      if (e.key === "Escape" && e.shiftKey && !view) {
        e.preventDefault()
        stop()
      }
      if (!view && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        open("search")
      }
    }
    window.addEventListener("keydown", shortcuts)
    return () => window.removeEventListener("keydown", shortcuts)
  })

  function focus(value?: string) {
    if (value !== undefined) setDraft(value)
    requestAnimationFrame(() => {
      const el = input.current
      el?.focus()
      el?.setSelectionRange(el.value.length, el.value.length)
    })
  }
  function startPrompt(prompt: string) {
    const previous = starters.find((item) => draft.startsWith(item.prompt))
    focus(prompt + draft.slice(previous?.prompt.length ?? 0))
  }
  const chatEpoch = useRef(0)
  function switchChat(
    privateMode: boolean,
    options: {
      thread?: Thread
      projectId?: string
      session?: string
      confirmed?: boolean
      nextDraft?: string
    } = {},
  ) {
    const { thread, projectId = thread?.projectId, session, confirmed, nextDraft = "" } = options
    if (turn.saving) return
    if (!confirmed && project?.id !== projectId && projects.changes.length) {
      projects.confirmLeave(() => switchChat(privateMode, { ...options, confirmed: true }))
      return
    }
    if (!project && !projectId && empty && !thread && privateMode !== temporary && !view) {
      setTemporary(privateMode)
      focus()
      return
    }
    chatEpoch.current++
    chooseTool("")
    setReviewWeb(undefined)
    setToolNotice("")
    turn.stop()
    // Keep background chat streaming and autonomous agent tasks running across navigation!
    projects.activate(projectId, session)
    const nextId = thread?.id ?? newId()
    setTurnUsage(undefined)
    setTemporary(privateMode)
    setId(nextId)
    setMessages(thread?.messages.map(restoreReply) ?? [])
    attach(undefined)
    open(null)
    focus(nextDraft)
  }
  function remember(next: Message[]) {
    if (
      project &&
      project.model === undefined &&
      connection &&
      next.at(-1)?.role === "assistant" &&
      !next.at(-1)?.error
    )
      projects.rememberModel(project.id, modelPreference(connection))
    if (!temporary)
      setHistory((prev) => [
        {
          ...prev.find((t) => t.id === id),
          id,
          projectId: project?.id,
          messages: next,
          updated: Date.now(),
        },
        ...prev.filter((t) => t.id !== id),
      ])
  }

  async function generate(retry = false, confirmedModel = false) {
    if (busy || checking.current || turn.review || projects.activeEdit) return
    if (!connection) {
      if (project?.model) {
        recall(project.model)
        return
      }
      if (
        isColabActive(colab.status.phase) ||
        colab.status.hasRuntime ||
        colab.status.phase === "disconnected" ||
        colab.status.phase === "failed"
      )
        showRuntime("Colab")
      else open("connect")
      return
    }
    if (
      project?.model &&
      !project.useActiveModel &&
      !confirmedModel &&
      !sameModel(project.model, modelPreference(connection))
    ) {
      chooseModel({ connection, retry })
      return
    }
    if (!retry && project && projects.file) {
      turn.confirm()
      return
    }
    const historyBefore = retry ? messages.slice(0, -2) : messages
    const request = retry ? messages.at(-2) : undefined
    const question = request?.content ?? draft.trim()
    const activeForce = retry ? request?.toolChoice || "" : force
    const attachedNow = !!(retry ? request?.file : file)
    const turnKind = classifyTurn(question, {
      workspace: !!project?.path,
      webMode,
      attached: attachedNow,
      force: activeForce,
      notebook: !!notebookConnection,
    })
    setToolNotice("")
    if (activeForce === "web" && webMode === "off") {
      setToolNotice("Web access is off. Open + to change it.")
      return
    }
    if (turnKind.kind === "calculation" && turnKind.value) {
      const next: Message[] = [
        ...historyBefore,
        { role: "user", content: question },
        { role: "assistant", content: turnKind.value, calculation: true },
      ]
      backgroundRuns.clearChatRun(id)
      setMessages(next)
      remember(next)
      if (!retry) setDraft("")
      chooseTool("")
      return
    }
    // Unified modern harness routing:
    // - Whenever tools are authorized (Workspace Mode or Chat Mode with Web enabled),
    //   use ONE server-side engine.mjs loop and let the model decide intent freely.
    // - Zero regex pre-routing, zero capabilityContext injection, zero stripped tools.
    if (turnKind.kind === "workspace" || turnKind.kind === "chat_tools") {
      const goal = question
      if (!goal) return
      const nextUser: Message[] = [
        ...historyBefore,
        { role: "user", content: goal, toolChoice: activeForce || undefined },
      ]
      setMessages(nextUser)
      if (!temporary) remember(nextUser)
      if (!retry) {
        setDraft("")
        attach(undefined)
      }
      try {
        chooseTool("")
        setStarting(id)
        if (turnKind.kind === "workspace") {
          await workspaceAgent.startTask(goal, historyBefore, {
            forceTool: turnKind.forceTool || undefined,
          })
        } else {
          await workspaceAgent.startChatTask(goal, historyBefore, {
            webMode,
            forceTool: turnKind.forceTool || undefined,
          })
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : "Could not start agent task."
        const withErr: Message[] = [
          ...nextUser,
          { role: "assistant", content: "", model: connection.model, error: errMsg },
        ]
        if (currentIdRef.current === id) setMessages(withErr)
        if (!temporary) remember(withErr)
      } finally {
        setStarting((current) => (current === id ? undefined : current))
      }
      return
    }
    let prompt = !retry && usage.exact ? usage.used : -1
    if (windowSize && !retry) {
      const epoch = chatEpoch.current
      checking.current = true
      const count = await usage.beforeSend()
      checking.current = false
      if (count === null || epoch !== chatEpoch.current) return
      prompt = count
      if (count >= windowSize) {
        manageContext()
        return
      }
    }
    const base = retry
      ? messages.slice(0, messages.at(-1)?.role === "assistant" ? -1 : messages.length)
      : [...messages, { role: "user" as const, content: draft.trim(), file, toolChoice: activeForce || undefined }]
    if (!retry) {
      setDraft("")
      attach(undefined)
    }
    const targetConvId = id
    const targetProjId = project?.id
    const targetTemp = temporary
    chooseTool("")
    setMessages(base)
    if (!targetTemp) remember(base)
    backgroundRuns.startChatRun({
      conversationId: targetConvId,
      projectId: targetProjId,
      temporary: targetTemp,
      connection,
      baseMessages: base,
      settings,
      budget,
      initialPromptTokens: prompt,
      windowSize,
    })
    input.current?.focus()
  }

  useEffect(() => {
    document.documentElement.toggleAttribute("data-reduce", settings.reduce)
  }, [settings.reduce])

  const indicators = backgroundRuns.getAllIndicators()
  const pendingApprovals = backgroundRuns.getPendingApprovals(id)
  const library = {
    threads: history,
    current: id,
    indicators,
    select: (t: Thread) => {
      if (t.id !== id) switchChat(false, { thread: t })
      else open(null)
    },
    change: (target: string, patch: Partial<Thread>) =>
      setHistory((list) => list.map((t) => (t.id === target ? { ...t, ...patch } : t))),
    remove: (target: string) => {
      backgroundRuns.closeConversation(target)
      setHistory((list) => list.filter((t) => t.id !== target))
      if (id === target) switchChat(project ? false : settings.private, { projectId: project?.id })
    },
  }

  const hasColab =
    isColabActive(colab.status.phase) ||
    colab.status.hasRuntime ||
    colab.status.phase === "disconnected" ||
    colab.status.phase === "failed"
  const activeProvider =
    connection?.provider === "local" && localRunner.running
      ? "Local"
      : hasColab
        ? "Colab"
        : localRunner.running
          ? "Local"
          : null
  // A docked runtime accepts clicks in chat. Hand its space to the workspace
  // immediately, including when a review is opened from an inline message.
  const workspaceDrawer = !!(
    project?.path &&
    ((projects.session && (projects.browse || projects.activeEdit || turn.review)) ||
      (workspaceAgent.task && (workspaceAgent.drawerOpen || workspaceAgent.diagnosticsOpen)))
  )
  const monitorOpen = monitor !== null && !workspaceDrawer
  const provider = monitor || activeProvider || "Colab"
  useEffect(() => {
    if (workspaceDrawer || (monitor === "Colab" ? !hasColab : !localRunner.running))
      setMonitor(null)
  }, [monitor, hasColab, localRunner.running, workspaceDrawer])
  const anyRuntimeBusy =
    busy ||
    backgroundRuns.hasAnyActiveWorkForProvider(provider === "Colab" ? "colab" : "local")
  return (
    <div
      className="workspace"
      data-width={settings.width}
      style={{ "--chat-font": settings.fontSize + "px" } as React.CSSProperties}
    >
      {browsing && (
        <Suspense
          fallback={
            <div className="page-wait">
              <Activity label="Opening model library" />
            </div>
          }
        >
          <ModelLibrary
            runner={localRunner}
            colab={colab}
            back={leaveLibrary}
            busy={anyRuntimeBusy}
            monitor={showRuntime}
            initial={initial}
            preferred={preferred}
          />
        </Suspense>
      )}
      {section && (
        <SettingsPage
          {...{ settings, section, navigate, threads: history, connection, busy: anyRuntimeBusy }}
          savingFailed={settingsError}
          contextLabel={windowSize ? formatTokens(windowSize) + " tokens" : "Auto"}
          replyOverride={prefs.reply}
          manageContext={manageContext}
          set={setSettings}
          connect={() => open("connect")}
          clear={() => {
            for (const t of history) backgroundRuns.closeConversation(t.id)
            backgroundRuns.closeConversation(id)
            setHistory([])
            if (!temporary) switchChat(settings.private)
          }}
        />
      )}
      <div className="app" hidden={!!section || browsing}>
        <Sidebar
          {...{ settings, library }}
          projects={projects}
          startProject={(projectId) => switchChat(false, { projectId })}
          models={() => showLibrary()}
          start={() => switchChat(settings.private)}
          search={() => open("search")}
          preferences={() => navigate("General")}
        />
        <Navigation
          {...{ open, temporary, connection, colab, localRunner, monitorOpen, busy }}
          workspaceRef={project ? setWorkspaceSlot : undefined}
          provider={activeProvider}
          toggleMonitor={() => setMonitor(monitor ? null : activeProvider)}
          fresh={switchChat}
          choose={(model) => connection && setConnection({ ...connection, model })}
        />
        <RuntimeMonitor
          open={monitorOpen}
          chatVisible={!browsing && !section}
          connected={connection?.provider === provider.toLowerCase()}
          onClose={() => setMonitor(null)}
          colab={colab}
          localRunner={localRunner}
          provider={provider}
          busy={anyRuntimeBusy}
          onSwitchModel={(platform) => showLibrary(platform)}
        />
        <main className={empty ? "start" : "chat"}>
          {projects.storageError && (
            <p role="alert">Workspace settings couldn’t be saved. Check your browser storage.</p>
          )}
          {storageError && (
            <div className="storage-notice">
              <Notice
                title="Chats aren’t being saved"
                hint="Export a copy before closing this tab."
                action={
                  <Button variant="outline" size="sm" onClick={() => navigate("Data")}>
                    Manage data
                  </Button>
                }
              />
            </div>
          )}
          {temporary && <p className="private">Temporary chat (history off)</p>}
          {empty ? (
            <div className="welcome">
              {project ? (
                <span className="project-art" aria-hidden="true">
                  <i />
                </span>
              ) : (
                settings.showMascot && (
                  <Mistl
                    look={settings.mascot}
                    reduce={settings.reduce}
                    paused={!!section || browsing || !!view || contextOpen || monitorOpen}
                    save={saveMascot}
                  />
                )
              )}
              <h1>
                {project
                  ? project.name
                  : settings.name.trim()
                    ? `Hello, ${settings.name.trim()}`
                    : "What’s on your mind?"}
              </h1>
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="conversation-wait">
                  <Activity label="Opening chat" />
                </div>
              }
            >
              <Conversation
                key={id}
                messages={displayedMessages}
                busy={busy}
                generating={chatBusy}
                receipts={projects.changes}
                openEdit={projects.openEdit}
                inspect={project?.path && !busy && !file ? projects.explore : undefined}
                agent={workspaceAgent}
                activity={activity}
                retry={() => void generate(true)}
                retryAgent={(goal) => {
                  const historyBefore = messagesRef.current.slice(0, -2)
                  if (project?.path) {
                    void workspaceAgent.startTask(goal, historyBefore).catch(() => {})
                  } else {
                    void workspaceAgent.startChatTask(goal, historyBefore, { webMode }).catch(() => {})
                  }
                }}
                chooseModel={() =>
                  showLibrary(connection?.provider === "colab" ? "Colab" : "Local")
                }
                continueInChat={() => {
                  chooseTool("direct")
                  focus()
                }}
                context={connection ? manageContext : undefined}
              />
            </Suspense>
          )}
          <div className="column compose-wrap">
            {projects.closeFailed && (
              <Notice
                title="Couldn’t confirm folder disconnect"
                hint="Retry to close the previous session on this computer."
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={projects.retrying}
                    onClick={projects.retryClose}
                  >
                    {projects.retrying ? "Retrying…" : "Retry disconnect"}
                  </Button>
                }
              />
            )}
            {pendingApprovals.length > 0 && (
              <div className="bg-approval-bar" role="status" aria-live="polite">
                <ShieldAlert aria-hidden />
                <span className="truncate">
                  {(() => {
                    const first = pendingApprovals[0]
                    const projName = projects.items.find((p) => p.id === first.projectId)?.name
                    const text = projName
                      ? `Approval needed in ${projName} to ${first.label}`
                      : `Approval needed to ${first.label}`
                    return pendingApprovals.length > 1
                      ? `${text} (+${pendingApprovals.length - 1} more)`
                      : text
                  })()}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const target = pendingApprovals[0]
                    const existing = history.find((t) => t.id === target.conversationId)
                    if (existing) switchChat(false, { thread: existing })
                    else switchChat(false, { projectId: target.projectId })
                  }}
                >
                  Review
                </Button>
              </div>
            )}
            {project && (
              <ProjectTools
                key={"tools-" + id}
                slot={workspaceSlot}
                p={projects}
                turn={turn}
                agent={workspaceAgent}
                connection={connection}
                busy={busy}
                attached={!!file}
                request={draft}
                recall={recall}
                start={() => switchChat(false, { projectId: project.id })}
                leave={() => {
                  workspaceAgent.closeProjectSessions(project.id)
                  projects.detach(() =>
                    switchChat(settings.private, { confirmed: true, nextDraft: draft }),
                  )
                }}
                focus={focus}
              />
            )}
            {currentChatRun?.searchApproval && (
              <ReviewSearch key={currentChatRun.startedAt} {...currentChatRun.searchApproval} />
            )}
            {reviewWeb && (
              <ProjectDialog title="Allow web access?" close={() => setReviewWeb(undefined)} focusTitle>
                <p>Only this link or search will be sent to the web.</p>
                <p className="break-words text-foreground">{reviewWeb.target}</p>
                <div className="project-pair">
                  <Button variant="ghost" onClick={() => setReviewWeb(undefined)}>Cancel</Button>
                  <Button onClick={() => {
                    setReviewWeb(undefined)
                    void generate(reviewWeb.retry, true)
                  }}>Allow once</Button>
                </div>
              </ProjectDialog>
            )}
            {toolNotice && <Notice title={toolNotice} action={<Button size="sm" variant="ghost" onClick={() => setToolNotice("")}>Dismiss</Button>} />}
            <Composer
              key={id}
              selectedFile={!!projects.file}
              permissions={project?.path && <AgentControls agent={workspaceAgent} connection={connection} disabled={busy || !!turn.review}/>}
              tools={notebookConnection ? undefined : {
                webMode, force,
                choose: mode => { chooseTool(mode); setToolNotice(""); focus() },
                change: mode => {
                  setToolNotice("")
                  if (mode === "off" && force==="web") chooseTool("")
                  if(project?.path) void workspaceAgent.updatePermissions({webMode:mode})
                  else setWebModes(prev=>({...prev,[id]:mode}))
                },
              }}
              placeholder={projects.file
                ? projects.mode === "edit" ? "What should change?" : "Ask about this file"
                : project?.path ? "Ask anything about your project" : "Ask anything"}
              input={input}
              text={draft}
              update={(value) => {
                if (toolNotice) setToolNotice("")
                setDraft(value)
                colab.editing()
              }}
              {...{ settings, busy, file, attach }}
              contextControl={
                connection &&
                !projects.file && (() => {
                  const agentBudget = workspaceAgent.task?.budget
                  const lastMsg = messages.at(-1)
                  const useAgentBudget =
                    !!agentBudget &&
                    (workspaceAgent.active ||
                      (!draft.trim() &&
                        !file &&
                        !shownTurn &&
                        lastMsg?.agentRun?.taskId === workspaceAgent.task?.id))
                  return (
                    <ContextButton
                      size={useAgentBudget ? agentBudget.contextLimit : shownTurn?.size ?? windowSize}
                      used={useAgentBudget ? agentBudget.currentOccupancy : shownTurn?.used ?? usage.used}
                      exact={useAgentBudget ? agentBudget.occupancyExact : shownTurn?.exact ?? usage.exact}
                      phase={
                        useAgentBudget
                          ? workspaceAgent.active
                            ? "Agent task"
                            : "Last agent run"
                          : shownTurn
                            ? chatBusy
                              ? "Current reply"
                              : "Last reply"
                            : "Next message"
                      }
                      open={manageContext}
                    />
                  )
                })()
              }
              style={(style) => setSettings({ ...settings, style })}
              tune={() => open("settings")}
              send={() => void generate()}
              stop={stop}
            />
            {empty && !project && settings.shortcuts && (
              <div className="starters">
                {starters.map(({ label, Icon, prompt }) => (
                  <Button key={label} variant="ghost" size="sm" onClick={() => startPrompt(prompt)}>
                    <Icon />
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </main>
      </div>
      {modelChoice && connection === modelChoice.connection && project?.model && (
        <ModelChoice
          saved={project.model}
          active={modelPreference(connection)}
          close={() => {
            chooseModel(undefined)
            focus()
          }}
          openSaved={() => {
            chooseModel(undefined)
            recall(project.model!)
          }}
          useModel={(always, skip) => {
            if (always)
              projects.replace({
                ...project,
                model: modelPreference(connection),
                useActiveModel: skip,
              })
            chooseModel(undefined)
            void generate(modelChoice.retry, true)
          }}
        />
      )}
      {(projects.manage || projects.releasePrompt) && (
        <ProjectManager
          projects={projects}
          start={(newProject, access) => {
            projects.show(undefined)
            projects.confirmLeave(
              () => {
                projects.replace(newProject)
                switchChat(false, { projectId: newProject.id, session: access, confirmed: true })
              },
              () => closeSession(access),
            )
          }}
          remove={(target) => {
            const remove = () => {
              workspaceAgent.closeProjectSessions(target.id)
              if (project?.id === target.id) switchChat(settings.private, { confirmed: true })
              projects.remove(target.id)
              setHistory((old) =>
                old.map((t) => (t.projectId === target.id ? { ...t, projectId: undefined } : t)),
              )
            }
            if (project?.id === target.id) projects.confirmLeave(remove)
            else remove()
          }}
        />
      )}
      {view === "connect" && (
        <Connect
          library={showLibrary}
          monitor={showRuntime}
          connection={connection}
          colab={colab}
          localRunner={localRunner}
          close={() => open(null)}
          change={(next) => {
            setConnection(next)
            open(null)
            focus()
          }}
        />
      )}
      {view === "search" && (
        <SearchChats
          threads={history}
          projects={projects.items}
          select={library.select}
          close={() => open(null)}
        />
      )}
      {contextOpen && connection && (
        <ContextManager
          key={connection.managedJob || connection.model}
          model={connection.model}
          info={context}
          preview={preview}
          currentUsage={usage}
          startEditing={!!section}
          turn={shownTurn}
          agentBudget={workspaceAgent.task?.budget}
          gated={connection.provider === "colab" && colab.status.gated}
          resize={connection.managedJob ? resize : undefined}
          close={() => setContextOpen(false)}
        />
      )}
    </div>
  )
}
