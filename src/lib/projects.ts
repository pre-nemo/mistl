import { useEffect, useRef, useState } from "react"
import { load, save, type Connection } from "./chat"

export type SavedModel = { id: string; target: "Colab" | "Local" | "Server" }
export type Project = {
  id: string
  name: string
  // Empty after an explicit disconnect. The identity checks a future selection
  // but cannot be used to reopen the old directory.
  path: string
  identity: string
  model?: SavedModel | null
  hideModelReminder?: boolean
  useActiveModel?: boolean
}
export type Opened = Pick<Project, "path" | "identity" | "name"> & { session: string }
export type SourceFile = { path: string; text: string; revision: string }
export type Proposal = {
  id: string
  path: string
  before: string
  after: string
  startLine: number
}
type Management = { kind: "add" } | { kind: "rename" | "remove" | "reconnect"; project: Project }
export type EditPreview = {
  path: string
  original: string
  updated: string
  summary?: string
}
type Change = EditPreview & { undo: string; receipt: string }
export type Projects = ReturnType<typeof useProjects>

// Match the server's inactivity window. Only file operations renew it.
const access = new EventTarget()
const idleMs = 30 * 60_000

export function modelPreference(connection: Connection): SavedModel {
  return {
    id: connection.model,
    target: connection.provider === "colab" ? "Colab" : connection.managedJob ? "Local" : "Server",
  }
}

export function sameModel(a?: SavedModel | null, b?: SavedModel) {
  return !!a && a.id === b?.id && a.target === b.target
}

const errors: Record<string, string> = {
  LOCAL_ONLY: "Open Mistl on localhost to use project files.",
  WORKSPACE_INVALID:
    "Choose an accessible project folder. Private and system folders are excluded.",
  WORKSPACE_CHANGED: "The folder moved or changed. Add it again to confirm its location.",
  WORKSPACE_REVOKED: "Folder access ended. Reconnect to try again.",
  PICKER_UNAVAILABLE: "The folder picker couldn’t open. Enter the path instead.",
  PICKER_TIMEOUT: "The picker timed out. Try again or enter the path.",
  PICKER_BUSY: "Finish choosing a folder on your computer first.",
  BUSY: "Close another workspace session and try again.",
  EXPIRED: "Folder access expired. Reconnect to continue.",
  STALE: "This review expired. Request a fresh edit.",
  FILE_DENIED: "This file is protected or unavailable.",
  FILE_ENCODING: "Choose a UTF-8 text file.",
  FILE_TOO_LARGE: "Choose a file up to 64 KB.",
  FILE_CHANGED: "The file changed. Open the latest version before trying again.",
  WRITE_FAILED: "Couldn’t save. Check available space and file permissions.",
  FILE_BUSY: "This file is busy. Try again in a moment.",
  EDIT_INVALID: "The model didn’t return a single matching edit. Try a smaller change.",
  OFFLINE: "Connection lost. Check the file before trying again.",
  MODEL: "The model couldn’t finish this request. Check the connection or try a smaller file.",
  LIMIT: "This request exceeds the context window. Try a smaller file or increase the window.",
}
export function projectError(e: unknown) {
  const code = e instanceof Error ? e.message : ""
  return Object.hasOwn(errors, code) ? errors[code] : "Couldn’t complete this step. Try again."
}
export async function projectApi<T>(
  action: string,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  if (action !== "close" && "session" in body)
    access.dispatchEvent(new CustomEvent("use", { detail: body.session }))
  let response
  try {
    response = await fetch("/api/projects/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: action === "close",
      signal,
    })
  } catch {
    throw Error("OFFLINE")
  }
  const value = await response.json().catch(() => null)
  if (!response.ok || !value) throw Error(value?.error || "OFFLINE")
  return value
}
export async function closeSession(session: string) {
  if (!session) return true
  try {
    const result = await projectApi<{ ok: boolean }>(
      "close",
      { session },
      AbortSignal.timeout(8000),
    )
    return result.ok === true
  } catch (error) {
    // A lost acknowledgement can leave the browser retrying a completed close.
    return error instanceof Error && error.message === "EXPIRED"
  }
}

