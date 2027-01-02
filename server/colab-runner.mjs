import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { validId } from "./hub.mjs"
import { validContext, validPlan } from "./weights.mjs"
import { inspectModel, prepareColab } from "./preflight.mjs"
import { colabProblem } from "../src/lib/engines.mjs"
import { localRequest } from "./model-api.mjs"
import { createColabAuth, mistlConfigDir } from "./colab-auth.mjs"
import { createColabApi, COLAB_GPU_CATALOG } from "./colab-api.mjs"
import {
  JupyterKernelClient,
  createLineParser,
  interruptKernel,
  listKernels,
  restartKernel,
  shutdownKernel,
  startKernel,
  uploadFile,
} from "./colab-kernel.mjs"

const MAX_LOGS = 80
const STATS_INTERVAL_MS = 3000
const CCU_INTERVAL_MS = 30_000
const IDLE_MINUTES = [0, 5, 10, 30]

async function workerFiles() {
  return Promise.all(
    ["inference", "engines", "colab_worker"].map(async (name) => ({
      path: name === "colab_worker" ? "mistl_worker.py" : `mistl_${name}.py`,
      text: await readFile(`server/${name}.py`, "utf8"),
    })),
  )
}

function redactSecrets(text, secrets = []) {
  let out = String(text ?? "").replace(/hf_[A-Za-z0-9]{10,}/g, "hf_[redacted]")
  for (const s of secrets) {
    if (s && s.length >= 12) out = out.split(s).join("[redacted]")
  }
  return out
}

function variantKey(plan) {
  return (
    plan.file ||
    (plan.fourBit
      ? "4-bit"
      : plan.format + (plan.format.startsWith("exl") ? plan.revision || "" : ""))
  )
}

