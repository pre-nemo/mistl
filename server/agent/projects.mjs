import { randomUUID } from "node:crypto"
import { localRequest } from "../model-api.mjs"
import { pickFolder } from "./picker.mjs"
import { openWorkspace } from "./workspace.mjs"

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const idleMs = 30 * 60_000
const reviewMs = 2 * 60_000
const knownErrors = new Set([
  "WORKSPACE_INVALID",
  "WORKSPACE_CHANGED",
  "WORKSPACE_REVOKED",
  "PICKER_UNAVAILABLE",
  "PICKER_BUSY",
  "PICKER_TIMEOUT",
  "FILE_DENIED",
  "FILE_CHANGED",
  "FILE_TOO_LARGE",
  "FILE_ENCODING",
  "EDIT_INVALID",
  "WRITE_FAILED",
  "FILE_BUSY",
])

const id = (value) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)
const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
const string = (value) => typeof value === "string" && value.isWellFormed()
const path = (value) => string(value) && value.length > 0 && value.length <= 4096
const fragment = (value) => string(value) && Buffer.byteLength(value) <= 64 * 1024
const routes = new Map([
  ["/open", { path: (v) => v === null || path(v), identity: (v) => v === null || digest(v) }],
  ["/list", { session: id, path: (v) => v === "" || path(v) }],
  ["/read", { session: id, path }],
  ["/prepare", { session: id, path, revision: digest, before: fragment, after: fragment }],
  ["/discard", { session: id, id }],
  ["/apply", { session: id, id }],
  ["/undo", { session: id, undo: id }],
  ["/close", { session: id }],
])

function reject(code = "INVALID_REQUEST", status = 400) {
  throw Object.assign(new Error(code), { publicCode: code, status })
}

async function parse(req) {
  const schema = routes.get(req.url)
  if (!schema) reject("INVALID_REQUEST", 404)
  const limit = req.url === "/prepare" ? 320 * 1024 : 24 * 1024
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) reject("REQUEST_TOO_LARGE", 413)
    chunks.push(chunk)
  }
  let data, raw
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
    data = JSON.parse(raw)
  } catch {
    reject()
  }
  // All requests are flat. Count separators outside strings to detect duplicate
  // keys, including escaped keys that would silently replace earlier values.
  const fields = Object.entries(schema)
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).length !== fields.length ||
    !fields.every(([key, check]) => Object.hasOwn(data, key) && check(data[key])) ||
    raw.match(/"(?:\\.|[^"\\])*"|:/g)?.filter((token) => token === ":").length !== fields.length
  )
    reject()
  return data
}

function retain(map, key, value, cap) {
  map.delete(key)
  map.set(key, value)
  if (map.size > cap) map.delete(map.keys().next().value)
}