export function useProjects() {
  const [items, setItems] = useState(() => load<Project[]>("projects", []))
  const [active, setActive] = useState<string>()
  const current = items.find((item) => item.id === active)
  const [manage, show] = useState<Management>()
  const [session, setSession] = useState("")
  const [file, selectFile] = useState<SourceFile>()
  const [mode, setMode] = useState<"read" | "edit">("edit")
  const [previewPath, previewFile] = useState<string>()
  const [browse, setBrowse] = useState(false)
  const [changes, setChanges] = useState<Change[]>([])
  const [activeEdit, openEdit] = useState("")
  const [storageError, setStorageError] = useState(false)
  const [releasePrompt, promptRelease] = useState<{
    leave: () => void
    cancel?: () => void
    unlink?: boolean
  }>()
  const [notice, notify] = useState("")
  const pending = useRef<AbortController | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState<string[]>([])
  const [retrying, setRetrying] = useState(false)
  const synced = useRef(items)
  useEffect(() => {
    if (!session) return
    let timer: number
    function renew(event?: Event) {
      if (event && (event as CustomEvent).detail !== session) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        releaseAccess()
        notify("Folder access expired. Open Files to reconnect.")
      }, idleMs)
    }
    renew()
    access.addEventListener("use", renew)
    return () => {
      access.removeEventListener("use", renew)
      window.clearTimeout(timer)
    }
  }, [session])
  useEffect(() => {
    if (synced.current === items) return
    const ok = save("projects", items)
    if (ok) synced.current = items
    setStorageError(!ok)
  }, [items])
  // A second tab can have an explorer, selection or review for this folder.
  // Drop its capability too. Never echo incoming storage events back to disk.
  useEffect(() => {
    function sync() {
      const next = load<Project[]>("projects", [])
      if (!Array.isArray(next)) return
      const selected = next.find((item) => item.id === active)
      if (current?.path && (!selected?.path || selected.identity !== current.identity)) {
        releaseAccess()
        promptRelease(undefined)
        show(undefined)
      }
      synced.current = next
      setItems(next)
    }
    function storage(event: StorageEvent) {
      if (event.key === "mistl.projects" || event.key === null) sync()
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) sync()
    }
    window.addEventListener("storage", storage)
    window.addEventListener("pageshow", restore)
    return () => {
      window.removeEventListener("storage", storage)
      window.removeEventListener("pageshow", restore)
    }
  }, [active, current, session])
  useEffect(() => {
    const hide = () => {
      releaseAccess()
      for (const id of unconfirmed) void closeSession(id)
    }
    window.addEventListener("pagehide", hide)
    return () => window.removeEventListener("pagehide", hide)
  }, [session, unconfirmed])
  function replace(project: Project) {
    setItems((old) =>
      old.some((p) => p.id === project.id)
        ? old.map((p) => (p.id === project.id ? project : p))
        : [project, ...old],
    )
  }
  function remmistlModel(id: string, model: SavedModel) {
    setItems((old) =>
      old.map((item) => (item.id === id && item.model === undefined ? { ...item, model } : item)),
    )
  }
  function resetTask() {
    openEdit("")
    pending.current?.abort()
    pending.current = null
    setConnecting(false)
    selectFile(undefined)
    setBrowse(false)
    setMode("edit")
    notify("")
  }
  // Expiry ends access without navigating. Leaving a workspace must also
  // clear the active project and conversation through App.switchChat.
  function releaseAccess() {
    resetTask()
    if (session)
      void closeSession(session).then((closed) => {
        if (!closed) setUnconfirmed((old) => [...new Set([...old, session])])
      })
    setSession("")
    setChanges([])
  }
  async function retryClose() {
    if (retrying) return
    setRetrying(true)
    const closed = await Promise.all(unconfirmed.map(closeSession))
    const confirmed = new Set(unconfirmed.filter((_, i) => closed[i]))
    setUnconfirmed((old) => old.filter((key) => !confirmed.has(key)))
    setRetrying(false)
  }
  function confirmLeave(fn: () => void, cancel?: () => void) {
    if (changes.length) promptRelease({ leave: fn, cancel })
    else fn()
  }
  function detach(leave: () => void) {
    const finish = () => {
      setItems((old) => old.map((item) => (item.id === active ? { ...item, path: "" } : item)))
      leave()
    }
    if (changes.length) promptRelease({ leave: finish, unlink: true })
    else finish()
  }
  function reconnect(folder: Project, access: string) {
    if (current?.id !== folder.id || current.path || folder.identity !== current.identity) {
      void closeSession(access)
      return
    }
    replace({ ...current, path: folder.path })
    setSession(access)
    setBrowse(true)
    notify("")
  }
  function activate(id?: string, access?: string) {
    if (active !== id || access) {
      releaseAccess()
      setActive(id)
      setSession(access || "")
    } else resetTask()
  }
  async function explore(path?: string) {
    if (!current || pending.current) return
    previewFile(path)
    if (!current.path) {
      show({ kind: "reconnect", project: current })
      return
    }
    notify("")
    if (session) {
      setBrowse(true)
      return
    }
    const controller = new AbortController()
    pending.current = controller
    setConnecting(true)
    try {
      const { path, identity } = current
      const result = await projectApi<Opened>("open", { path, identity }, controller.signal)
      if (controller.signal.aborted) {
        closeSession(result.session)
        return
      }
      setSession(result.session)
      setBrowse(true)
    } catch (e) {
      if (!controller.signal.aborted) notify(projectError(e))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setConnecting(false)
      }
    }
  }
  return {
    items,
    current,
    manage,
    show,
    replace,
    remmistlModel,
    remove: (id: string) => setItems((old) => old.filter((p) => p.id !== id)),
    activate,
    detach,
    reconnect,
    releaseAccess,
    closeFailed: unconfirmed.length > 0,
    retryClose,
    retrying,
    session,
    changes,
    setChanges,
    activeEdit,
    openEdit,
    storageError,
    confirmLeave,
    releasePrompt,
    promptRelease,
    notice,
    notify,
    file,
    selectFile,
    browse,
    previewPath,
    setBrowse,
    mode,
    setMode,
    explore,
    connecting,
  }
}