export function createColabRunner({
  inspect = inspectModel,
  auth = createColabAuth(),
  api = createColabApi({ getAccessToken: () => auth.getAccessToken() }),
  sessionPath = process.env.MISTL_COLAB_SESSION_PATH ||
    join(mistlConfigDir(), "colab-session.json"),
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  let runtime = null // { runtimeName, endpoint, accelerator, highMem, proxyUrl, proxyToken, expireTime, apiMode }
  let modelKernelId = null
  let monitorKernelId = null
  let modelClient = null
  let monitorClient = null
  let launchAbort = null
  let launchTask = null
  let releasing = false
  let activeChat = null
  let monitorAbort = null
  let uploaded = null
  let idleTimer = null
  let releaseAt = null
  let sessionWrite = Promise.resolve()
  const submitted = new Set()
  let statsTimer = null
  let ccuTimer = null
  let statsBusy = false
  let lastLaunch = null // { id, plan, accelerator, highMem }
  let state = {
    phase: "idle", // idle | allocating | connecting | setup | downloading | loading | ready | generating | reconnecting | disconnected | failed
    job: null,
    id: null,
    variant: null,
    accelerator: null,
    highMem: false,
    gpuName: null,
    detail: "",
    error: "",
    startedAt: null,
    readyAt: null,
    download: null, // { file, downloadedBytes, totalBytes, speedBps }
    stats: null,
    ccu: null,
    tier: null,
    logs: [],
  }

  function pushLog(line) {
    const secrets = [...auth.getSecretTokens(), runtime?.proxyToken].filter(Boolean)
    const clean = redactSecrets(line, secrets).trim()
    if (!clean) return
    state.logs = [...state.logs.slice(-(MAX_LOGS - 1)), { ts: Date.now(), line: clean }]
  }

  function safeStatus() {
    return {
      ...state,
      hasRuntime: !!runtime,
      idleMinutes: lastLaunch?.idleMinutes ?? 0,
      releaseAt,
      revision: lastLaunch?.plan.revision ?? null,
      gated: !!lastLaunch?.plan.gated,
      canResume:
        !!lastLaunch &&
        !lastLaunch.plan.gated &&
        !runtime &&
        (state.phase === "disconnected" || state.phase === "failed"),
      lastLaunch: lastLaunch
        ? { id: lastLaunch.id, accelerator: lastLaunch.accelerator, highMem: lastLaunch.highMem }
        : null,
    }
  }

  function persistSession(ready = true) {
    // Never let a previous idle-time update overwrite a later release.
    sessionWrite = sessionWrite.then(() => writeSession(ready))
    return sessionWrite
  }

  async function writeSession(ready) {
    if (!runtime) {
      await rm(sessionPath, { force: true }).catch(() => {})
      return
    }
    const payload = {
      runtimeName: runtime.runtimeName,
      endpoint: runtime.endpoint,
      accelerator: runtime.accelerator,
      highMem: runtime.highMem,
      apiMode: runtime.apiMode,
      modelKernelId: ready ? modelKernelId : null,
      monitorKernelId: ready ? monitorKernelId : null,
      id: state.id,
      variant: state.variant,
      plan: lastLaunch?.plan || null,
      context: ready ? state.context : null,
      capabilities: ready ? state.capabilities || null : null,
      startedAt: state.startedAt,
      idleMinutes: lastLaunch?.idleMinutes ?? 0,
      releaseAt,
    }
    await mkdir(dirname(sessionPath), { recursive: true }).catch(() => {})
    await writeFile(sessionPath, JSON.stringify(payload, null, 2), { mode: 0o600 }).catch(() => {})
  }

  function clearIdleTimer() {
    clearTimeout(idleTimer)
    idleTimer = null
    releaseAt = null
  }

  // Only a loaded, inactive Mistl session is eligible. Polling stats is not chat activity.
  function scheduleRelease(deadline) {
    clearIdleTimer()
    const minutes = lastLaunch?.idleMinutes
    if (!minutes || !runtime || releasing || state.phase !== "ready" || activeChat) return
    const job = state.job
    releaseAt = deadline ?? Date.now() + minutes * 60_000
    idleTimer = setTimeout(
      () => {
        if (job !== state.job || activeChat || releasing || state.phase !== "ready") return
        void release(true)
      },
      Math.max(0, releaseAt - Date.now()),
    )
    idleTimer.unref()
  }

  async function setIdleMinutes(job, minutes) {
    if (
      !job ||
      job !== state.job ||
      !lastLaunch ||
      !runtime ||
      releasing ||
      state.phase !== "ready"
    )
      throw Error("Check your active GPU before changing auto-release.")
    if (!IDLE_MINUTES.includes(minutes)) throw Error("Choose an idle time.")
    lastLaunch.idleMinutes = minutes
    scheduleRelease()
    await persistSession()
    return safeStatus()
  }

  async function editing(job) {
    if (
      !job ||
      job !== state.job ||
      !releaseAt ||
      activeChat ||
      releasing ||
      state.phase !== "ready"
    )
      return
    scheduleRelease()
    await persistSession()
  }

  function stopTimers() {
    clearIdleTimer()
    clearInterval(statsTimer)
    clearInterval(ccuTimer)
    statsTimer = null
    ccuTimer = null
  }

  function closeClients() {
    monitorAbort?.abort()
    modelClient?.close(false)
    monitorClient?.close(false)
    modelClient = null
    monitorClient = null
  }

  async function ensureFreshToken() {
    if (!runtime) return false
    const exp = Date.parse(runtime.expireTime || "")
    if (Number.isFinite(exp) && Date.now() < exp - 5 * 60_000) return true
    const current = runtime
    const refreshed = await api.refreshRuntime(current)
    if (current !== runtime) return !!runtime
    if (!refreshed) return false
    runtime = { ...runtime, ...refreshed }
    modelClient?.updateAuth({ proxyUrl: runtime.proxyUrl, token: runtime.proxyToken })
    monitorClient?.updateAuth({ proxyUrl: runtime.proxyUrl, token: runtime.proxyToken })
    return true
  }

  async function pollStatsOnce() {
    if (!runtime || !monitorClient || statsBusy) return
    if (state.phase === "idle" || state.phase === "disconnected" || state.phase === "failed") return
    const job = state.job
    statsBusy = true
    try {
      const alive = await ensureFreshToken()
      if (state.job !== job || !runtime || !monitorClient) return
      if (!alive) {
        markDisconnected("Colab runtime ended (idle timeout or reclaimed).")
        return
      }
      if (!monitorClient.connected) {
        await monitorClient.connect()
      }
      const parser = createLineParser((line) => {
        if (state.job !== job || !line.startsWith("MISTL_STATS ")) return
        try {
          const parsed = JSON.parse(line.slice(12))
          state.stats = parsed
          if (parsed.gpuName) state.gpuName = parsed.gpuName
        } catch {
          // ignore malformed line
        }
      })
      await monitorClient.execute("import mistl_worker; mistl_worker.collect_stats()", {
        onStdout: (chunk) => parser.push(chunk),
        idleTimeoutMs: 12000,
      })
      parser.flush()
    } catch (err) {
      // Check if runtime still exists on Colab before declaring disconnected.
      if (runtime && state.job === job && monitorClient) {
        const refreshed = await api.refreshRuntime(runtime).catch(() => undefined)
        if (state.job !== job || !runtime || !monitorClient) return
        if (refreshed === null) {
          markDisconnected("Colab runtime ended (idle timeout or reclaimed).")
        } else if (refreshed) {
          runtime = { ...runtime, ...refreshed }
          monitorClient?.updateAuth({ proxyUrl: runtime.proxyUrl, token: runtime.proxyToken })
          modelClient?.updateAuth({ proxyUrl: runtime.proxyUrl, token: runtime.proxyToken })
        }
      }
    } finally {
      statsBusy = false
    }
  }

  async function pollCcuOnce() {
    if (!runtime) return
    const job = state.job
    try {
      const ccu = await api.getCcuInfo()
      if (ccu && state.job === job && runtime) state.ccu = ccu
    } catch {
      // Optional metric; never invent values.
    }
  }

  function startTimers() {
    clearInterval(statsTimer)
    clearInterval(ccuTimer)
    statsTimer = setInterval(() => void pollStatsOnce(), STATS_INTERVAL_MS)
    statsTimer.unref()
    ccuTimer = setInterval(() => void pollCcuOnce(), CCU_INTERVAL_MS)
    ccuTimer.unref()
    void pollStatsOnce()
    if (!state.ccu) void pollCcuOnce()
  }

  function markDisconnected(message) {
    stopTimers()
    closeClients()
    runtime = null
    modelKernelId = null
    monitorKernelId = null
    void persistSession()
    state = {
      ...state,
      phase: "disconnected",
      detail: "",
      error: message,
      download: null,
    }
  }

  // Only reads, full-file replacements and socket handshakes can be replayed.
  // Never repeat an allocation, kernel POST, model load, or inference command.
  async function retryConnection(label, signal, operation) {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted()
      try {
        return await operation()
      } catch (err) {
        signal?.throwIfAborted()
        const transient =
          err.name === "TimeoutError" ||
          err.code === "KERNEL_CONNECT" ||
          (err instanceof TypeError && err.message === "fetch failed") ||
          [408, 429, 500, 502, 503, 504].includes(err.status)
        if (!transient || attempt >= 3) throw err
        pushLog(`${label} interrupted (${err.status || err.name}). Retrying ${attempt}/2…`)
        await delay(500 * attempt, undefined, { signal })
      }
    }
  }

  async function uploadWorkerFiles(files, fresh, launchSignal) {
    if (!fresh && files.every((file, i) => uploaded?.[i].text === file.text)) return
    const group = new AbortController()
    const signal = AbortSignal.any([launchSignal, group.signal, AbortSignal.timeout(60_000)])
    const { proxyUrl, proxyToken } = runtime
    let stage = "waiting for the GPU to accept connections"
    try {
      if (fresh) {
        pushLog("Waiting for the Colab runtime…")
        await retryConnection("Runtime check", signal, async () => {
          const kernels = await listKernels(proxyUrl, proxyToken, { fetchImpl, signal })
          if (!Array.isArray(kernels))
            throw Object.assign(Error("The Colab runtime is still starting."), { status: 503 })
        })
      }
      stage = "uploading Mistl files"
      pushLog("Uploading Mistl runtime modules…")
      await Promise.all(
        files.map(({ path, text }) =>
          retryConnection(`Upload of ${path}`, signal, () =>
            uploadFile(proxyUrl, proxyToken, path, text, { fetchImpl, signal }),
          ),
        ),
      )
      uploaded = files
    } catch (err) {
      group.abort()
      if (err.name === "TimeoutError" || signal.reason?.name === "TimeoutError")
        throw Error(`Colab timed out while ${stage}. Try again.`)
      throw err
    }
  }

  async function attachKernel(id, signal) {
    const client = new JupyterKernelClient({
      proxyUrl: runtime.proxyUrl,
      token: runtime.proxyToken,
      kernelId: id,
      WebSocketImpl,
    })
    await retryConnection("Kernel connection", signal, () => client.connect(signal))
    return client
  }

  // Hardware metrics run alongside model loading. Never block the first reply on telemetry.
  async function startMonitor() {
    monitorAbort?.abort()
    state.monitorUnavailable = false
    monitorAbort = new AbortController()
    const { signal } = monitorAbort
    try {
      if (!monitorKernelId) {
        const id = await startKernel(runtime.proxyUrl, runtime.proxyToken, {
          fetchImpl,
          signal,
          timeoutMs: 30_000,
        })
        signal.throwIfAborted()
        monitorKernelId = id
      }
      const client = await attachKernel(monitorKernelId, signal)
      if (signal.aborted) return client.close()
      monitorClient = client
      if (state.phase === "ready") void persistSession()
      void pollStatsOnce()
    } catch {
      if (!signal.aborted) {
        state.monitorUnavailable = true
        pushLog("Hardware stats unavailable. Chat can still run.")
      }
    }
  }

  async function start(
    {
      id,
      plan = { format: "", fourBit: false },
      accelerator = "T4",
      highMem = false,
      hfToken = "",
      idleMinutes = 10,
    },
    resizeJob = null,
    requestSignal,
  ) {
    if (!IDLE_MINUTES.includes(idleMinutes)) throw Error("Choose an idle time.")
    if (!validId(id)) throw Error("Use a Hugging Face model ID.")
    if (!validPlan(plan)) throw Error("Check the selected model file and format.")
    if (
      !accelerator ||
      typeof accelerator !== "string" ||
      !/^[A-Z0-9_-]{1,16}$/i.test(accelerator)
    ) {
      throw Error("Choose a valid Colab GPU.")
    }
    const acc = accelerator.toUpperCase()
    const reason = colabProblem(plan, acc)
    if (reason) throw Error(reason)
    const previousJob = state.job
    const [authStatus, files] = await Promise.all([auth.getStatus(), workerFiles()])
    if (!authStatus.signedIn) throw Error("Sign in to Google Colab first.")
    const facts = await inspect({ id, plan }, hfToken, false, requestSignal)
    requestSignal?.throwIfAborted()
    if (previousJob !== state.job) throw Error("The active model changed. Try again.")
    plan = prepareColab(plan, facts, COLAB_GPU_CATALOG[acc], hfToken)
    if (!plan.gated) hfToken = ""
    if (releasing) throw Error("Wait for the current GPU to be released.")
    if (launchAbort) throw Error("A model is already starting on Colab. Cancel it first.")
    if (activeChat || state.phase === "generating")
      throw Error("Stop the current reply before switching models.")

    const reuseWarmRuntime =
      runtime &&
      runtime.accelerator === acc &&
      runtime.highMem === !!highMem &&
      state.phase === "ready"
    if (resizeJob && (!reuseWarmRuntime || state.job !== resizeJob))
      throw Error("The active runtime changed. Open context again.")
    if (
      reuseWarmRuntime &&
      modelClient?.connected &&
      state.id === id &&
      lastLaunch &&
      ["format", "file", "revision", "fourBit", "gated", "contextSize"].every(
        (key) => (plan[key] || "") === (lastLaunch.plan[key] || ""),
      )
    ) {
      return setIdleMinutes(state.job, idleMinutes)
    }

    const job = randomUUID()
    const controller = new AbortController()
    launchAbort = controller
    const signal = controller.signal
    stopTimers()
    submitted.clear()
    lastLaunch = { id, plan, accelerator: acc, highMem: !!highMem, idleMinutes }

    let allocatedFresh = false
    let workerReady = false
    let releasingPrevious = false

    state = {
      ...state,
      phase: reuseWarmRuntime ? "connecting" : "allocating",
      autoReleased: false,
      context: null,
      job,
      id,
      variant: variantKey(plan),
      accelerator: acc,
      highMem: !!highMem,
      gpuName: reuseWarmRuntime ? state.gpuName : COLAB_GPU_CATALOG[acc]?.fullName || acc,
      detail: reuseWarmRuntime ? `Reusing Colab ${acc} GPU…` : `Allocating Colab ${acc} GPU…`,
      error: "",
      stats: null,
      ccu: reuseWarmRuntime ? state.ccu : null,
      tier: reuseWarmRuntime ? state.tier : null,
      startedAt: reuseWarmRuntime && state.startedAt ? state.startedAt : Date.now(),
      readyAt: null,
      download: null,
      logs: [],
    }
    pushLog(state.detail)
    pushLog("Selected " + plan.engine + " for " + (plan.format || "original weights") + ".")

    // Run launch asynchronously so the HTTP start call returns immediately with job status.
    launchTask = (async () => {
      try {
        signal.throwIfAborted()
        if (!reuseWarmRuntime && runtime) {
          // Switching to a different GPU spec: release the previous runtime cleanly.
          stopTimers()
          closeClients()
          releasingPrevious = true
          await api.deleteRuntime(runtime)
          releasingPrevious = false
          runtime = null
          modelKernelId = null
          monitorKernelId = null
          await persistSession()
        }

        signal.throwIfAborted()
        if (!runtime) {
          runtime = await api.createRuntime({ accelerator: acc, highMem: !!highMem, signal })
          signal.throwIfAborted()
          allocatedFresh = true
          pushLog(`Allocated ${acc} runtime.`)
        } else {
          const refreshed = await api.refreshRuntime(runtime, signal)
          signal.throwIfAborted()
          if (!refreshed) {
            closeClients()
            modelKernelId = null
            monitorKernelId = null
            runtime = null
            if (resizeJob) throw Error("Colab session ended. Launch a model to continue.")
            runtime = await api.createRuntime({ accelerator: acc, highMem: !!highMem, signal })
            allocatedFresh = true
          } else {
            runtime = { ...runtime, ...refreshed }
          }
        }

        signal.throwIfAborted()
        // Keep the assignment recoverable if Mistl exits during a long download.
        // Never restore a model from this record until its worker has confirmed loading.
        await persistSession(false)
        signal.throwIfAborted()
        // Fetch subscription tier + CCU in background for monitor visibility.
        api
          .getSubscription(signal)
          .then((s) => {
            if (state.job === job && s?.tier) state.tier = s.tier
          })
          .catch(() => {})
        void pollCcuOnce()

        state.phase = "connecting"
        state.detail = "Connecting to Colab kernel…"
        await uploadWorkerFiles(files, allocatedFresh, signal)
        signal.throwIfAborted()
        pushLog("Starting the model kernel…")

        if (reuseWarmRuntime && !allocatedFresh && modelKernelId) {
          closeClients()
          await restartKernel(runtime.proxyUrl, runtime.proxyToken, modelKernelId, {
            fetchImpl,
            signal,
          }).catch(async (err) => {
            if (err.status !== 404) throw err
            signal.throwIfAborted()
            modelKernelId = await startKernel(runtime.proxyUrl, runtime.proxyToken, {
              fetchImpl,
              signal,
            })
          })
        } else {
          modelKernelId = await startKernel(runtime.proxyUrl, runtime.proxyToken, {
            fetchImpl,
            signal,
          })
        }
        modelClient = await attachKernel(modelKernelId, signal)
        signal.throwIfAborted()
        void startMonitor()
        startTimers()

        state.phase = "setup"
        state.detail = "Checking GPU environment…"

        const parser = createLineParser((line) => {
          if (line.startsWith("MISTL_EVENT ")) {
            try {
              const ev = JSON.parse(line.slice(12))
              if (ev.gpuName) state.gpuName = ev.gpuName
              if (ev.phase === "setup") {
                state.phase = "setup"
                state.detail = ev.detail || "Installing engine packages…"
                state.download = null
                pushLog(state.detail)
              } else if (ev.phase === "downloading") {
                state.phase = "downloading"
                if (ev.detail) state.detail = ev.detail
                if (typeof ev.downloadedBytes === "number") {
                  state.download = {
                    file: ev.file || "",
                    downloadedBytes: ev.downloadedBytes,
                    totalBytes: ev.totalBytes ?? null,
                    speedBps: ev.speedBps ?? null,
                  }
                }
              } else if (ev.phase === "loading") {
                state.phase = "loading"
                state.detail = ev.detail || "Loading weights onto GPU…"
                state.download = null
                pushLog(state.detail)
              } else if (ev.phase === "ready") {
                workerReady = ev.modelId === id
                if (workerReady) {
                  state.context = ev.context || null
                  state.capabilities = ev.capabilities || null
                }
                if (ev.device) state.gpuName = ev.device
              }
            } catch {
              // ignore
            }
            return
          }
          if (line.startsWith("MISTL_LOG ")) {
            try {
              const ev = JSON.parse(line.slice(10))
              if (ev.line) pushLog(ev.line)
            } catch {
              // ignore
            }
            return
          }
          if (line.startsWith("MISTL_ERR ")) {
            try {
              const ev = JSON.parse(line.slice(10))
              if (ev.error)
                state.error = redactSecrets(ev.error, [
                  ...auth.getSecretTokens(),
                  runtime?.proxyToken,
                  hfToken,
                ])
            } catch {
              // ignore
            }
          }
        })

        // Never embed secrets in logs or persisted files; pass optional gated HF token strictly in kernel memory.
        const loadCode = [
          "import json, mistl_worker",
          `mistl_worker.load_model(${JSON.stringify(id)}, json.loads(${JSON.stringify(JSON.stringify(plan))}), ${JSON.stringify(hfToken || "")})`,
        ].join("\n")

        await modelClient.execute(loadCode, {
          onStdout: (chunk) => parser.push(chunk),
          onStderr: (chunk) => {
            for (const l of chunk.split("\n")) {
              if (l.trim()) pushLog(l)
            }
          },
          signal,
          idleTimeoutMs: 600_000,
        })
        parser.flush()

        signal.throwIfAborted()
        if (state.error || !workerReady || !runtime || !modelClient?.connected) {
          throw Error(state.error || "Colab didn’t confirm that the model loaded. Try again.")
        }
        // Only publish a session once both the worker and Jupyter have confirmed loading.
        releaseAt = idleMinutes ? Date.now() + idleMinutes * 60_000 : null
        await persistSession()
        signal.throwIfAborted()
        state.phase = "ready"
        state.detail = "Ready"
        state.download = null
        state.readyAt = Date.now()
        scheduleRelease(releaseAt)
        pushLog(`Ready on ${state.gpuName || acc}.`)
        void pollStatsOnce()
      } catch (err) {
        const cancelled = signal.aborted && err.reason !== "ALLOCATION_UNCONFIRMED"
        let message = cancelled
          ? ""
          : state.error ||
            redactSecrets(err instanceof Error ? err.message : "Could not start model on Colab.", [
              ...auth.getSecretTokens(),
              runtime?.proxyToken,
              hfToken,
            ])
        stopTimers()
        closeClients()
        // A warm kernel may already have restarted. Never call it ready after a cancelled switch.
        if (runtime && !releasingPrevious) {
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              await api.deleteRuntime(runtime)
              runtime = null
              break
            } catch {
              if (attempt < 2) await new Promise((r) => setTimeout(r, 1200))
            }
          }
        }
        if (runtime) {
          message =
            "Couldn’t confirm GPU release. It may still use compute units. Retry Release GPU or check Colab sessions."
        }
        modelKernelId = null
        monitorKernelId = null
        await persistSession(false)
        pushLog(message || "Launch cancelled.")
        state = {
          ...state,
          phase: message ? "failed" : "idle",
          error: message,
          accelerator: runtime?.accelerator || acc,
          detail: "",
          download: null,
          stats: null,
        }
      } finally {
        if (launchAbort === controller) launchAbort = null
      }
    })()

    return safeStatus()
  }

  // Retry only the model explicitly selected for this job. Never retain HF tokens.
  async function resize({ job, contextSize, hfToken = "" }) {
    if (
      !job ||
      job !== state.job ||
      !lastLaunch ||
      !state.context?.fixed ||
      !validContext(contextSize) ||
      (state.context.maximum && contextSize > state.context.maximum)
    )
      throw Error("Check the active model and context limit.")
    if (lastLaunch.plan.gated && !hfToken) throw Error("Enter a Hugging Face read token.")
    return start({ ...lastLaunch, hfToken, plan: { ...lastLaunch.plan, contextSize } }, job)
  }

  let counting = false
  async function count({ job, messages }, signal) {
    if (
      !job ||
      job !== state.job ||
      state.phase !== "ready" ||
      !modelClient?.connected ||
      activeChat ||
      counting ||
      releasing ||
      !Array.isArray(messages)
    )
      throw Error("Token count unavailable.")
    counting = true
    try {
      let output = ""
      // Only called explicitly from the dialog. Never evaluate a chat or log the draft.
      await modelClient.execute(
        `import json, mistl_worker\nmistl_worker.count_tokens(json.loads(${JSON.stringify(JSON.stringify(messages))}))`,
        {
          signal,
          idleTimeoutMs: 12000,
          onStdout: (part) => {
            output += part
          },
        },
      )
      const line = output.split("\n").find((l) => l.startsWith("MISTL_COUNT "))
      const { tokens } = JSON.parse(line.slice(12))
      if (job !== state.job || !Number.isSafeInteger(tokens) || tokens < 0) throw Error()
      return { tokens }
    } catch {
      throw Error("Token count unavailable.")
    } finally {
      counting = false
    }
  }

  async function restart(job) {
    if (!job || job !== state.job || !safeStatus().canResume)
      throw Error("Select the model again to run it.")
    return start(lastLaunch)
  }

  async function cancelLaunch() {
    if (launchAbort) {
      launchAbort.abort()
      await launchTask
    }
    return safeStatus()
  }

  const completionWaiters = []
  function wakeNextCompletionWaiter() {
    while (completionWaiters.length > 0 && !activeChat) {
      const next = completionWaiters.shift()
      if (!next.aborted) {
        next.resolve()
        return
      }
    }
  }
  function waitForCompletionSlot(clientSignal, maxWaitMs = 180_000) {
    if (!activeChat) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiter = { aborted: false, resolve: null }
      const cleanup = () => {
        clearTimeout(timer)
        clientSignal?.removeEventListener("abort", onAbort)
        const idx = completionWaiters.indexOf(waiter)
        if (idx >= 0) completionWaiters.splice(idx, 1)
      }
      const onAbort = () => {
        waiter.aborted = true
        cleanup()
        reject(clientSignal?.reason || new DOMException("Stopped", "AbortError"))
      }
      const timer = setTimeout(() => {
        waiter.aborted = true
        cleanup()
        reject(Object.assign(Error("Wait for the current reply to finish."), { source: "colab" }))
      }, maxWaitMs)
      timer.unref?.()
      waiter.resolve = () => {
        cleanup()
        resolve()
      }
      if (clientSignal?.aborted) {
        onAbort()
        return
      }
      clientSignal?.addEventListener("abort", onAbort, { once: true })
      completionWaiters.push(waiter)
    })
  }

  function stopGeneration() {
    const chat = activeChat
    if (!chat || chat.controller.signal.aborted) return chat?.stopping
    chat.controller.abort()
    if (runtime && chat.sent && !releasing) chat.stopping = stopWorker(chat)
    return chat.stopping
  }

  async function stopWorker(chat) {
    // Trigger clean stop_event inside mistl_worker via monitorKernel so CUDA stays healthy.
    if (monitorClient?.connected) {
      try {
        await monitorClient.execute(
          `import urllib.request; urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:18492/stop', data=b'${chat.id}', method='POST'), timeout=2).read()`,
          { idleTimeoutMs: 4000 },
        )
        return
      } catch {
        // Fallback to Jupyter interrupt below.
      }
    }
    if (activeChat === chat && !releasing && runtime && modelKernelId) {
      await interruptKernel(runtime.proxyUrl, runtime.proxyToken, modelKernelId, {
        fetchImpl,
      }).catch(() => {})
    }
  }

  async function release(automatic = false) {
    if (launchAbort) return cancelLaunch()
    if (releasing) throw Error("Already releasing GPU.")
    releasing = true
    activeChat?.controller.abort()
    stopTimers()
    const currentRuntime = runtime
    const k1 = modelKernelId
    const k2 = monitorKernelId
    closeClients()
    try {
      if (currentRuntime) {
        // End the assignment immediately with bounded retry on transient API errors,
        // even if the kernel proxy is unreachable.
        let lastErr = null
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await api.deleteRuntime(currentRuntime)
            lastErr = null
            break
          } catch (err) {
            lastErr = err
            if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt))
          }
        }
        if (lastErr) throw lastErr
      }
      runtime = null
      modelKernelId = null
      monitorKernelId = null
      await persistSession()
    } catch {
      // If unassignment failed, still try to stop work on the two Mistl kernels.
      if (currentRuntime?.proxyUrl) {
        await Promise.all(
          [k1, k2].filter(Boolean).map((id) =>
            shutdownKernel(currentRuntime.proxyUrl, currentRuntime.proxyToken, id, {
              fetchImpl,
            }).catch(() => {}),
          ),
        )
      }
      modelKernelId = null
      monitorKernelId = null
      await persistSession(false)
      state.phase = "failed"
      state.error =
        "Couldn’t confirm GPU release. It may still use compute units. Retry Release GPU or check Colab sessions."
      pushLog(state.error)
      return safeStatus()
    } finally {
      releasing = false
    }
    if (automatic && lastLaunch) {
      const detail = `GPU released after ${lastLaunch.idleMinutes} minutes of inactivity.`
      pushLog(detail)
      state = {
        ...state,
        phase: "disconnected",
        autoReleased: true,
        detail,
        stats: null,
        error: "",
      }
      return safeStatus()
    }
    lastLaunch = null
    state = {
      phase: "idle",
      job: null,
      id: null,
      variant: null,
      accelerator: null,
      highMem: false,
      gpuName: null,
      detail: "",
      error: "",
      startedAt: null,
      readyAt: null,
      download: null,
      stats: null,
      ccu: null,
      tier: null,
      logs: [],
    }

    return safeStatus()
  }

  async function streamChat(chat, res, clientAbortSignal, job, turnId) {
    if (res.destroyed || clientAbortSignal?.aborted) return
    if ((job && state.job !== job) || (chat?.model && chat.model !== state.id)) {
      res.writeHead(409, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "The active model changed. Reopen chat from Runtime." }))
      return
    }
    if (turnId && (typeof turnId !== "string" || turnId.length > 80 || submitted.has(turnId))) {
      res.writeHead(409, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "This message was already submitted." }))
      return
    }
    if (activeChat) {
      res.writeHead(409, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Wait for the current reply to finish." }))
      return
    }
    if (releasing || !runtime || !modelClient || state.phase !== "ready") {
      res.writeHead(503, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Colab model is not ready. Launch a model first." }))
      return
    }

    // Claim the slot before the first await. Reconnect only before submitting the prompt.
    const client = modelClient
    const request = { controller: new AbortController(), id: randomUUID(), sent: false, turnId }
    activeChat = request
    const { signal } = request.controller
    const deadline = releaseAt
    clearIdleTimer()
    const onClientClose = () => {
      void stopGeneration()
    }
    clientAbortSignal?.addEventListener("abort", onClientClose, { once: true })
    try {
      const alive = await ensureFreshToken()
      if (signal.aborted || res.destroyed) return
      if (!alive || client !== modelClient) {
        if (client === modelClient)
          markDisconnected("Colab runtime ended (idle timeout or reclaimed).")
        res.writeHead(503, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Colab session ended. Resume to reconnect." }))
        return
      }
      if (!client.connected || client.ws?.readyState !== 1) {
        state.phase = "reconnecting"
        await retryConnection("Chat connection", signal, () => client.connect(signal))
      }
      if (signal.aborted || res.destroyed) return
      if (client !== modelClient || !runtime) throw Error("Runtime ended.")
      await sendPrompt(client, request, chat, res)
    } catch {
      if (!res.destroyed && !signal.aborted && !res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Couldn’t connect to Colab. Your message wasn’t sent." }))
      }
    } finally {
      clientAbortSignal?.removeEventListener("abort", onClientClose)
      // A delayed interrupt must never reach the next reply.
      if (request.stopping) await request.stopping
      if (activeChat === request) activeChat = null
      if (!releasing && runtime && modelClient === client) {
        state.phase = "ready"
        state.detail = "Ready"
        if (completionWaiters.length === 0) {
          scheduleRelease(request.sent ? null : deadline)
        }
        if (request.sent && releaseAt) await persistSession()
        void pollStatsOnce()
      }
      wakeNextCompletionWaiter()
      if (signal.aborted && !res.destroyed && !res.writableEnded) res.end()
    }
  }

  async function sendPrompt(client, request, chat, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    })

    state.phase = "generating"
    const { signal } = request.controller

    let emittedAny = false
    let completed = false
    let failedMsg = ""
    // Forward only cumulative ID counts for this request. Runtime speed metrics
    // can be estimates or belong to an earlier reply on a restored worker.
    const writeDelta = (choices, data) => {
      if (res.destroyed || signal.aborted) return
      const usage = {}
      for (const key of ["prompt_tokens", "completion_tokens"]) {
        const n = data?.[key]
        if (Number.isSafeInteger(n) && n >= 0 && n <= 2 ** 24) usage[key] = n
      }
      const counted = Object.keys(usage).length > 0
      if (choices.length || counted)
        res.write(
          "data: " + JSON.stringify({ choices, usage: counted ? usage : undefined }) + "\n\n",
        )
    }
    const parser = createLineParser((line) => {
      if (line.startsWith("MISTL_CHUNK ")) {
        try {
          const { t, tc, usage } = JSON.parse(line.slice(12))
          if (Array.isArray(tc) && tc.length && !res.destroyed && !signal.aborted) {
            emittedAny = true
            writeDelta([{ delta: { tool_calls: tc } }], usage)
          }
          if (t && !res.destroyed && !signal.aborted) {
            emittedAny = true
            writeDelta([{ delta: { content: t } }], usage)
          }
        } catch {
          // ignore
        }
      } else if (line.startsWith("MISTL_DONE ")) {
        try {
          const info = JSON.parse(line.slice(11))
          completed = true
          writeDelta([], info.usage)
          state.stats = {
            ...(state.stats || {}),
            tokensPerSec: info.tokensPerSec ?? state.stats?.tokensPerSec ?? null,
            ttftMs: info.ttftMs ?? state.stats?.ttftMs ?? null,
            generatedTokens: info.generatedTokens ?? state.stats?.generatedTokens ?? 0,
          }
        } catch {
          // ignore
        }
      } else if (line.startsWith("MISTL_ERR ")) {
        try {
          failedMsg = JSON.parse(line.slice(10)).error || "Generation failed on Colab."
        } catch {
          failedMsg = "Generation failed on Colab."
        }
      }
    })

    try {
      // The control ID lives outside the chat payload, including on restored older workers.
      const code = [
        "import json, mistl_worker",
        `mistl_worker.stream_chat(json.loads(${JSON.stringify(JSON.stringify(chat))}), **({'request_id': '${request.id}'} if hasattr(mistl_worker, '_REQUEST_ID') else {}))`,
      ].join("\n")
      if (signal.aborted || res.destroyed) return
      if (request.turnId) {
        submitted.add(request.turnId)
        if (submitted.size > 128) submitted.delete(submitted.values().next().value)
      }
      request.sent = true
      await client.execute(code, {
        onStdout: (chunk) => parser.push(chunk),
        idleTimeoutMs: 180_000,
      })
      parser.flush()
      if (!res.destroyed) {
        if (failedMsg) {
          res.write(`data: ${JSON.stringify({ error: failedMsg })}\n\n`)
        } else if ((emittedAny && completed) || signal.aborted) {
          res.write("data: [DONE]\n\n")
        } else if (emittedAny) {
          res.write('data: {"error":"Reply interrupted."}\n\n')
        } else {
          res.write(
            `data: ${JSON.stringify({ error: "No output received from Colab model." })}\n\n`,
          )
        }
        res.end()
      }
    } catch (err) {
      if (!res.destroyed && !signal.aborted) {
        const msg = redactSecrets(err instanceof Error ? err.message : "Colab generation error.", [
          ...auth.getSecretTokens(),
          runtime?.proxyToken,
        ])
        res.write(`data: ${JSON.stringify({ error: msg })}\n\n`)
        res.end()
      }
      if (!completed && request.sent) await stopGeneration()
    }
  }

  // Attempt non-destructive restore of an active session saved before a dev-server restart.
  async function tryRestoreSession() {
    if (runtime || state.phase !== "idle") return safeStatus()
    let saved
    try {
      const authStatus = await auth.getStatus()
      if (!authStatus.signedIn) return safeStatus()
      saved = JSON.parse(await readFile(sessionPath, "utf8"))
      if (!saved?.endpoint && !saved?.runtimeName) return safeStatus()
      const live = await retryConnection("Session check", undefined, () =>
        api.refreshRuntime(saved),
      )
      if (!live) {
        await rm(sessionPath, { force: true }).catch(() => {})
        return safeStatus()
      }
      if (runtime || state.phase !== "idle") return safeStatus()
      runtime = live
      if (!saved.modelKernelId) throw Error("Launch interrupted")
      const kernels = await retryConnection("Runtime check", undefined, () =>
        listKernels(live.proxyUrl, live.proxyToken, { fetchImpl }),
      )
      if (!kernels.some((k) => k.id === saved.modelKernelId)) throw Error("Model kernel ended")
      modelKernelId = saved.modelKernelId
      monitorKernelId = kernels.some((k) => k.id === saved.monitorKernelId)
        ? saved.monitorKernelId
        : null
      modelClient = await attachKernel(modelKernelId)
      // A kernel can outlive its model (for example after a restart).
      let loaded = ""
      await modelClient.execute(
        "import mistl_worker; print(mistl_worker._MODEL_ID if mistl_worker._MODEL is not None else '')",
        {
          onStdout: (chunk) => {
            loaded += chunk
          },
          idleTimeoutMs: 15000,
        },
      )
      if (!saved.id || loaded.trim() !== saved.id) throw Error("Model not loaded")
      const idleMinutes = IDLE_MINUTES.includes(saved.idleMinutes) ? saved.idleMinutes : 0
      lastLaunch = saved.plan
        ? {
            id: saved.id,
            plan: saved.plan,
            accelerator: live.accelerator,
            highMem: live.highMem,
            idleMinutes,
          }
        : null
      state = {
        ...state,
        phase: "ready",
        job: randomUUID(),
        id: saved.id,
        variant: saved.variant,
        context: saved.context || null,
        capabilities: saved.capabilities || null,
        accelerator: live.accelerator,
        highMem: live.highMem,
        gpuName: COLAB_GPU_CATALOG[live.accelerator]?.fullName || live.accelerator,
        detail: "Ready",
        startedAt: saved.startedAt || Date.now(),
        readyAt: Date.now(),
      }
      scheduleRelease(Number.isFinite(saved.releaseAt) ? saved.releaseAt : null)
      if (releaseAt && releaseAt <= Date.now()) return release(true)
      void startMonitor()
      startTimers()
      return safeStatus()
    } catch {
      if (!runtime && state.phase === "idle" && (saved?.endpoint || saved?.runtimeName)) {
        // A failed lookup does not prove that billing stopped. Retain the assignment
        // for explicit release and prevent launching a second GPU over it.
        runtime = {
          runtimeName: saved.runtimeName,
          endpoint: saved.endpoint,
          accelerator: saved.accelerator,
          highMem: saved.highMem,
        }
        state.phase = "failed"
        state.job = randomUUID()
        state.accelerator = saved.accelerator
        state.error = "Couldn’t verify the previous GPU. It may still use compute units."
      }
      if (runtime && state.phase === "idle") {
        closeClients()
        state.phase = "failed"
        state.accelerator = runtime.accelerator
        state.error =
          "Colab is still allocated, but the model couldn’t be restored. Run a model or release the GPU."
      }
      return safeStatus()
    }
  }

  // Programmatic completion stream for Mistl's local autonomous agent engine.
  // Shares the exact same warm kernel, token refresh, cancellation, non-retry,
  // and idle-timer rules as streamChat without duplicating Colab orchestration.
  async function runCompletion(chat, { job, signal: clientSignal, onChunk, onToolCall, onUsage } = {}) {
    clientSignal?.throwIfAborted()
    if ((job && state.job !== job) || (chat?.model && chat.model !== state.id)) {
      throw Object.assign(Error("The active model changed. Reopen chat from Runtime."), {
        source: "colab",
      })
    }
    // Serialize concurrent agent turns cleanly on the shared single-GPU Colab kernel
    // without allocating a second GPU or failing with 409 when multiple conversations run.
    while (activeChat) {
      if (releasing || !runtime || !modelClient) break
      if (activeChat.controller.signal.aborted) {
        const settling = activeChat.done || activeChat.stopping
        if (settling) {
          await Promise.race([
            settling.catch(() => {}),
            new Promise((r) => setTimeout(r, 8000)),
            ...(clientSignal
              ? [
                  new Promise((resolve) => {
                    if (clientSignal.aborted) resolve()
                    else clientSignal.addEventListener("abort", resolve, { once: true })
                  }),
                ]
              : []),
          ])
          clientSignal?.throwIfAborted()
          continue
        }
      }
      await waitForCompletionSlot(clientSignal)
      clientSignal?.throwIfAborted()
    }
    if (activeChat) {
      throw Object.assign(Error("Wait for the current reply to finish."), { source: "colab" })
    }
    if (releasing || !runtime || !modelClient || state.phase !== "ready") {
      throw Object.assign(Error("Colab model is not ready. Launch a model first."), {
        source: "colab",
      })
    }
    const client = modelClient
    let resolveDone
    const request = {
      controller: new AbortController(),
      id: randomUUID(),
      sent: false,
      done: new Promise((r) => {
        resolveDone = r
      }),
    }
    activeChat = request
    const { signal } = request.controller
    const deadline = releaseAt
    clearIdleTimer()
    const onClientAbort = () => {
      void stopGeneration()
    }
    clientSignal?.addEventListener("abort", onClientAbort, { once: true })
    let emittedAny = false
    let completed = false
    let failedMsg = ""
    let finalUsage = null
    let finishReason = null
    let turnStats = null
    try {
      const alive = await ensureFreshToken()
      signal.throwIfAborted()
      if (!alive || client !== modelClient) {
        if (client === modelClient)
          markDisconnected("Colab runtime ended (idle timeout or reclaimed).")
        throw Object.assign(Error("Colab session ended. Resume to reconnect."), { source: "colab" })
      }
      if (!client.connected || client.ws?.readyState !== 1) {
        state.phase = "reconnecting"
        await retryConnection("Chat connection", signal, () => client.connect(signal))
      }
      signal.throwIfAborted()
      if (client !== modelClient || !runtime)
        throw Object.assign(Error("Colab runtime ended."), { source: "colab" })

      state.phase = "generating"
      const parser = createLineParser((line) => {
        if (line.startsWith("MISTL_CHUNK ")) {
          try {
            const { t, tc, usage } = JSON.parse(line.slice(12))
            if (usage && typeof usage === "object") {
              finalUsage = { ...finalUsage, ...usage }
              onUsage?.(finalUsage)
            }
            if (Array.isArray(tc) && tc.length && !signal.aborted) {
              emittedAny = true
              onToolCall?.(tc)
            }
            if (t && !signal.aborted) {
              emittedAny = true
              onChunk?.(t)
            }
          } catch {
            // ignore
          }
        } else if (line.startsWith("MISTL_DONE ")) {
          try {
            const info = JSON.parse(line.slice(11))
            completed = true
            if (info.usage && typeof info.usage === "object") {
              finalUsage = { ...finalUsage, ...info.usage }
              onUsage?.(finalUsage)
            }
            finishReason = info.finishReason ?? finalUsage?.finish_reason ?? null
            turnStats = {
              tokensPerSec: info.tokensPerSec ?? null,
              ttftMs: info.ttftMs ?? null,
              elapsedMs: info.elapsedMs ?? null,
              generatedTokens: info.generatedTokens ?? null,
            }
            state.stats = {
              ...(state.stats || {}),
              tokensPerSec: info.tokensPerSec ?? state.stats?.tokensPerSec ?? null,
              ttftMs: info.ttftMs ?? state.stats?.ttftMs ?? null,
              generatedTokens: info.generatedTokens ?? state.stats?.generatedTokens ?? 0,
            }
          } catch {
            // ignore
          }
        } else if (line.startsWith("MISTL_ERR ")) {
          try {
            failedMsg = JSON.parse(line.slice(10)).error || "Generation failed on Colab."
          } catch {
            failedMsg = "Generation failed on Colab."
          }
        }
      })

      const code = [
        "import json, mistl_worker",
        `mistl_worker.stream_chat(json.loads(${JSON.stringify(JSON.stringify(chat))}), **({'request_id': '${request.id}'} if hasattr(mistl_worker, '_REQUEST_ID') else {}))`,
      ].join("\n")
      signal.throwIfAborted()
      request.sent = true
      await client.execute(code, {
        onStdout: (chunk) => parser.push(chunk),
        idleTimeoutMs: 180_000,
      })
      parser.flush()
      if (signal.aborted) throw clientSignal?.reason || new DOMException("Stopped", "AbortError")
      if (failedMsg) throw Object.assign(Error(failedMsg), { source: "engine" })
      if (!completed && emittedAny)
        throw Object.assign(Error("Reply interrupted."), { source: "colab" })
      if (!emittedAny && !completed)
        throw Object.assign(Error("No output received from Colab model."), { source: "model" })
      return {
        usage: finalUsage,
        finishReason,
        ttftMs: turnStats?.ttftMs ?? null,
        elapsedMs: turnStats?.elapsedMs ?? null,
        tokensPerSec: turnStats?.tokensPerSec ?? null,
      }
    } catch (err) {
      if (!completed && request.sent) await stopGeneration()
      throw err
    } finally {
      clientSignal?.removeEventListener("abort", onClientAbort)
      if (request.stopping) await request.stopping
      if (activeChat === request) activeChat = null
      if (!releasing && runtime && modelClient === client) {
        state.phase = "ready"
        state.detail = "Ready"
        if (completionWaiters.length === 0) {
          scheduleRelease(request.sent ? null : deadline)
        }
        if (request.sent && releaseAt) await persistSession()
        void pollStatsOnce()
      }
      resolveDone?.()
      wakeNextCompletionWaiter()
    }
  }

  function shutdown() {
    launchAbort?.abort()
    activeChat?.controller.abort()
    stopTimers()
    closeClients()
    auth.close()
  }

  return {
    auth,
    api,
    status: safeStatus,
    tryRestoreSession,
    start,
    restart,
    cancelLaunch,
    stopGeneration,
    setIdleMinutes,
    editing,
    release,
    streamChat,
    runCompletion,
    count,
    resize,
    shutdown,
  }
}

