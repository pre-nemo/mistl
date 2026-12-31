import { useCallback, lazy, Suspense, useEffect, useRef, useState } from "react"
import { CodeXml, Feather, Lightbulb, TextAlignStart } from "lucide-react"
import { Activity, Notice } from "./components/Feedback"
import { Button } from "./components/ui/button"
import { Mistl } from "./components/Mistl"
import { readLook, type Look } from "./components/mascot/look"
import { Composer } from "./components/Composer"
import { ContextButton, ContextManager } from "./components/ContextManager"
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
  complete,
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

const ModelLibrary = lazy(() => import("./components/library/ModelLibrary"))
const Conversation = lazy(() => import("./components/Conversation"))
const starters = [
  { Icon: Feather, label: "Write", prompt: "Help me write " },
  { Icon: Lightbulb, label: "Brainstorm", prompt: "Brainstorm ideas for " },
  { Icon: CodeXml, label: "Code", prompt: "Write code that " },
  { Icon: TextAlignStart, label: "Summarize", prompt: "Summarize this in a few key points:\n" },
]

export default function App() {
  const [view, setView] = useState<View>(null)
  const [monitor, setMonitor] = useState<Platform | null>(null)
  function showRuntime(platform: Platform) {
    setView(null)
    setMonitor(platform)
  }
  const [browsing, browse] = useState(() => !notebookConnection && location.hash === "#library")
  const [initial, setInitial] = useState<Platform>()

  function showLibrary(platform?: Platform) {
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

  const [connection, setConnection] = useState<Connection | null>(notebookConnection)
  const [settings, setSettings] = useState(() => {
    const saved = load("settings", defaults)
    return { ...defaults, ...saved, mascot: readLook(saved.mascot) }
  })
  const saveMascot = useCallback((mascot: Look) => {
    setSettings((previous) => ({ ...previous, mascot }))
  }, [])
  const [history, setHistory] = useState(() => load<Thread[]>("history", []))
  const [id, setId] = useState(newId)
  const [temporary, setTemporary] = useState(settings.private)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState("")
  const [file, attach] = useState<Attachment>()
  const [busy, setBusy] = useState(false)
  const [activity, setActivity] = useState("")
  const [settingsError, setSettingsError] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const active = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const empty = !messages.length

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
  const preview = usePreview(connection, messages, draft, file, settings, busy)
  const usage = useUsage(preview, prefs.turns)
  const windowSize = windowFor(context, prefs.size, !!connection?.managedJob)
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
        switchChat(settings.private)
      }
      if (e.key === "Escape" && !view) active.current?.abort()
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
  function switchChat(privateMode: boolean, thread?: Thread) {
    if (empty && !thread && privateMode !== temporary && !view) {
      setTemporary(privateMode)
      focus()
      return
    }
    active.current?.abort()
    active.current = null
    setBusy(false)
    setTemporary(privateMode)
    setId(thread?.id ?? newId())
    setMessages(thread?.messages.map(restoreReply) ?? [])
    attach(undefined)
    open(null)
    focus("")
  }
  function remember(next: Message[]) {
    if (!temporary)
      setHistory((prev) => [
        { ...prev.find((t) => t.id === id), id, messages: next, updated: Date.now() },
        ...prev.filter((t) => t.id !== id),
      ])
  }

  async function generate(retry = false) {
    if (busy || active.current || checking.current) return
    if (!connection) {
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
    if (windowSize && !retry) {
      checking.current = true
      const count = await usage.beforeSend()
      checking.current = false
      if (count === null) return
      if (count >= windowSize) {
        manageContext()
        return
      }
    }
    const base = retry
      ? messages.slice(0, messages.at(-1)?.role === "assistant" ? -1 : messages.length)
      : [...messages, { role: "user" as const, content: draft.trim(), file }]
    if (!retry) {
      setDraft("")
      attach(undefined)
    }
    const task = new AbortController()
    active.current = task
    let content = "",
      reasoning = "",
      status = "",
      error = "",
      frame = 0
    const render = () => {
      frame = 0
      if (active.current !== task) return
      const next = [
        ...base,
        { role: "assistant" as const, model: connection.model, content, reasoning, error },
      ]
      setActivity(status)
      setMessages(next)
      return next
    }
    setBusy(true)
    render()
    remember(base)
    input.current?.focus()
    try {
      await complete(
        connection,
        base,
        settings,
        task.signal,
        (chunk, replace) => {
          content = replace ? chunk : content + chunk
          if (!frame) frame = requestAnimationFrame(render)
        },
        {
          turns: prefs.turns,
          reply: prefs.reply || preview!.defaultReply,
          window: context && (!context.fixed || notebookConnection) ? windowSize : undefined,
        },
        (text, label) => {
          reasoning += text
          status = label
          if (!frame) frame = requestAnimationFrame(render)
        },
      )
    } catch (e) {
      if (!task.signal.aborted)
        error =
          e instanceof TypeError
            ? "Connection lost. Reconnect and try again."
            : (e as Error).message
    } finally {
      if (connection.provider === "colab") void colab.refreshStatus()
      cancelAnimationFrame(frame)
      if (active.current === task) {
        if (!content && !error) error = task.signal.aborted ? "Stopped" : "Empty reply."
        remember(render()!)
        active.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    document.documentElement.toggleAttribute("data-reduce", settings.reduce)
  }, [settings.reduce])

  const library = {
    threads: history,
    current: id,
    select: (t: Thread) => {
      if (t.id !== id) switchChat(false, t)
      else open(null)
    },
    change: (target: string, patch: Partial<Thread>) =>
      setHistory((list) => list.map((t) => (t.id === target ? { ...t, ...patch } : t))),
    remove: (target: string) => {
      setHistory((list) => list.filter((t) => t.id !== target))
      if (id === target) switchChat(settings.private)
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
  const monitorOpen = monitor !== null
  const provider = monitor || activeProvider || "Colab"
  useEffect(() => {
    if (monitor === "Colab" ? !hasColab : !localRunner.running) setMonitor(null)
  }, [monitor, hasColab, localRunner.running])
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
            busy={busy}
            monitor={showRuntime}
            initial={initial}
          />
        </Suspense>
      )}
      {section && (
        <SettingsPage
          {...{ settings, section, navigate, threads: history, connection, busy }}
          savingFailed={settingsError}
          contextLabel={windowSize ? formatTokens(windowSize) + " tokens" : "Auto"}
          replyOverride={prefs.reply}
          manageContext={manageContext}
          set={setSettings}
          connect={() => open("connect")}
          clear={() => {
            setHistory([])
            if (!temporary) switchChat(settings.private)
          }}
        />
      )}
      <div className="app" hidden={!!section || browsing}>
        <Sidebar
          {...{ settings, library }}
          models={() => showLibrary()}
          start={() => switchChat(settings.private)}
          search={() => open("search")}
          preferences={() => navigate("General")}
        />
        <Navigation
          {...{ open, temporary, connection, colab, localRunner, monitorOpen, busy }}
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
          busy={busy}
          onSwitchModel={(platform) => showLibrary(platform)}
        />
        <main className={empty ? "start" : "chat"}>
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
              {settings.showMascot && (
                <Mistl
                  look={settings.mascot}
                  reduce={settings.reduce}
                  paused={!!section || browsing || !!view || contextOpen || monitorOpen}
                  save={saveMascot}
                />
              )}
              <h1>
                {settings.name.trim() ? `Hello, ${settings.name.trim()}` : "What’s on your mind?"}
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
                messages={messages}
                busy={busy}
                activity={activity}
                retry={() => void generate(true)}
                context={connection ? manageContext : undefined}
              />
            </Suspense>
          )}
          <div className="column compose-wrap">
            <Composer
              key={id}
              input={input}
              text={draft}
              update={(value) => {
                setDraft(value)
                colab.editing()
              }}
              {...{ settings, busy, file, attach }}
              contextControl={
                connection && (
                  <ContextButton
                    size={windowSize}
                    used={usage.used}
                    exact={usage.exact}
                    open={manageContext}
                  />
                )
              }
              style={(style) => setSettings({ ...settings, style })}
              tune={() => open("settings")}
              send={() => void generate()}
              stop={() => active.current?.abort()}
            />
            {empty && settings.shortcuts && (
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
        <SearchChats threads={history} select={library.select} close={() => open(null)} />
      )}
      {contextOpen && connection && (
        <ContextManager
          key={connection.managedJob || connection.model}
          model={connection.model}
          info={context}
          preview={preview}
          currentUsage={usage}
          gated={connection.provider === "colab" && colab.status.gated}
          resize={connection.managedJob ? resize : undefined}
          close={() => setContextOpen(false)}
        />
      )}
    </div>
  )
}