// Sessions, file revisions, proposed changes and undo snapshots stay in memory.
// The client never supplies a path or replacement text to a write endpoint.
export function createProjectsApi({
  open = openWorkspace,
  pick = pickFolder,
  now = Date.now,
} = {}) {
  const sessions = new Map()
  const shutdown = new AbortController()
  let opening = 0
  // Two selected roots can overlap. Serialize commits even across tabs.
  let writing = false

  function drop(session) {
    sessions.delete(session.id)
    session.stop.abort()
    session.folder.revoke()
    session.proposal = null
    session.undos.clear()
    session.reads.clear()
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (now() - session.touched >= idleMs) drop(session)
      else if (session.proposal && now() >= session.proposal.expires) session.proposal = null
    }
  }, 30_000)
  sweep.unref()

  async function begin(input, signal) {
    if (sessions.size + opening >= 32) reject("BUSY", 429)
    opening++
    let folder
    try {
      const path = input.path ?? (await pick(signal))
      signal.throwIfAborted()
      if (!path) return { cancelled: true }
      folder = await open(path)
      signal.throwIfAborted()
      const { name, identity } = folder
      if (input.identity !== null && input.identity !== identity) reject("WORKSPACE_CHANGED", 409)
      const id = randomUUID()
      sessions.set(id, {
        id,
        folder,
        touched: now(),
        stop: new AbortController(),
        reads: new Map(),
        undos: new Map(),
        proposal: null,
        reviewing: false,
      })
      return { session: id, name, identity, path }
    } catch (error) {
      folder?.revoke()
      throw error
    } finally {
      opening--
    }
  }

  async function run(route, data, request) {
    request.throwIfAborted()
    if (route === "/open") return begin(data, request)
    const session = sessions.get(data.session)
    if (!session) reject("EXPIRED", 410)
    if (now() - session.touched >= idleMs) {
      drop(session)
      reject("EXPIRED", 410)
    }
    session.touched = now()
    if (route === "/close") {
      drop(session)
      return { ok: true }
    }
    const signal = AbortSignal.any([session.stop.signal, request])
    const { folder, reads, undos } = session
    if (route === "/list") {
      const { entries, limited } = await folder.list(data.path, { signal })
      signal.throwIfAborted()
      return {
        entries: entries.map(({ name, path, directory }) => ({ name, path, directory })),
        limited,
      }
    }
    if (route === "/read") {
      const { path, text, revision } = await folder.read(data.path, { signal })
      signal.throwIfAborted()
      retain(reads, path, revision, 32)
      return { path, text, revision }
    }
    if (session.reviewing || (writing && route !== "/discard")) reject("FILE_BUSY", 409)
    if (route === "/prepare") {
      session.proposal = null
      if (reads.get(data.path) !== data.revision) reject("FILE_CHANGED", 409)
      session.reviewing = true
      try {
        const edit = await folder.prepare(data.path, data.revision, data.before, data.after, {
          signal,
        })
        signal.throwIfAborted()
        const id = randomUUID()
        session.proposal = { id, edit, expires: now() + reviewMs }
        const { path, before, after, startLine } = edit
        return { id, path, before, after, startLine }
      } finally {
        session.reviewing = false
      }
    }
    // Consume approval before the first await so repeated clicks cannot replay it.
    if (route === "/apply" || route === "/discard") {
      const proposal = session.proposal
      if (!proposal || proposal.id !== data.id) reject("STALE", 409)
      session.proposal = null
      if (route === "/discard") return { ok: true }
      if (now() >= proposal.expires) reject("STALE", 409)
      writing = true
      try {
        const result = await proposal.edit.apply({ signal })
        signal.throwIfAborted()
        reads.delete(proposal.edit.path)
        // Replacing a file also replaces its filesystem identity. Older undo
        // snapshots for that path can no longer be safely restored.
        for (const [key, record] of undos) if (record.path === proposal.edit.path) undos.delete(key)
        const undo = randomUUID()
        retain(undos, undo, { path: proposal.edit.path, revert: result.undo }, 5)
        return { undo }
      } finally {
        writing = false
      }
    }
    if (route === "/undo") {
      const record = undos.get(data.undo)
      if (!record) reject("STALE", 409)
      undos.delete(data.undo)
      session.proposal = null
      writing = true
      try {
        await record.revert({ signal })
        signal.throwIfAborted()
        reads.delete(record.path)
        return { ok: true }
      } finally {
        writing = false
      }
    }
    reject()
  }

  async function middleware(req, res) {
    function send(status, body) {
      if (res.destroyed) return
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      })
      res.end(JSON.stringify(body))
    }
    const site = req.headers["sec-fetch-site"]
    if (
      !localRequest(req) ||
      !loopback.has(req.socket.remoteAddress) ||
      (site && site !== "same-origin") ||
      req.headers.forwarded ||
      req.headers["x-forwarded-for"]
    )
      return send(403, { error: "LOCAL_ONLY" })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, shutdown.signal])
    res.once("close", () => controller.abort())
    try {
      const result = await run(req.url, await parse(req), signal)
      send(200, result)
    } catch (error) {
      const code =
        error.publicCode ??
        (knownErrors.has(error.code)
          ? error.code
          : signal.aborted || error.name === "AbortError"
            ? "STOPPED"
            : "FAILED")
      send(error.publicCode ? error.status : 400, { error: code })
    }
  }

  function close() {
    clearInterval(sweep)
    shutdown.abort()
    for (const session of sessions.values()) drop(session)
  }
  return { middleware, close }
}
