import { setTimeout as delay } from "node:timers/promises"
import { catalog, fetchMetadata, knownSnapshot, summarize, validId } from "./hub.mjs"
import { validPlan, tensorFiles, textConditional } from "./weights.mjs"
import { denseCache, readGguf } from "./gguf.mjs"
import { headerKey, recalledHeader, rememberHeader } from "./gguf-cache.mjs"
import { llamaProblem } from "./llama-support.mjs"
import { transformersSupport } from "./transformers-support.mjs"
import { engine, fileProblem, fitOnColab } from "../src/lib/engines.mjs"

const root = "https://huggingface.co"
const revisionPattern = /^[a-f0-9]{40}$/
const cache = new Map()
const snapshotKey = (id, revision, file, preview) =>
  JSON.stringify([id, revision, file || "", !!(file && preview)])

// Cancelling a launch stops its transfer unless another tab still needs it.
// A quick preview can reuse a completed deep check, but never waits for one.
function lookup(key, signal, completedOnly = false) {
  const entry = cache.get(key)
  if (!entry || entry.expires <= Date.now() || entry.controller.signal.aborted) return
  if (entry.complete) return entry.task
  if (completedOnly) return
  entry.readers++
  if (!signal) return entry.task
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (--entry.readers === 0) entry.controller.abort()
      reject(signal.reason)
    }
    signal.addEventListener("abort", cancel, { once: true })
    entry.task.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel))
  })
}

// Only public metadata is shared, never credentials, signed download URLs or prompts.
function cached(key, load, token, signal) {
  signal?.throwIfAborted()
  if (token) return load(signal)
  const previous = lookup(key, signal)
  if (previous) return previous
  if (cache.size >= 64) cache.delete(cache.keys().next().value)
  const entry = { controller: new AbortController(), readers: 0, expires: Infinity }
  entry.task = load(entry.controller.signal).then(
    (value) => {
      entry.complete = true
      entry.expires = Date.now() + 120_000
      return value
    },
    (error) => {
      if (cache.get(key) === entry) cache.delete(key)
      throw error
    },
  )
  cache.set(key, entry)
  return lookup(key, signal)
}

async function requestFile(url, { token, range, head, signal }) {
  let next = new URL(url)
  for (let redirects = 0; redirects <= 4; redirects++) {
    const headers = {}
    if (token && next.origin === root) headers.Authorization = "Bearer " + token
    if (range) headers.Range = range
    const request = range ? fetch : fetchMetadata
    const res = await request(next, {
      method: head ? "HEAD" : "GET",
      headers,
      redirect: "manual",
      signal,
    })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel()
      const location = res.headers.get("location")
      if (!location) throw Error("Missing file location.")
      next = new URL(location, next)
      if (
        next.protocol !== "https:" ||
        next.username ||
        next.password ||
        next.port ||
        !(
          next.origin === root ||
          next.hostname.endsWith(".hf.co") ||
          next.hostname.endsWith(".huggingface.co")
        )
      )
        throw Error("Unexpected file location.")
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw Object.assign(Error("File unavailable."), { status: res.status })
    }
    return res
  }
  throw Error("Too many redirects.")
}

// Keep signed URLs, access tokens and transport diagnostics out of API errors.
function checkFailure(error) {
  if (error.resumeHeader) return Error("File check paused. Retry within two minutes to resume.")
  if ([401, 403].includes(error.status)) return Error("Model access required.")
  if (error.status === 429) return Error("Hugging Face is busy. Try again in a few minutes.")
  if (error.status === 404) return Error("The model files changed. Open the model again.")
  if (error.name === "TimeoutError" || error.status === 408)
    return Error("Hugging Face file check timed out. Try again.")
  return Error("Could not check Hugging Face files. Try again.")
}

