// Local-only HTTP + SSE API for Mistl's autonomous workspace agent.
// Mounted at /api/workspace-agent alongside existing /api/projects and /api/agent.
// Enforces same-origin loopback checks, session binding, revocation, and zero credential leaks.
import { randomUUID } from "node:crypto"
import { localRequest } from "../model-api.mjs"
import { openWorkspace } from "./workspace.mjs"
import { pickFolder } from "./picker.mjs"
import { createJournal } from "./journal.mjs"
import { createPermissionManager } from "./permissions.mjs"
import { createAgentEngine } from "./engine.mjs"
import { createInferenceBridge } from "./inference-bridge.mjs"
import { createCapabilityStore, selectAdapterMode } from "./capabilities.mjs"
import { estimateBenchmarkCost, runSyntheticBenchmark } from "./benchmark.mjs"
import { createTerminalRunner } from "./terminal.mjs"
import {
  createWebSearcher,
  loadSearchConfig,
  publicSearchConfig,
  saveSearchConfig,
} from "./web-search.mjs"

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const IDLE_TTL_MS = 30 * 60_000
const MAX_SESSIONS = 24
const UUID_RE = /^[0-9a-f-]{36}$/i

function isLocalGet(req) {
  return (
    req.method === "GET" &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || "") &&
    (!req.headers.origin || req.headers.origin === "http://" + req.headers.host)
  )
}

function fail(code = "INVALID_REQUEST", status = 400, message = "") {
  return Object.assign(new Error(message || code), { publicCode: code, status })
}

async function readJsonBody(req, limit = 512 * 1024) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw fail("REQUEST_TOO_LARGE", 413)
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error()
    return data
  } catch {
    throw fail("INVALID_REQUEST", 400)
  }
}

/**
 * @param {object} [options]
 * @param {any} [options.colabRunner]
 * @param {any} [options.localRunner]
 * @param {any} [options.open]
 * @param {any} [options.pick]
 * @param {any} [options.inference]
 * @param {any} [options.terminalRunner]
 * @param {any} [options.webSearcher]
 * @param {any} [options.capabilityStore]
 */