export function colabApiMiddleware(runner) {
  let restoring
  return async (req, res) => {
    const reply = (status, value) => {
      if (res.destroyed) return
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(value))
    }
    if (!localRequest(req)) return reply(403, { error: "Open Mistl on localhost." })
    const abort = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) abort.abort()
    })

    let body = ""
    req.setEncoding("utf8")
    try {
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4 * 1024 * 1024) return reply(413, { error: "Request too large." })
      }
    } catch {
      return reply(400, { error: "Could not read request." })
    }

    let input = {}
    if (body) {
      try {
        input = JSON.parse(body)
      } catch {
        return reply(400, { error: "Invalid JSON payload." })
      }
    }

    try {
      if (req.url === "/auth/status") {
        return reply(200, await runner.auth.getStatus())
      }
      if (req.url === "/auth/start") {
        return reply(200, await runner.auth.startLogin())
      }
      if (req.url === "/auth/cancel") {
        runner.auth.cancelLogin()
        return reply(200, await runner.auth.getStatus())
      }
      if (req.url === "/auth/signout") {
        const status = runner.status()
        if (status.hasRuntime || !["idle", "failed", "disconnected"].includes(status.phase)) {
          return reply(409, { error: "Release your GPU before signing out." })
        }
        runner.api.resetApiProbe()
        await runner.auth.signOut()
        return reply(200, await runner.auth.getStatus())
      }
      if (req.url === "/account") {
        const authStatus = await runner.auth.getStatus()
        if (!authStatus.signedIn) return reply(200, { signedIn: false, auth: authStatus })
        const overview = await runner.api.getAccountOverview(abort.signal)
        return reply(200, { signedIn: true, auth: authStatus, ...overview })
      }
      if (req.url === "/status") {
        restoring ??= runner.tryRestoreSession()
        await restoring
        return reply(200, runner.status())
      }
      if (req.url === "/start") {
        restoring ??= runner.tryRestoreSession()
        await restoring
        return reply(200, await runner.start(input, null, abort.signal))
      }
      if (req.url === "/restart") return reply(200, await runner.restart(input.job))
      if (req.url === "/resize") return reply(200, await runner.resize(input))
      if (req.url === "/count") return reply(200, await runner.count(input, abort.signal))
      if (req.url === "/idle")
        return reply(200, await runner.setIdleMinutes(input.job, input.minutes))
      if (req.url === "/activity") {
        await runner.editing(input.job)
        return reply(200, { ok: true })
      }
      if (
        (req.url === "/release" || req.url === "/cancel") &&
        input.job &&
        input.job !== runner.status().job
      ) {
        return reply(409, { error: "The active runtime changed. Check it before trying again." })
      }
      if (req.url === "/cancel") {
        return reply(200, await runner.cancelLaunch())
      }
      if (req.url === "/release") {
        return reply(200, await runner.release())
      }
      if (req.url === "/release-external") {
        if (!input.runtimeName && !input.endpoint) {
          return reply(400, { error: "Specify a Colab runtime to release." })
        }
        await runner.api.deleteRuntime({
          runtimeName: input.runtimeName || null,
          endpoint: input.endpoint || null,
        })
        return reply(200, { released: true })
      }
      if (req.url === "/chat") {
        await runner.streamChat(input.chat, res, abort.signal, input.job, input.turnId)
        return
      }
      return reply(404, { error: "Unknown Colab route." })
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Colab request failed."
      const code = error?.status && error.status >= 400 && error.status < 600 ? error.status : 400
      return reply(code, { error: msg, fileCheck: error?.fileCheck })
    }
  }
}
