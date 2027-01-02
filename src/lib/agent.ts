import { useEffect, useRef, useState } from "react"

export type AgentScope = { conversation: string; temporary: boolean }
export type Scenario = "demo" | "interrupted" | "repeat" | "malformed" | "unknown"
export type PreviewTask = {
  id: string
  phase:
    | "planning"
    | "executing"
    | "awaiting"
    | "evaluating"
    | "completed"
    | "cancelled"
    | "failed"
    | "paused"
  events: Array<{ seq: number; label: string; at: number; kind: "success" | "retry" }>
  proposal?: { id: string; path: string; before: string; after: string }
  summary?: string
}
type Inventory = {
  id: string | null
  name: string
  path: string
  files: number
  folders: number
  limited: boolean
}
type Session = {
  session: string
  task: PreviewTask | null
  current: Inventory | null
  recent: { id: string; name: string }[]
}
type Action =
  | "session"
  | "start"
  | "decide"
  | "stop"
  | "status"
  | "pick"
  | "inspect"
  | "recent"
  | "forget"
  | "revoke"
  | "close"
const messages: Record<string, string> = {
  EXPIRED: "Preview expired. Reopen it to start a new session.",
  BUSY: "Too many previews are open. Close another preview and try again.",
  LOCAL_ONLY: "Open Mistl on localhost to use this preview.",
  WORKSPACE_INVALID:
    "Choose a local project folder you can access. Private and system folders are excluded.",
  WORKSPACE_CHANGED: "This folder moved or changed. Choose it again to confirm.",
  WORKSPACE_BUSY: "This folder is already being checked.",
  WORKSPACE_REVOKED: "Access ended. Choose the folder again.",
  PICKER_UNAVAILABLE: "The folder picker couldn’t open. Enter a folder path instead.",
  PICKER_BUSY: "A folder picker is already open on your computer.",
  PICKER_TIMEOUT: "The folder picker timed out. Enter the path or try again.",
  STALE: "The preview changed. Check its current status before continuing.",
  STOPPED: "Check cancelled.",
  FAILED: "Couldn’t complete that step. Try again.",
  OFFLINE: "Can’t reach Mistl. Check that the local server is running.",
}

async function request(action: Action, data: object, signal?: AbortSignal): Promise<Session> {
  const response = await fetch("/api/agent/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    keepalive: action === "close",
    signal,
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result || (action !== "close" && typeof result.session !== "string"))
    throw Error(result?.error || "OFFLINE")
  return result
}

function bookmarks(key: string) {
  try {
    const ids = JSON.parse(sessionStorage.getItem(key) || "[]")
    return Array.isArray(ids)
      ? ids.filter((id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)).slice(0, 3)
      : []
  } catch {
    return []
  }
}

export function inProgress(task?: PreviewTask | null) {
  return !!task && !["completed", "failed", "cancelled"].includes(task.phase)
}

// The browser keeps only opaque references for the current tab. The server
// owns paths, approval state and the simulation. No data enters chat history.
export function useAgent({ conversation, temporary }: AgentScope) {
  const key = "mistl.agent.recent." + conversation
  const [state, setState] = useState<Session>()
  const [pending, setPending] = useState<Action | null>("session")
  const [error, setError] = useState("")
  const [attempt, retry] = useState(0)
  const session = useRef("")
  const active = useRef<AbortController | null>(null)
  const closing = useRef(false)

  function update(next: Session) {
    session.current = next.session
    setState(next)
    if (!temporary) {
      try {
        if (next.recent.length)
          sessionStorage.setItem(key, JSON.stringify(next.recent.map((item) => item.id)))
        else sessionStorage.removeItem(key)
      } catch {
        /* Storage is optional. Folder checks still work. */
      }
    }
  }

  async function run(action: Action, data: object = {}) {
    if (closing.current) return false
    if (active.current && action === "status") return false
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    if (action !== "status") setPending(action)
    setError("")
    const timer = window.setTimeout(() => controller.abort(), action === "pick" ? 130000 : 15000)
    try {
      const next = await request(
        action,
        action === "session" ? data : { ...data, session: session.current },
        controller.signal,
      )
      if (controller !== active.current) return false
      update(next)
      return true
    } catch (e) {
      if (controller !== active.current) return false
      const code = e instanceof Error ? e.message : "OFFLINE"
      setError(Object.hasOwn(messages, code) ? code : "OFFLINE")
      return false
    } finally {
      window.clearTimeout(timer)
      if (controller === active.current) {
        active.current = null
        setPending(null)
      }
    }
  }

  function release() {
    closing.current = true
    active.current?.abort()
    active.current = null
    const id = session.current
    session.current = ""
    if (id) void request("close", { session: id }).catch(() => {})
  }

  useEffect(() => {
    closing.current = false
    setState(undefined)
    void run("session", { conversation, temporary, bookmarks: temporary ? [] : bookmarks(key) })
    // The back/forward cache restores the UI after pagehide released its session.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted && closing.current) retry((n) => n + 1)
    }
    window.addEventListener("pagehide", release)
    window.addEventListener("pageshow", restore)
    return () => {
      window.removeEventListener("pagehide", release)
      window.removeEventListener("pageshow", restore)
      release()
    }
  }, [conversation, temporary, attempt])

  const task = state?.task
  useEffect(() => {
    if (!inProgress(task) || task?.phase === "paused" || pending || error) return
    // Only read snapshots. Lost responses must never replay a start or approval.
    const timer = window.setTimeout(
      () => void run("status"),
      task?.phase === "awaiting" ? 3000 : 240,
    )
    return () => window.clearTimeout(timer)
  }, [state, pending, error])

  return {
    state,
    pending,
    error,
    message: messages[error],
    run,
    release,
    retry: () => retry((n) => n + 1),
    clearError: () => setError(""),
  }
}