export function createWorkspaceAgentApi({
  colabRunner = null,
  localRunner = null,
  open = openWorkspace,
  pick = pickFolder,
  inference = null,
  terminalRunner = createTerminalRunner(),
  webSearcher = createWebSearcher({ getConfig: () => loadSearchConfig() }),
  capabilityStore = createCapabilityStore(),
} = {}) {
  const bridge = inference || createInferenceBridge({ colabRunner, localRunner })
  const sessions = new Map()
  let activeBenchmark = null // { id, controller, status }

  function drop(session) {
    if (!sessions.has(session.id)) return
    sessions.delete(session.id)
    session.engine.dispose()
    session.permissions.revokeAll()
    session.workspace?.revoke()
    session.journal.clear()
    for (const res of session.streams) {
      if (!res.destroyed) res.end()
    }
    session.streams.clear()
  }

  const ACTIVE_STATES = new Set([
    "planning",
    "discovering",
    "reading",
    "executing",
    "reviewing",
    "verifying",
    "awaiting_approval",
    "evaluating",
    "paused",
  ])

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const session of sessions.values()) {
      const snap = session.engine.snapshot()
      const running = ACTIVE_STATES.has(snap.state)
      if (!running && now - session.touched >= IDLE_TTL_MS) drop(session)
    }
  }, 30_000)
  sweep.unref()

  function getSession(id) {
    if (typeof id !== "string" || !UUID_RE.test(id)) throw fail("EXPIRED", 410)
    const session = sessions.get(id)
    if (!session) throw fail("EXPIRED", 410)
    session.touched = Date.now()
    return session
  }

  function handleSse(req, res, sessionId) {
    let session
    try {
      session = getSession(sessionId)
    } catch {
      res.writeHead(410, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "EXPIRED" }))
      return
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    })
    res.write(`data: ${JSON.stringify({ type: "snapshot", payload: session.engine.snapshot() })}\n\n`)
    session.streams.add(res)
    const heartbeat = setInterval(() => {
      if (!res.destroyed) res.write(": keepalive\n\n")
    }, 20_000)
    heartbeat.unref()
    const unsub = session.engine.subscribe((event) => {
      if (res.destroyed) return
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    })
    req.once("close", () => {
      clearInterval(heartbeat)
      unsub()
      session.streams.delete(res)
    })
  }

  async function middleware(req, res) {
    const send = (status, body) => {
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
      !loopback.has(req.socket.remoteAddress) ||
      (site && site !== "same-origin") ||
      req.headers.forwarded ||
      req.headers["x-forwarded-for"]
    ) {
      return send(403, { error: "LOCAL_ONLY" })
    }

    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1")
    const route = parsedUrl.pathname

    if (route === "/events" && req.method === "GET") {
      if (!isLocalGet(req)) return send(403, { error: "LOCAL_ONLY" })
      return handleSse(req, res, parsedUrl.searchParams.get("session") || "")
    }

    if (!localRequest(req)) return send(403, { error: "LOCAL_ONLY" })

    const abort = new AbortController()
    res.once("close", () => abort.abort())

    try {
      const data = await readJsonBody(req)

      if (route === "/search-config") {
        if (data.action === "get") {
          return send(200, publicSearchConfig())
        }
        const saved = await saveSearchConfig({
          provider: data.provider,
          searxngUrl: data.searxngUrl,
          braveApiKey: typeof data.braveApiKey === "string" && data.braveApiKey.trim() ? data.braveApiKey : undefined,
          tavilyApiKey: typeof data.tavilyApiKey === "string" && data.tavilyApiKey.trim() ? data.tavilyApiKey : undefined,
          clearBraveKey: data.clearBraveKey === true,
          clearTavilyKey: data.clearTavilyKey === true,
        })
        return send(200, saved)
      }

      if (route === "/open") {
        if (sessions.size >= MAX_SESSIONS) {
          const evictable = [...sessions.values()]
            .filter((s) => !ACTIVE_STATES.has(s.engine.snapshot().state))
            .sort((a, b) => a.touched - b.touched)
          while (sessions.size >= MAX_SESSIONS && evictable.length > 0) {
            drop(evictable.shift())
          }
          if (sessions.size >= MAX_SESSIONS) throw fail("BUSY", 429)
        }
        const isChatMode = data.mode === "chat"
        if (isChatMode) {
          const id = randomUUID()
          const permissions = createPermissionManager({
            workspaceMode: "read_only",
            terminalMode: "off",
            webMode: data.permissions?.webMode || "ask",
          })
          const journal = createJournal()
          const engine = createAgentEngine({
            sessionId: id,
            workspace: null,
            permissions,
            journal,
            inference: bridge,
            terminalRunner: null,
            webSearcher,
          })
          const session = {
            id,
            mode: "chat",
            conversationId: typeof data.conversationId === "string" ? data.conversationId : "",
            projectId: "",
            folderPath: "",
            workspace: null,
            permissions,
            journal,
            engine,
            touched: Date.now(),
            streams: new Set(),
          }
          sessions.set(id, session)
          return send(200, {
            session: id,
            mode: "chat",
            conversationId: session.conversationId,
            projectId: "",
            name: "",
            identity: "chat",
            path: "",
            task: engine.snapshot(),
          })
        }
        const folderPath = data.path ?? (await pick(abort.signal))
        if (!folderPath) return send(200, { cancelled: true })
        const workspace = await open(folderPath)
        if (data.identity && data.identity !== workspace.identity) {
          workspace.revoke()
          throw fail("WORKSPACE_CHANGED", 409)
        }
        const id = randomUUID()
        const permissions = createPermissionManager(data.permissions || {})
        const journal = createJournal()
        const engine = createAgentEngine({
          sessionId: id,
          workspace,
          permissions,
          journal,
          inference: bridge,
          terminalRunner,
          webSearcher,
        })
        const session = {
          id,
          mode: "workspace",
          conversationId: typeof data.conversationId === "string" ? data.conversationId : "",
          projectId: typeof data.projectId === "string" ? data.projectId : "",
          folderPath,
          workspace,
          permissions,
          journal,
          engine,
          touched: Date.now(),
          streams: new Set(),
        }
        sessions.set(id, session)
        return send(200, {
          session: id,
          mode: "workspace",
          conversationId: session.conversationId,
          projectId: session.projectId,
          name: workspace.name,
          identity: workspace.identity,
          path: folderPath,
          task: engine.snapshot(),
        })
      }

      if (route === "/sessions") {
        // Return active/reconnectable local agent sessions for page-refresh recovery
        // without exposing raw file contents or credentials.
        const list = []
        for (const s of sessions.values()) {
          const snap = s.engine.snapshot()
          list.push({
            session: s.id,
            mode: s.mode || (s.workspace ? "workspace" : "chat"),
            conversationId: s.conversationId,
            projectId: s.projectId,
            name: s.workspace?.name || "",
            identity: s.workspace?.identity || "chat",
            state: snap.state,
            outcome: snap.outcome || null,
            hasPendingApproval: Boolean(snap.pendingApproval),
            task: snap,
          })
        }
        return send(200, { sessions: list })
      }

      if (route === "/reconnect") {
        const s = getSession(data.session)
        const ident = s.workspace?.identity || "chat"
        if (data.identity && data.identity !== ident) {
          throw fail("WORKSPACE_CHANGED", 409)
        }
        return send(200, {
          session: s.id,
          mode: s.mode || (s.workspace ? "workspace" : "chat"),
          conversationId: s.conversationId,
          projectId: s.projectId,
          name: s.workspace?.name || "",
          identity: ident,
          task: s.engine.snapshot(),
          permissions: s.permissions.snapshot(),
        })
      }

      if (route === "/capabilities") {
        const runtimeCaps = bridge.getRuntimeCapabilities?.(data.profile || {}) || {}
        const profile = { ...runtimeCaps, ...(data.profile || {}) }
        const cap = await capabilityStore.get(profile)
        const estimate = estimateBenchmarkCost({
          provider: profile.provider || "local",
          accelerator: profile.accelerator || "T4",
        })
        return send(200, {
          ...cap,
          benchmarkEstimate: estimate,
          benchmarkRunning: activeBenchmark ? activeBenchmark.status : null,
        })
      }

      if (route === "/benchmark/status") {
        return send(200, { benchmark: activeBenchmark ? activeBenchmark.status : null })
      }

      if (route === "/benchmark/stop") {
        if (activeBenchmark) {
          activeBenchmark.controller.abort()
        }
        return send(200, { ok: true })
      }

      if (route === "/benchmark/start") {
        if (activeBenchmark?.status?.running) throw fail("BENCHMARK_BUSY", 409)
        const { profile: rawProfile = {}, target } = data
        if (!target || typeof target.model !== "string") throw fail("INVALID_REQUEST", 400)
        const runtimeCaps = bridge.getRuntimeCapabilities?.(target) || {}
        const profile = { ...runtimeCaps, ...rawProfile, modelId: target.model, provider: target.provider }
        const controller = new AbortController()
        const capInfo = await capabilityStore.get(profile)
        const adapterMode = profile.adapterMode || capInfo.adapterMode || selectAdapterMode(profile)
        const sampling = capInfo.sampling || null
        const runId = randomUUID()
        activeBenchmark = {
          id: runId,
          controller,
          status: {
            id: runId,
            running: true,
            index: 0,
            total: 20,
            taskId: "",
            category: "",
            result: null,
            capability: null,
            error: "",
          },
        }
        void (async () => {
          try {
            const result = await runSyntheticBenchmark({
              adapterMode,
              signal: controller.signal,
              onProgress: (p) => {
                if (activeBenchmark?.id === runId) {
                  activeBenchmark.status = { ...activeBenchmark.status, ...p }
                }
              },
              completeTurn: ({ messages, adapterPayload, signal }) =>
                bridge.completeTurn({ target, messages, adapterPayload, sampling, signal }),
            })
            const capability = await capabilityStore.recordBenchmark(
              { ...profile, adapterMode },
              result,
            )
            if (activeBenchmark?.id === runId) {
              activeBenchmark.status = {
                ...activeBenchmark.status,
                running: false,
                result,
                capability,
              }
            }
          } catch (err) {
            if (activeBenchmark?.id === runId) {
              activeBenchmark.status = {
                ...activeBenchmark.status,
                running: false,
                error:
                  err?.name === "AbortError"
                    ? "Benchmark cancelled."
                    : err?.message || "Benchmark failed.",
              }
            }
          }
        })()
        return send(200, { benchmark: activeBenchmark.status })
      }

      // Retrieval is deliberately separate from execution. Regular chat never needs a folder,
      // model credentials, an agent loop, or conversation history for a public lookup.
      if (route === "/retrieve") {
        const bound = data.session !== undefined ? getSession(data.session) : null
        const policy = bound?.permissions ?? createPermissionManager({webMode:data.mode})
        const decision = policy.evaluate({tool:data.url ? "fetch_page":"web_search",permissionClass:"web",taskId:randomUUID()})
        if (decision.decision === "deny" || (decision.decision === "ask" && data.approved !== true))
          throw fail("WEB_DISABLED",403,"Web access needs permission.")
        const {url, query} = data
        if (!webSearcher || !((typeof url === "string" && url.length <= 1800 && url && query===undefined) ||
          (typeof query === "string" && query.trim() && query.length<=300 && url===undefined)))
          throw fail()
        try {
          const generation = policy.snapshot().generation
          const signal = abort.signal
          const reqLimit = Number.isSafeInteger(data.limit) ? Math.min(25, Math.max(1, data.limit)) : 10
          const page = url ? await webSearcher.fetchPage(url,{signal}) : null
          const search = page ? null : await webSearcher.search(query,{limit:reqLimit,signal})
          const sources = page ? [{...page,snippet:page.excerpt}] : search.results
          const citations = sources.filter(s => /^https?:\/\//i.test(s.url) && (s.title || s.snippet))
            .map((s,i)=>({id:i+1,title:s.title,source:s.source,publishedAt:s.publishedAt,url:s.url,domain:s.domain,snippet:s.snippet?.slice(0,460),fetchedAt:page?.fetchedAt || search?.fetchedAt}))
          if(!citations.length || (page && !page.text?.trim())) throw fail("NO_RESULTS",404,"No readable web sources found.")
          if(bound && (!sessions.has(bound.id) || policy.snapshot().generation !== generation || policy.snapshot().webMode==="off"))
            throw fail("WEB_DISABLED",403,"Web access needs permission.")
          return send(200,{citations,excerpt:page?.text})
        } catch(err) {
          if(err.publicCode) throw err
          throw fail("RETRIEVAL_FAILED",502,url?"Couldn’t read this public page.":"Web search is unavailable.")
        }
      }

      const session = getSession(data.session)

      if (route === "/close") {
        drop(session)
        return send(200, { ok: true })
      }

      if (route === "/status") {
        return send(200, { task: session.engine.snapshot() })
      }

      if (route === "/permissions") {
        if (data.revokeAll === true) {
          session.engine.cancel()
          const next = session.permissions.revokeAll()
          return send(200, { permissions: next, task: session.engine.snapshot() })
        }
        const before = session.permissions.snapshot()
        const next = session.permissions.update(data.patch || {})
        // Cancel in-flight tool work before a stale proposal can be accepted.
        if (next.generation !== before.generation) session.engine.cancel()
        return send(200, { permissions: next, task: session.engine.snapshot() })
      }

      if (route === "/start") {
        const {
          goal,
          history = [],
          target,
          profile: rawProfile = {},
          userInstructions = "",
          contextLimit = 8192,
          replyLimit = 2048,
        } = data
        if (!target || typeof target.model !== "string") throw fail("INVALID_REQUEST", 400)
        const runtimeCaps = bridge.getRuntimeCapabilities?.(target) || {}
        const profile = {
          ...runtimeCaps,
          ...rawProfile,
          modelId: target.model,
          provider: target.provider,
          contextSize: contextLimit,
        }
        const cap = await capabilityStore.get(profile)
        const adapterMode = profile.adapterMode || cap.adapterMode || selectAdapterMode(profile)
        const snap = session.engine.start({
          inspectOnly: data.scope?.inspectOnly === true,
          offline: data.scope?.offline === true,
          forceTool: typeof data.scope?.forceTool === "string" ? data.scope.forceTool : "",
          goal,
          history,
          target,
          adapterMode,
          sampling: cap.sampling || null,
          userInstructions,
          contextLimit,
          replyLimit,
        })
        return send(200, { task: snap, capability: cap })
      }

      if (route === "/decide") {
        const snap = session.engine.decide({
          taskId: data.taskId,
          proposalId: data.proposalId,
          decision: data.decision,
          query: typeof data.query === "string" ? data.query : undefined,
        })
        return send(200, { task: snap })
      }

      if (route === "/resume") {
        const snap = session.engine.resume({
          taskId: data.taskId,
          compact: data.compact === true,
        })
        return send(200, { task: snap })
      }

      if (route === "/stop") {
        const snap = session.engine.cancel(data.taskId)
        return send(200, { task: snap })
      }

      if (route === "/undo") {
        let outcome
        const revertedPaths = []
        if (typeof data.taskId === "string" && data.taskId) {
          outcome = await session.journal.undoTask(data.taskId, { signal: abort.signal })
          for (const item of outcome.reverted || []) if (item.path) revertedPaths.push(item.path)
        } else if (typeof data.opId === "string" && data.opId) {
          outcome = await session.journal.undoOperation(data.opId, { signal: abort.signal })
          if (outcome?.ok && outcome.path) revertedPaths.push(outcome.path)
        } else if (typeof data.path === "string" && data.path) {
          outcome = await session.journal.undoFile(data.path, { signal: abort.signal })
          for (const item of outcome.reverted || []) if (item.path) revertedPaths.push(item.path)
        } else {
          throw fail("INVALID_REQUEST", 400)
        }
        if (revertedPaths.length) session.engine.markReverted(revertedPaths)
        return send(200, { outcome, task: session.engine.snapshot() })
      }

      throw fail("INVALID_REQUEST", 404)
    } catch (err) {
      const code = err?.publicCode || err?.code || "FAILED"
      const status =
        err?.status ||
        (code === "APPROVAL_STALE" || code === "TASK_ACTIVE" || code === "STALE"
          ? 409
          : code === "EXPIRED"
            ? 410
            : 400)
      send(status, { error: code, message: err?.message || code })
    }
  }

  function close() {
    clearInterval(sweep)
    activeBenchmark?.controller.abort()
    for (const session of [...sessions.values()]) drop(session)
  }

  return { middleware, close }
}
