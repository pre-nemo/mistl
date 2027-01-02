import { spawn, execFile } from "node:child_process"
import { promisify } from "node:util"
import { createInterface } from "node:readline"
import { freemem, totalmem } from "node:os"
import { randomUUID } from "node:crypto"
import { catalog, validId } from "./hub.mjs"
import { validContext, validPlan } from "./weights.mjs"
import { alternatives, inspectModel } from "./preflight.mjs"
import { COLAB_GPU_CATALOG } from "./colab-api.mjs"
import { localRequest } from "./model-api.mjs"

const python = process.env.EMBER_PYTHON || (process.platform === "win32" ? "python" : "python3")
const options = {
  windowsHide: true,
  env: { ...process.env, HF_HUB_DISABLE_IMPLICIT_TOKEN: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1" },
}
let probe
function hardware(refresh) {
  if (refresh) probe = null
  if (!probe)
    probe = promisify(execFile)(python, ["server/device.py"], { ...options, timeout: 90000 })
      .then(({ stdout }) => JSON.parse(stdout))
      .catch((error) => ({
        kind: "missing",
        name:
          error.code === "ENOENT" ? "Install Python first" : "Check the local Python environment",
      }))
      .then((result) => {
        if (result.kind === "missing") probe = null
        else
          setTimeout(() => {
            probe = null
          }, 60000).unref()
        return result
      })
  return probe.then((result) => ({
    ...result,
    system: result.system || process.platform,
    apple: result.apple ?? (process.platform === "darwin" && process.arch === "arm64"),
    ram: freemem(),
    ...(result.kind === "cpu" ? { free: freemem(), total: totalmem() } : {}),
  }))
}

export function createRunner() {
  let child
  let currentPlan
  let status = { phase: "idle" }
  function stop() {
    if (child) {
      child.kill()
      child = null
    }
    status = { phase: "idle" }
  }
  function start(id, plan = { format: "" }) {
    if (!validId(id)) throw Error("Use a Hugging Face model ID.")
    if (!validPlan(plan)) throw Error("Check the selected model file and format.")
    const variant =
      plan.file ||
      (plan.fourBit
        ? "4-bit"
        : plan.format + (plan.format.startsWith("exl") ? plan.revision || "" : ""))
    if (child) throw Error("Stop the running model first.")
    const job = randomUUID()
    const worker = spawn(
      python,
      ["-u", "server/local.py", "--managed", id, "--plan", JSON.stringify(plan)],
      options,
    )
    child = worker
    currentPlan = plan
    const startedAt = Date.now()
    status = { phase: "starting", id, job, variant, startedAt }
    const lines = createInterface({ input: worker.stdout })
    let failure =
      "Couldn’t load this model. Check your connection, available memory and disk space."
    const timeout = setTimeout(
      () => {
        failure = "Loading timed out. Try a smaller model."
        worker.kill()
      },
      60 * 60 * 1000,
    )
    lines.on("line", (line) => {
      if (worker !== child || !line.startsWith("EMBER ")) return
      let data
      try {
        data = JSON.parse(line.slice(6))
      } catch {
        return
      }
      if (data.error) {
        failure = data.error
        return
      }
      if (data.phase === "ready") clearTimeout(timeout)
      status = { ...data, id, job, variant, startedAt }
    })
    worker.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("ModuleNotFoundError"))
        failure = "Install the Python packages in server/requirements.txt."
    })
    function end() {
      clearTimeout(timeout)
      if (child !== worker) return
      child = null
      status = { phase: "failed", id, job, variant, error: failure }
    }
    worker.on("error", () => {
      failure = "Python not found. Install Python and the Mistl requirements."
      end()
    })
    worker.on("close", end)
  }
  async function stats() {
    if (status.phase !== "ready" || !status.port) {
      return {
        ramUsed: totalmem() - freemem(),
        ramTotal: totalmem(),
      }
    }
    try {
      const res = await fetch(`http://127.0.0.1:${status.port}/v1/stats`, {
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) throw Error()
      const data = await res.json()
      return {
        ...data,
        ramUsed: data.ramUsed ?? totalmem() - freemem(),
        ramTotal: data.ramTotal ?? totalmem(),
      }
    } catch {
      return {
        ramUsed: totalmem() - freemem(),
        ramTotal: totalmem(),
      }
    }
  }
  return {
    stop,
    stats,
    async count({ job, messages }, signal) {
      if (!job || job !== status.job || status.phase !== "ready" || !status.port)
        throw Error("Model changed.")
      const res = await fetch(`http://127.0.0.1:${status.port}/v1/prompt-size`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: status.id, messages }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      })
      if (!res.ok || status.job !== job) throw Error("Could not count tokens.")
      return res.json()
    },
    run({ action, id, job, plan, contextSize }) {
      if (action === "start") start(id, plan)
      else if (action === "resize") {
        if (
          !job ||
          job !== status.job ||
          status.phase !== "ready" ||
          !status.context?.fixed ||
          !validContext(contextSize) ||
          (status.context.maximum && contextSize > status.context.maximum)
        )
          throw Error("Check the model and context limit.")
        const previous = status.id
        const next = { ...currentPlan, contextSize }
        stop()
        start(previous, next)
      } else if (action === "stop") {
        if (!job || job !== status.job) throw Error("This model is no longer running.")
        stop()
      } else if (action !== "status") throw Error("Unknown action.")
      return status
    },
  }
}

export function libraryApi(runner) {
  return async (req, res) => {
    const reply = (status, value) => {
      if (res.destroyed) return
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(value))
    }
    if (!localRequest(req)) return reply(403, { error: "Open Mistl on localhost." })
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    try {
      let body = ""
      req.setEncoding("utf8")
      for await (const chunk of req) {
        body += chunk
        if (body.length > (req.url === "/count" ? 4 * 1024 ** 2 : 8192))
          return reply(413, { error: "Request too large." })
      }
      const input = JSON.parse(body)
      if (req.url === "/count") return reply(200, await runner.count(input, abort.signal))
      if (req.url === "/search") {
        const page = input.alternatives
          ? await alternatives(input, COLAB_GPU_CATALOG[input.alternatives], abort.signal)
          : await catalog(input, abort.signal)
        return reply(200, page)
      }
      if (req.url === "/inspect") return reply(200, await inspectModel(input, "", true, abort.signal))
      if (req.url === "/runtime") return reply(200, runner.run(input))
      if (req.url === "/stats") return reply(200, await runner.stats())
      if (req.url === "/device") return reply(200, await hardware(input.refresh === true))
      reply(404, { error: "Unknown library route." })
    } catch (error) {
      const message =
        error.constructor === Error ? error.message : "Can’t reach Hugging Face right now."
      reply(400, { error: message })
    }
  }
}
