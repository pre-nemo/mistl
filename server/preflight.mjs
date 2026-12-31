import { catalog, knownSnapshot, summarize, validId } from "./hub.mjs"
import { validPlan, tensorFiles, textConditional } from "./weights.mjs"
import { denseCache, readGguf } from "./gguf.mjs"
import { llamaProblem } from "./llama-support.mjs"
import { transformersSupport } from "./transformers-support.mjs"
import { engine, fileProblem, fitOnColab } from "../src/lib/engines.mjs"

const root = "https://huggingface.co"
const revisionPattern = /^[a-f0-9]{40}$/
const cache = new Map()
const snapshotKey = (id, revision, file, preview) =>
  JSON.stringify([id, revision, file || "", !!(file && preview)])

// Only public metadata is shared, never credentials, signed download URLs or prompts.
async function cached(key, load, token) {
  if (token) return load()
  const previous = cache.get(key)
  if (previous?.expires > Date.now()) return previous.task
  if (cache.size >= 64) cache.delete(cache.keys().next().value)
  const task = load()
  cache.set(key, { task, expires: Date.now() + 120000 })
  try {
    return await task
  } catch (e) {
    if (cache.get(key)?.task === task) cache.delete(key)
    throw e
  }
}

async function metadata(
  url,
  limit,
  { token, range = false, start = 0, head = false, size, done } = {},
) {
  const signal = AbortSignal.timeout(start ? 60000 : 12000)
  let next = new URL(url)
  for (let redirects = 0; redirects <= 4; redirects++) {
    const headers = {}
    if (token && next.origin === root) headers.Authorization = "Bearer " + token
    if (range) headers.Range = "bytes=" + start + "-" + (start + limit - 1)
    const res = await fetch(next, {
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
    if (
      !res.ok ||
      (range && res.status !== 206 && Number(res.headers.get("content-length") || Infinity) > limit)
    ) {
      await res.body?.cancel()
      throw Error([401, 403].includes(res.status) ? "Model access required." : "File unavailable.")
    }
    if (head) return true
    const contentRange = res.headers.get("content-range")
    const bounds = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i)
    if (
      range &&
      ((start && res.status !== 206) ||
        (contentRange &&
          (!bounds || +bounds[1] !== start || (size && bounds[3] !== "*" && +bounds[3] !== size))))
    ) {
      await res.body?.cancel()
      throw Error("Unexpected file range.")
    }
    const chunks = []
    let total = 0
    let milestone = 2 * 1024 ** 2
    for await (const chunk of res.body) {
      total += chunk.byteLength
      if (total > limit) throw Error("Metadata too large.")
      chunks.push(chunk)
      if (done && total >= milestone) {
        const bytes = Buffer.concat(chunks)
        if (done(bytes)) return bytes
        milestone *= 2
      }
    }
    if (range && bounds && total !== +bounds[2] - start + 1) throw Error("Incomplete file range.")
    const bytes = Buffer.concat(chunks)
    return range ? bytes : JSON.parse(bytes.toString("utf8"))
  }
  throw Error("Too many redirects.")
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
        if (err.message === "Model access required.") throw err
        throw Error("Could not check Hugging Face files. Try again.")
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

// A vocabulary can precede both the template and tensor directory. Read a second,
// disjoint range only when needed. Never fetch the entire checkpoint as a fallback.
async function inspectGguf(url, file, size, token, preview) {
  const first = 128 * 1024
  const limit = Math.min(size || Infinity, 12 * 1024 ** 2)
  let prefix
  try {
    prefix = await cached(
      "header:" + url,
      () => metadata(url, first, { token, range: true, size }),
      token,
    )
  } catch (error) {
    if (error.message === "Model access required.") throw error
    throw Error("Could not check Hugging Face files. Try again.")
  }
  let info = readGguf(prefix, size)
  if (
    !preview &&
    info.partial &&
    prefix.length === first &&
    limit > first &&
    !llamaProblem(info.architecture, info.tensorTypes)
  ) {
    const done = (part) => !readGguf(Buffer.concat([prefix, part]), size).partial
    const rest = await metadata(url, limit - first, {
      token,
      range: true,
      start: first,
      size,
      done,
    }).catch(() => {
      throw Error("Could not check Hugging Face files. Try again.")
    })
    info = readGguf(Buffer.concat([prefix, rest]), size)
  }
  if (info.problem) return info
  const expected = Number(file.match(/-00001-of-(\d{5})\.gguf$/i)?.[1] || 1)
  if (info.splitCount !== undefined && info.splitCount !== expected)
    return { problem: "The GGUF header and split files don’t match." }
  if (!info.architecture) throw Error("Could not check Hugging Face files. Try again.")
  if (!preview && info.partial && (!info.template || prefix.length === first)) {
    info.warning =
      "Mistl couldn’t verify the entire GGUF header. Loading may still use compute units."
    info.unverified = true
  }
  return info
}

async function inspectFiles(raw, plan, token, preview) {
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
      if (error.message === "Model access required.") throw error
      throw Error("Could not check Hugging Face files. Try again.")
    }
  }
  const gated = !!raw.gated
  const canRead = !gated || !!token
  const gguf = plan.format === "gguf"
  const jinja = files.some((f) => f.rfilename === "chat_template.jinja" && f.size !== 0)
  const [config, tokenizer] =
    !gguf && canRead
      ? await Promise.all([
          has("config.json") ? configFile("config.json") : null,
          !jinja && has("tokenizer_config.json") ? configFile("tokenizer_config.json") : null,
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
    } catch {
      throw Error("Model access required. Check your Hugging Face read token.")
    }
  }
  if (!canRead) return { ...facts, warning: "Access checked on Run." }
  if (gguf) {
    const problem = fileProblem(file)
    if (problem) return { ...facts, problem }
    const size = files.find((f) => f.rfilename === file)?.size
    const info = await inspectGguf(location(file), file, size, token, preview)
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
    if (has("model.safetensors.index.json")) {
      const index = await configFile("model.safetensors.index.json")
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

export async function inspectModel({ id, plan }, token = "", preview = false) {
  if (!validId(id) || !validPlan(plan)) throw Error("Check the selected model file and format.")
  if (typeof token !== "string" || token.length > 1024 || /[\r\n]/.test(token))
    throw Error("Check your read token.")
  if (plan.revision && !token) {
    for (const mode of preview ? [false, true] : [false]) {
      const existing = cache.get(snapshotKey(id, plan.revision, plan.file, mode))
      if (existing?.expires > Date.now()) return existing.task
    }
  }
  const known = plan.revision && !token && knownSnapshot(id, plan.revision)
  const raw = known || (await manifest(id, plan.revision, token))
  if (preview && !token && !plan.revision) {
    const full = cache.get(snapshotKey(id, raw.sha, plan.file, false))
    if (full?.expires > Date.now()) return full.task
  }
  const key = snapshotKey(id, raw.sha, plan.file, preview)
  return cached(key, () => inspectFiles(raw, plan, token, preview), token)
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
      const facts = await inspectModel({ id, plan: selected }, "", true)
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
