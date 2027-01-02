import { randomUUID } from "node:crypto"
import { localRequest } from "../model-api.mjs"
import { createRuntime } from "./runtime.mjs"
import { openWorkspace } from "./workspace.mjs"
import { pickFolder } from "./picker.mjs"

const addresses = new Set(["::1", "127.0.0.1", "::ffff:127.0.0.1"])
const token = (value) => typeof value === "string" && /^[a-f0-9-]{32,48}$/i.test(value)
const ttl = 15 * 60_000
const inputs = new Map([
  ["/session", ["conversation", "temporary", "bookmarks"]],
  ["/inspect", ["session", "path"]],
  ["/recent", ["session", "id"]],
  ["/forget", ["session", "id"]],
  ["/start", ["session", "previous", "scenario"]],
  ["/decide", ["session", "task", "proposal", "allow"]],
  ["/stop", ["session", "task"]],
  ...["/pick", "/revoke", "/status", "/close"].map((route) => [route, ["session"]]),
])
const errorCodes = new Set([
  "WORKSPACE_BUSY",
  "WORKSPACE_INVALID",
  "WORKSPACE_CHANGED",
  "WORKSPACE_REVOKED",
  "PICKER_UNAVAILABLE",
  "PICKER_BUSY",
  "PICKER_TIMEOUT",
])

function reject(code = "INVALID_REQUEST", status = 400) {
  throw Object.assign(new Error(code), { publicCode: code, status })
}

async function parse(req) {
  const fields = inputs.get(req.url)
  if (!fields) reject("INVALID_REQUEST", 404)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16_384) reject("REQUEST_TOO_LARGE", 413)
    chunks.push(chunk)
  }
  let data
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    reject()
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) reject()
  if (
    Object.keys(data).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(data, key))
  )
    reject()
  return data
}