async function metadata(url, limit, { token, head } = {}) {
  const res = await requestFile(url, { token, head, signal: AbortSignal.timeout(12000) })
  if (head) return true
  const chunks = []
  let total = 0
  for await (const chunk of res.body) {
    total += chunk.byteLength
    if (total > limit) throw Error("Metadata too large.")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

function resolve(id, revision, path) {
  return (
    root +
    "/" +
    id +
    "/resolve/" +
    revision +
    "/" +
    path.split("/").map(encodeURIComponent).join("/")
  )
}

async function manifest(id, revision, token) {
  const endpoint =
    root + "/api/models/" + id + (revision ? "/revision/" + revision : "") + "?blobs=true"
  return cached(
    endpoint,
    async () => {
      let raw
      try {
        raw = await metadata(endpoint, 8 * 1024 ** 2, { token })
      } catch (err) {
        throw checkFailure(err)
      }
      if (
        raw?.id?.toLowerCase() !== id.toLowerCase() ||
        !revisionPattern.test(raw.sha) ||
        (revision && raw.sha !== revision) ||
        !Array.isArray(raw.siblings)
      )
        throw Error("The model files changed. Open the model again.")
      return raw
    },
    token,
  )
}

const previewBytes = 128 * 1024
const headerLimit = 12 * 1024 ** 2
const largeTokenizerLimit = 16 * 1024 ** 2

// One short-lived public transfer, in memory only. This is a byte buffer,
// never a compatibility result. A retry must still parse the complete header.
let interrupted
function pauseHeader(key, bytes, offset, limit, skipped) {
  clearTimeout(interrupted?.timer)
  const timer = setTimeout(() => {
    interrupted = undefined
  }, 120_000)
  timer.unref()
  interrupted = { key, bytes, offset, limit, skipped, timer }
}

function resumeHeader(key) {
  if (!key || interrupted?.key !== key) return
  const saved = interrupted
  interrupted = undefined
  clearTimeout(saved.timer)
  return saved
}

// Each continuation must start at the next unread byte of the pinned file.
// Refuse a CDN that ignores Range, even if the first bytes look like a GGUF.
function matchesRange(res, start, end, size) {
  const length = res.headers.get("content-length")
  if (length !== null && Number(length) !== end - start) return false
  if (res.status === 200) return start === 0 && end === size && Number(length) === size
  const bounds = res.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i)
  return (
    res.status === 206 &&
    bounds &&
    +bounds[1] === start &&
    +bounds[2] === end - 1 &&
    (bounds[3] === "*" || (+bounds[3] >= end && (!size || +bounds[3] === size)))
  )
}

// Large vocabularies can take over a minute on a healthy connection. Time out
// inactivity separately from the overall budget. Resume only verified ranges.
async function headerBytes(url, size, token, cancel, { prefix, initial, key } = {}) {
  const max = Math.min(size || Infinity, prefix ? largeTokenizerLimit : previewBytes)
  const saved = resumeHeader(key)
  let limit = saved?.limit ?? Math.min(max, headerLimit)
  const bytes = saved?.bytes ?? Buffer.alloc(max)
  let offset = saved?.offset ?? (prefix ? prefix.copy(bytes) : 0)
  const stride = 256 * 1024
  let milestone = Math.max(offset + stride, initial?.minimumBytes || 0)
  const deadline = AbortSignal.timeout(prefix ? 240_000 : 24_000)
  const budget = cancel ? AbortSignal.any([deadline, cancel]) : deadline
  let retries = 0
  let skipped = saved?.skipped ?? 0
  let received = 0
  let transferMs = 0
  nextRange: for (;;) {
    budget.throwIfAborted()
    const idle = new AbortController()
    const signal = AbortSignal.any([budget, idle.signal])
    const timer = setTimeout(
      () => idle.abort(new DOMException("File transfer stalled.", "TimeoutError")),
      prefix ? 20_000 : 12_000,
    )
    try {
      const range = `bytes=${offset}-${limit - 1}`
      const started = performance.now()
      const res = await requestFile(url, { token, range, signal })
      const opened = performance.now()
      if (!matchesRange(res, offset, limit, size) || !res.body) {
        await res.body?.cancel()
        throw Error("Unexpected file range.")
      }
      for await (const chunk of res.body) {
        if (offset + chunk.length > limit) throw Error("Unexpected file range.")
        if (!chunk.length) continue
        timer.refresh()
        bytes.set(chunk, offset)
        offset += chunk.length
        received += chunk.length
        if (offset >= milestone && offset < limit) {
          const part = bytes.subarray(0, offset)
          const info = readGguf(part, size)
          if (!info.partial) return part
          // Only seek past a fixed-size array if transferring its remaining
          // payload would be slower than opening another verified range.
          const elapsed = transferMs + performance.now() - opened
          if (
            skipped < 2 &&
            info.skipTo < limit &&
            info.skipTo - offset >= 512 * 1024 &&
            ((info.skipTo - offset) * elapsed) / received > 1.5 * (opened - started) + 250
          ) {
            offset = info.skipTo
            milestone = offset + 1
            skipped++
            transferMs = elapsed
            continue nextRange
          }
          // Unread strings each need at least an eight-byte length. Avoid
          // rescanning the same vocabulary while that minimum is unavailable.
          milestone = Math.max(offset + stride, info.minimumBytes)
        }
      }
      if (offset === limit) {
        const part = bytes.subarray(0, offset)
        if (limit === max) return part
        // Extend only for a large vocabulary followed by a merge table. No
        // second budget or re-download of the already checked prefix.
        const info = readGguf(part, size)
        if (!info.partial || !info.largeTokenizer) return part
        limit = max
        milestone = Math.max(offset + stride, info.minimumBytes)
        continue
      }
      throw Error("Incomplete file range.", { cause: "truncated" })
    } catch (error) {
      const transient =
        idle.signal.aborted ||
        error instanceof TypeError ||
        error.cause === "truncated" ||
        [408, 500, 502, 503, 504].includes(error.status)
      if (
        key &&
        !cancel?.aborted &&
        offset > prefix.length &&
        offset < limit &&
        (deadline.aborted || (transient && retries >= 2))
      ) {
        pauseHeader(key, bytes, offset, limit, skipped)
        throw Object.assign(Error("Header transfer interrupted."), { resumeHeader: true })
      }
      budget.throwIfAborted()
      if (!transient || offset >= limit || retries >= (prefix ? 2 : 1))
        throw idle.signal.reason || error
    } finally {
      clearTimeout(timer)
    }
    await delay(300 * ++retries, undefined, { signal: budget })
  }
}

async function inspectGguf(url, file, descriptor, token, preview, signal, isPublic) {
  const size = descriptor?.size
  let info
  let saveKey
  try {
    const prefix = await cached(
      "header:" + url,
      (shared) => headerBytes(url, size, token, shared),
      token,
      signal,
    )
    signal?.throwIfAborted()
    info = readGguf(prefix, size)
    if (
      info.partial &&
      prefix.length < (size || Infinity) &&
      !llamaProblem(info.architecture, info.tensorTypes)
    ) {
      const key = isPublic && !token && headerKey(url, descriptor, prefix)
      const verified = key && (await recalledHeader(key))
      signal?.throwIfAborted()
      if (verified) info = verified
      else if (!preview) {
        const header = await headerBytes(url, size, token, signal, { prefix, initial: info, key })
        info = readGguf(header, size)
        saveKey = key
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    throw checkFailure(error)
  }
  if (info.problem) return info
  const expected = Number(file.match(/-00001-of-(\d{5})\.gguf$/i)?.[1] || 1)
  if (info.splitCount !== undefined && info.splitCount !== expected)
    return { problem: "The GGUF header and split files don’t match." }
  if (!info.architecture) throw Error("Could not check Hugging Face files. Try again.")
  if (saveKey && !info.partial && !llamaProblem(info.architecture, info.tensorTypes))
    await rememberHeader(saveKey, info)
  if (!preview && info.partial) {
    info.warning =
      "Mistl couldn’t verify the entire GGUF header. Loading may still use compute units."
    info.unverified = true
  }
  return info
}

async function inspectFiles(raw, plan, token, preview, signal) {
  const id = raw.id
  const files = raw.siblings
  const has = (path) => files.some((f) => f.rfilename === path)
  const location = (path) => resolve(id, raw.sha, path)
  const configFile = async (path) => {
    try {
      const value = await metadata(
        location(path),
        path === "config.json" ? 1024 ** 2 : 8 * 1024 ** 2,
        { token },
      )
      if (!value || typeof value !== "object" || Array.isArray(value)) throw Error()
      return value
    } catch (error) {
      throw checkFailure(error)
    }
  }
  const gated = !!raw.gated
  const canRead = !gated || !!token
  const gguf = plan.format === "gguf"
  const jinja = files.some((f) => f.rfilename === "chat_template.jinja" && f.size !== 0)
  const [config, tokenizer, index] =
    !gguf && canRead
      ? await Promise.all([
          has("config.json") ? configFile("config.json") : null,
          !jinja && has("tokenizer_config.json") ? configFile("tokenizer_config.json") : null,
          has("model.safetensors.index.json") ? configFile("model.safetensors.index.json") : null,
        ])
      : []
  const merged = { ...raw.config, ...config }
  const model = summarize({ ...raw, gguf: gguf ? raw.gguf : undefined, config: merged })
  const variant = model.variants?.find((v) => (gguf ? v.file === plan.file : v.format !== "gguf"))
  if (!variant)
    return { problem: model.unsupported || "The selected weights are missing or incomplete." }
  const format = variant.format
  const facts = {
    format,
    revision: raw.sha,
    gated,
    params:
      !format && Number.isSafeInteger(raw.safetensors?.total)
        ? raw.safetensors.total
        : model.params,
    approximate: model.approximate,
    architecture: model.architecture,
    bytes: variant.bytes,
    contextMax: model.contextMax,
  }
  const file = variant.file || tensorFiles(files)[0]?.rfilename
  if (gated && token) {
    try {
      await metadata(location(file), 0, { token, head: true })
    } catch (error) {
      throw checkFailure(error)
    }
  }
  if (!canRead) return { ...facts, warning: "Access checked on Run." }
  if (gguf) {
    const problem = fileProblem(file)
    if (problem) return { ...facts, problem }
    const descriptor = files.find((f) => f.rfilename === file)
    const info = await inspectGguf(
      location(file),
      file,
      descriptor,
      token,
      preview,
      signal,
      raw.private === false && raw.gated === false,
    )
    if (info.problem) return { ...facts, problem: info.problem }
    facts.architecture = info.architecture
    facts.colabIssue = llamaProblem(info.architecture, info.tensorTypes)
    if (info?.contextMax > 0 && info.contextMax <= 2 ** 24) facts.contextMax = info.contextMax
    facts.cacheBytesPerToken = info?.cacheBytesPerToken
    if (info.partial && preview)
      facts.warning = "Mistl checks the remaining file details before requesting a GPU."
    else if (info.unverified) {
      facts.unverified = true
      facts.warning = info.warning
    }
  } else {
    const text = merged.text_config || merged
    const quant = merged.quantization_config
    if (
      (format === "fp8" && ["dynamic", "static"].includes(quant?.activation_scheme)) ||
      (format === "compressed-tensors" &&
        Object.values(quant?.config_groups || {}).some(
          (group) =>
            group?.input_activations?.type === "float" && group.input_activations.num_bits === 8,
        ))
    )
      facts.fp8Activations = true
    facts.cacheBytesPerToken = denseCache(text.model_type, text)
    facts.conditional = textConditional(merged.architectures?.[0])
    if (engine(format) === "Transformers") Object.assign(facts, transformersSupport(merged))
    if (index) {
      const names = new Map(tensorFiles(files).map((f) => [f.rfilename, f.size]))
      const required = new Set(Object.values(index.weight_map || {}))
      if (!required.size || [...required].some((name) => !names.has(name)))
        return { ...facts, problem: "The weight index references missing files." }
      if (!has("model.safetensors"))
        facts.bytes = [...required].reduce((total, name) => total + names.get(name), 0) || null
    } else if (engine(format) === "Transformers" && !has("model.safetensors")) {
      return {
        ...facts,
        problem: "This checkpoint needs a model.safetensors file or a complete weight index.",
      }
    }
    const template =
      tokenizer?.chat_template ??
      (!jinja && has("chat_template.json")
        ? (await configFile("chat_template.json")).chat_template
        : null)
    const hasText = (value) => typeof value === "string" && !!value.trim()
    const usableTemplate =
      hasText(template) ||
      (Array.isArray(template)
        ? template.some((t) => t?.name === "default" && hasText(t.template))
        : hasText(template?.default))
    if (!jinja && !usableTemplate) return { ...facts, problem: "This model has no chat template." }
    if (
      format === "" &&
      Object.keys(raw.safetensors?.parameters || {}).some((type) => /^F8_/.test(type))
    )
      return { ...facts, problem: "These FP8 weights need a supported compression configuration." }
    if (
      !config ||
      (!jinja && !tokenizer?.chat_template) ||
      merged.auto_map ||
      !model.architecture ||
      model.architecture === "—"
    )
      facts.warning = "Full model support can only be checked on load."
  }
  return facts
}

export async function inspectModel({ id, plan }, token = "", preview = false, signal) {
  signal?.throwIfAborted()
  if (!validId(id) || !validPlan(plan)) throw Error("Check the selected model file and format.")
  if (typeof token !== "string" || token.length > 1024 || /[\r\n]/.test(token))
    throw Error("Check your read token.")
  if (plan.revision && !token) {
    for (const mode of preview ? [false, true] : [false]) {
      const key = snapshotKey(id, plan.revision, plan.file, mode)
      const existing = lookup(key, signal, preview && !mode && !!plan.file)
      if (existing) return existing
    }
  }
  const known = plan.revision && !token && knownSnapshot(id, plan.revision)
  const raw = known || (await manifest(id, plan.revision, token))
  if (preview && !token && !plan.revision) {
    const full = lookup(snapshotKey(id, raw.sha, plan.file, false), signal, true)
    if (full) return full
  }
  const key = snapshotKey(id, raw.sha, plan.file, preview)
  return cached(key, (shared) => inspectFiles(raw, plan, token, preview, shared), token, signal)
}

// Only on explicit request. Bound the number of Hub lookups and examine one
// candidate per repository. A result is a different model for review, not a
// silent replacement or a promise of identical output.
export async function alternatives({ query, exclude }, gpu, signal) {
  if (
    !validId(exclude) ||
    !gpu?.vramGiB ||
    typeof query !== "string" ||
    !/^[\w.-]{1,96}$/.test(query)
  )
    throw Error("Choose a model and GPU.")
  const { models } = await catalog({ query }, signal)
  const candidates = models
    .filter(
      (m) =>
        m.id.toLowerCase() !== exclude.toLowerCase() &&
        m.format !== "mlx" &&
        m.format !== "quantized",
    )
    .slice(0, 5)
  const results = await Promise.allSettled(
    candidates.map(async ({ id }) => {
      const raw = await manifest(id)
      signal.throwIfAborted()
      const model = summarize(raw)
      const choices = (model.variants || [])
        .filter((v) => {
          if (!validPlan(v)) return false
          const { usage, problem } = fitOnColab(v, { ...model, bytes: v.bytes }, gpu)
          return !problem && usage.ratio > 0 && usage.ratio <= 1
        })
        .sort((a, b) => Number(!!a.format) - Number(!!b.format) || b.bytes - a.bytes)
      const selected = choices[0]
      if (!selected) return
      const facts = await inspectModel({ id, plan: selected }, "", true, signal)
      signal.throwIfAborted()
      const { problem, usage } = fitOnColab(selected, facts, gpu)
      if (problem || usage.ratio > 1 || facts.format !== selected.format) return
      return {
        ...model,
        format: selected.format,
        variants: [selected, ...model.variants.filter((v) => v !== selected)],
      }
    }),
  )
  signal.throwIfAborted()
  if (results.length && results.every((r) => r.status === "rejected"))
    throw Error("Could not check Hugging Face files. Try again.")
  const matches = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []))
  return { models: matches.sort((a, b) => Number(!!a.format) - Number(!!b.format)), cursor: "" }
}

// Authoritative check before stopping the current kernel or requesting a GPU.
// Rebuild the worker plan from trusted metadata. Never forward arbitrary request fields.
export function prepareColab(plan, facts, gpu, token) {
  if (facts.problem || facts.colabIssue)
    throw Object.assign(Error(facts.problem || facts.colabIssue), { fileCheck: "unsupported" })
  if (!gpu) throw Error("Choose an available Colab GPU.")
  if (facts.gated && !token) throw Error("Model access required. Enter a Hugging Face read token.")
  if (plan.format !== facts.format || (plan.revision && plan.revision !== facts.revision))
    throw Error("The model files changed. Open the model again.")
  const { problem, usage } = fitOnColab(plan, facts, gpu)
  if (problem) throw Error(problem)
  if (facts.unverified && (plan.allowUnverified !== true || !plan.revision))
    throw Object.assign(Error(facts.warning), { fileCheck: "unverified" })
  const next = {
    format: facts.format,
    revision: facts.revision,
    gated: !!facts.gated,
    fourBit: !!plan.fourBit,
    contextSize: plan.contextSize || 0,
    engine: engine(facts.format),
    conditional: !!facts.conditional,
    fp8Activations: !!facts.fp8Activations,
    transformersVersion: facts.transformersVersion,
  }
  if (plan.file) next.file = plan.file
  if (facts.unverified) next.allowUnverified = true
  if (usage.minimumBytes) next.minimumBytes = usage.minimumBytes
  if (facts.bytes && !next.fourBit) next.downloadBytes = facts.bytes
  if (usage.weights && !facts.approximate && !next.fourBit && (!next.format || facts.bytes))
    next.weightBytes = usage.weights
  return next
}