// A preview owns one simulation. Folder handles never enter the runtime.
// Recent references are hints, never grants: every check reopens the root.
export function createAgentApi({
  open = openWorkspace,
  pick = pickFolder,
  runtime = createRuntime,
} = {}) {
  const sessions = new Map()
  const recent = new Map()

  function revoke(session) {
    session.pending?.abort()
    session.pending = null
    session.folder?.revoke()
    session.folder = null
    session.current = null
  }
  function drop(session) {
    revoke(session)
    session.runtime.dispose()
    sessions.delete(session.id)
  }
  const sweep = setInterval(() => {
    for (const session of sessions.values()) if (Date.now() - session.touched > ttl) drop(session)
  }, 30_000)
  sweep.unref()

  function begin({ conversation, temporary, bookmarks }) {
    if (
      !token(conversation) ||
      typeof temporary !== "boolean" ||
      !Array.isArray(bookmarks) ||
      bookmarks.length > 3 ||
      !bookmarks.every(token)
    )
      reject()
    if (sessions.size >= 32) reject("BUSY", 429)
    const session = {
      id: randomUUID(),
      conversation,
      temporary,
      touched: Date.now(),
      runtime: runtime(),
      current: null,
      pending: null,
      folder: null,
      bookmarks: temporary
        ? []
        : [...new Set(bookmarks)].filter((id) => recent.get(id)?.conversation === conversation),
    }
    sessions.set(session.id, session)
    return session
  }

  function state(session) {
    return {
      session: session.id,
      task: session.runtime.snapshot(),
      current: session.current,
      recent: session.bookmarks.flatMap((id) => {
        const item = recent.get(id)
        return item ? [{ id, name: item.name }] : []
      }),
    }
  }

  function remember(session, path, folder) {
    if (session.temporary) return null
    const id = session.bookmarks.find((key) => recent.get(key)?.path === path) ?? randomUUID()
    recent.delete(id)
    recent.set(id, {
      path,
      name: folder.name,
      identity: folder.identity,
      conversation: session.conversation,
    })
    if (recent.size > 96) recent.delete(recent.keys().next().value)
    session.bookmarks = [id, ...session.bookmarks.filter((key) => key !== id)]
    if (session.bookmarks.length > 3) recent.delete(session.bookmarks.pop())
    return id
  }

  async function inspect(session, source, data, res) {
    if (session.pending) reject("WORKSPACE_BUSY", 409)
    if (
      source === "/inspect" &&
      (typeof data.path !== "string" || !data.path || data.path.length > 4096)
    )
      reject()
    const record =
      source === "/recent" && session.bookmarks.includes(data.id) && recent.get(data.id)
    if (source === "/recent" && !record) reject("WORKSPACE_CHANGED", 409)
    const controller = new AbortController()
    const { signal } = controller
    const abort = () => controller.abort()
    res.once("close", abort)
    session.pending = controller
    let folder
    try {
      const path = source === "/pick" ? await pick(signal) : record ? record.path : data.path
      signal.throwIfAborted()
      if (source === "/pick" && !path) return
      // Invalidate any outstanding approvals and old handles before switching.
      session.runtime.cancel()
      session.folder?.revoke()
      session.folder = session.current = null
      folder = await open(path)
      signal.throwIfAborted()
      if (record && record.identity !== folder.identity) reject("WORKSPACE_CHANGED", 409)
      const { files, folders, limited } = await folder.inspect({ signal })
      signal.throwIfAborted()
      session.current = {
        id: remember(session, path, folder),
        name: folder.name,
        path,
        files,
        folders,
        limited,
      }
      session.folder = folder
    } finally {
      if (session.folder !== folder) folder?.revoke()
      if (session.pending === controller) session.pending = null
      res.off("close", abort)
    }
  }

  async function middleware(req, res) {
    const send = (status, value) => {
      if (res.destroyed) return
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(value))
    }
    if (!localRequest(req) || !addresses.has(req.socket.remoteAddress))
      return send(403, { error: "LOCAL_ONLY" })
    try {
      const data = await parse(req)
      if (res.destroyed) return
      if (req.url === "/session") return send(200, state(begin(data)))
      const session = sessions.get(data.session)
      if (!session) reject("EXPIRED", 410)
      if (Date.now() - session.touched > ttl) {
        drop(session)
        reject("EXPIRED", 410)
      }
      session.touched = Date.now()
      if (req.url === "/close") {
        drop(session)
        return send(200, {})
      }
      const task = session.runtime.snapshot()
      const active = task && !["completed", "cancelled", "failed"].includes(task.phase)
      switch (req.url) {
        case "/status":
          break
        case "/start":
          if (session.pending || active || (task?.id ?? null) !== data.previous)
            reject("STALE", 409)
          if (!["demo", "repeat", "interrupted", "malformed", "unknown"].includes(data.scenario))
            reject()
          revoke(session)
          session.runtime.start(data.scenario)
          break
        case "/decide":
          if (
            !task?.proposal ||
            task.id !== data.task ||
            task.proposal.id !== data.proposal ||
            typeof data.allow !== "boolean"
          )
            reject("STALE", 409)
          session.runtime.decide(data.proposal, data.allow)
          break
        case "/stop":
          if (!task || task.id !== data.task) reject("STALE", 409)
          session.runtime.cancel()
          break
        case "/inspect":
        case "/recent":
        case "/pick":
          if (active) reject("STALE", 409)
          await inspect(session, req.url, data, res)
          break
        case "/revoke":
          session.runtime.cancel()
          revoke(session)
          break
        case "/forget":
          if (!session.bookmarks.includes(data.id)) reject()
          if (session.current?.id === data.id || session.pending) revoke(session)
          recent.delete(data.id)
          session.bookmarks = session.bookmarks.filter((id) => id !== data.id)
          break
        default:
          reject("INVALID_REQUEST", 404)
      }
      send(200, state(session))
    } catch (error) {
      const code =
        error.publicCode ||
        (errorCodes.has(error.code)
          ? error.code
          : error.name === "AbortError"
            ? "STOPPED"
            : "FAILED")
      send(error.publicCode ? error.status : 400, { error: code })
    }
  }
  function close() {
    clearInterval(sweep)
    for (const session of sessions.values()) drop(session)
    recent.clear()
  }
  return { middleware, close }
}
