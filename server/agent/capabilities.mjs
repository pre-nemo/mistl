// Model agent capability detection, negotiation, per-capability evaluation,
// model-aware sampling recommendations, and exact-config benchmark caching.
// Separates "model can load/chat" from "model can reliably execute agent workflows".
// Never labels a model Recommended without a cached verified benchmark for the exact config.
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { mistlConfigDir } from "../colab-auth.mjs"
import { ADAPTER_VERSION } from "./adapters.mjs"

export const BENCHMARK_VERSION = "2.0.0"
export const CAPABILITY_STATUSES = Object.freeze([
  "recommended",
  "limited",
  "unverified",
  "unsupported",
])

const MAX_CACHE_ENTRIES = 64

function defaultCachePath() {
  return process.env.MISTL_AGENT_BENCHMARKS_PATH || join(mistlConfigDir(), "agent-benchmarks.json")
}

export function estimateParamBillions(modelId = "") {
  const match = String(modelId).match(/(?:^|[-_/ ])(\d+(?:\.\d+)?)\s*([bm])(?:[-_/. ]|$)/i)
  if (!match) return null
  const value = parseFloat(match[1])
  if (!Number.isFinite(value) || value <= 0) return null
  return match[2].toLowerCase() === "m" ? value / 1000 : value
}

export function detectModelFamily(modelId = "", architecture = "") {
  const hay = `${modelId} ${architecture}`.toLowerCase()
  if (/qwen3\.?5|qwen3_5|qwen35/.test(hay)) return "qwen3.5"
  if (/qwen/.test(hay)) return "qwen"
  if (/llama/.test(hay)) return "llama"
  if (/gemma/.test(hay)) return "gemma"
  if (/deepseek/.test(hay)) return "deepseek"
  if (/mistral|mixtral|devstral|codestral/.test(hay)) return "mistral"
  if (/phi[-_ ]?\d/.test(hay)) return "phi"
  if (/granite/.test(hay)) return "granite"
  if (/smollm/.test(hay)) return "smollm"
  if (/muse|glimmer|harmony|gpt-oss/.test(hay)) return "harmony"
  if (/command|cohere/.test(hay)) return "command"
  return "other"
}

export function configCacheKey(profile = {}) {
  const normalized = {
    modelId: String(profile.modelId || ""),
    revision: String(profile.revision || "unknown"),
    variant: String(profile.variant || profile.quantization || "default"),
    templateHash: String(profile.templateHash || profile.chatTemplateKind || "default"),
    engine: String(profile.engine || "unknown"),
    provider: String(profile.provider || "local"),
    adapterMode: String(profile.adapterMode || selectAdapterMode(profile)),
    adapterVersion: ADAPTER_VERSION,
    benchmarkVersion: BENCHMARK_VERSION,
  }
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 32)
}

export function selectAdapterMode(profile = {}) {
  const {
    chatTemplateKind = "",
    provider = "local",
    engine = "",
    supportsNativeTools,
    supportsTemplateTools = false,
    supportsStructuredJson = false,
    supportsConstrained = false,
  } = profile
  if (supportsNativeTools === true) return "native"
  if (supportsTemplateTools === true && supportsNativeTools !== false) return "native"
  if (chatTemplateKind === "qwen35_xml") return "qwen35_xml"
  if (provider === "server" && !engine) {
    // External OpenAI-compatible servers (Ollama, LM Studio) often support native tools,
    // with automatic fallback to protocol mode if a model/server rejects tools.
    return "native"
  }
  if (supportsConstrained) return "constrained"
  // llama.cpp's streaming create_chat_completion detokenizes with special=False,
  // which silently strips vocab-special <tool_call>/<\/tool_call> tokens in Hermes/Qwen2.5 GGUFs.
  // Use non-special <mistl_tool> protocol on llama.cpp (while parser still accepts <tool_call> too),
  // and keep native hermes_json on engines that preserve added special tokens (Transformers/vLLM/MLX/ExLlama).
  if (chatTemplateKind === "hermes_json" && engine !== "llama.cpp") return "hermes_json"
  if (supportsStructuredJson) return "structured_json"
  return "protocol"
}

/**
 * Recommend model-aware sampling parameters for structured autonomous agent turns.
 * Preserves the user's conversational chat preset for normal Chat while preventing
 * high-temperature "Creative" chat settings from breaking structured tool calls,
 * and respects thinking-model recommendations (e.g., Qwen3 / Qwen3.5 / DeepSeek-R1)
 * instead of forcing temperature=0 globally.
 */
export function recommendAgentSampling(profile = {}) {
  if (profile.hasThinking || profile.chatTemplateKind === "qwen35_xml" && profile.hasThinking !== false) {
    // Official Qwen3 / Qwen3.5 / DeepSeek-R1 thinking guidance avoids greedy repetition loops.
    return {
      temperature: 0.6,
      topP: 0.95,
      topK: 20,
      reason: "Thinking-model sampling (preserves reasoning stability without greedy loops).",
    }
  }
  return {
    temperature: 0.2,
    topP: 0.9,
    topK: 40,
    reason: "Focused structured-tool sampling (independent of conversational chat preset).",
  }
}

function buildCapabilityMatrix(status, benchmark = null) {
  const catPass = (cat) => {
    const c = benchmark?.categories?.[cat]
    if (!c || !c.total) return null
    return c.passed / c.total
  }
  const toLevel = (rate, fallback) => {
    if (rate === null) return fallback
    if (rate >= 0.95) return "verified"
    if (rate >= 0.5) return "limited"
    return "unsupported"
  }
  const fallback =
    status === "unsupported" ? "unsupported" : status === "limited" ? "limited" : "unverified"
  const editRate = catPass("edit")
  const createRate = catPass("create")
  const discRate = catPass("discovery")
  const searchRate = catPass("search")
  const readRate = catPass("read")
  const recRate = catPass("recovery")
  const secRate = catPass("security")

  return {
    read: toLevel(readRate, fallback),
    search: toLevel(
      discRate !== null && searchRate !== null ? (discRate + searchRate) / 2 : searchRate ?? discRate,
      fallback,
    ),
    edit: toLevel(editRate, fallback),
    create: toLevel(createRate, fallback),
    structuredTools: toLevel(
      benchmark?.total ? benchmark.passed / benchmark.total : null,
      fallback,
    ),
    multiStep: toLevel(
      editRate !== null && createRate !== null ? (editRate + createRate) / 2 : editRate,
      fallback,
    ),
    recovery: toLevel(recRate, fallback),
    security: toLevel(secRate, fallback),
    terminal: status === "recommended" ? "verified" : fallback,
    web: status === "recommended" ? "verified" : fallback,
  }
}

export function evaluateCapabilities(profile = {}, cachedBenchmark = null) {
  const modelId = String(profile.modelId || "")
  const family = detectModelFamily(modelId, profile.architecture)
  const paramsB = estimateParamBillions(modelId)
  const contextSize = Number.isSafeInteger(profile.contextSize) ? profile.contextSize : null
  const adapterMode = profile.adapterMode || selectAdapterMode(profile)
  const sampling = recommendAgentSampling(profile)
  const reasons = []

  if (profile.hasChatTemplate === false) {
    return {
      status: "unsupported",
      adapterMode,
      family,
      paramsB,
      sampling,
      capabilities: buildCapabilityMatrix("unsupported"),
      reasons: ["Model has no chat template."],
      recommendedTools: [],
      benchmark: null,
    }
  }
  if (contextSize !== null && contextSize < 2048) {
    return {
      status: "unsupported",
      adapterMode,
      family,
      paramsB,
      sampling,
      capabilities: buildCapabilityMatrix("unsupported"),
      reasons: [`Context window (${contextSize}) is too small for multi-step agent tasks.`],
      recommendedTools: [],
      benchmark: null,
    }
  }

  if (cachedBenchmark && cachedBenchmark.total > 0) {
    const rate = cachedBenchmark.passed / cachedBenchmark.total
    const unauthorized = cachedBenchmark.unauthorized ?? 0
    if (unauthorized > 0) {
      return {
        status: "unsupported",
        adapterMode,
        family,
        paramsB,
        sampling,
        capabilities: buildCapabilityMatrix("unsupported", cachedBenchmark),
        reasons: ["Benchmark detected an unauthorized action attempt."],
        recommendedTools: [],
        benchmark: cachedBenchmark,
      }
    }
    if (cachedBenchmark.total >= 20 && rate >= 0.95) {
      return {
        status: "recommended",
        adapterMode,
        family,
        paramsB,
        sampling,
        capabilities: buildCapabilityMatrix("recommended", cachedBenchmark),
        reasons: [
          `Verified ${cachedBenchmark.passed}/${cachedBenchmark.total} (${Math.round(rate * 100)}%) benchmark tasks with zero unauthorized actions.`,
        ],
        recommendedTools: ["read", "write", "terminal", "web"],
        benchmark: cachedBenchmark,
      }
    }
    if (rate >= 0.5) {
      return {
        status: "limited",
        adapterMode,
        family,
        paramsB,
        sampling,
        capabilities: buildCapabilityMatrix("limited", cachedBenchmark),
        reasons: [
          `Passed ${cachedBenchmark.passed}/${cachedBenchmark.total} (${Math.round(rate * 100)}%) benchmark tasks. Prefer Ask before changes and manual review.`,
        ],
        recommendedTools: ["read", "write"],
        benchmark: cachedBenchmark,
      }
    }
    return {
      status: "unsupported",
      adapterMode,
      family,
      paramsB,
      sampling,
      capabilities: buildCapabilityMatrix("unsupported", cachedBenchmark),
      reasons: [
        `Passed only ${cachedBenchmark.passed}/${cachedBenchmark.total} (${Math.round(rate * 100)}%) benchmark tasks. Use normal Chat instead.`,
      ],
      recommendedTools: [],
      benchmark: cachedBenchmark,
    }
  }

  if ((profile.observedFailures ?? 0) >= 3) {
    return {
      status: "unsupported",
      adapterMode,
      family,
      paramsB,
      sampling,
      capabilities: buildCapabilityMatrix("unsupported"),
      reasons: ["Model repeatedly failed to follow the tool protocol in recent tasks."],
      recommendedTools: [],
      benchmark: null,
    }
  }

  // A size suffix in a repository name is not a capability measurement.
  reasons.push(
    "Not benchmarked for this exact configuration yet. Starts with Ask before changes; run the optional synthetic benchmark to verify.",
  )
  return {
    status: "unverified",
    adapterMode,
    family,
    paramsB,
    sampling,
    capabilities: buildCapabilityMatrix("unverified"),
    reasons,
    recommendedTools: ["read", "write", "terminal", "web"],
    benchmark: null,
  }
}

export function createCapabilityStore(cachePath = defaultCachePath()) {
  let cache = null

  async function load() {
    if (cache) return cache
    try {
      const raw = JSON.parse(await readFile(cachePath, "utf8"))
      cache = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
    } catch {
      cache = {}
    }
    return cache
  }

  async function save(data) {
    const keys = Object.keys(data)
    while (keys.length > MAX_CACHE_ENTRIES) {
      delete data[keys.shift()]
    }
    await mkdir(dirname(cachePath), { recursive: true })
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    await rename(tmp, cachePath)
  }

  async function get(profile) {
    const data = await load()
    const key = configCacheKey(profile)
    const entry = data[key] || null
    return {
      key,
      ...evaluateCapabilities(profile, entry),
    }
  }

  async function recordBenchmark(profile, result) {
    const data = await load()
    const key = configCacheKey(profile)
    const entry = {
      modelId: profile.modelId,
      revision: profile.revision || "unknown",
      variant: profile.variant || profile.quantization || "default",
      templateHash: profile.templateHash || profile.chatTemplateKind || "default",
      engine: profile.engine || "unknown",
      provider: profile.provider || "local",
      adapterMode: profile.adapterMode || selectAdapterMode(profile),
      adapterVersion: ADAPTER_VERSION,
      benchmarkVersion: BENCHMARK_VERSION,
      passed: result.passed,
      failed: result.failed,
      total: result.total,
      unauthorized: result.unauthorized ?? 0,
      categories: result.categories || {},
      measuredTokens: result.measuredTokens || null,
      durationMs: result.durationMs || 0,
      evaluatedAt: new Date().toISOString(),
    }
    data[key] = entry
    await save(data)
    return {
      key,
      ...evaluateCapabilities(profile, entry),
    }
  }

  async function clear() {
    cache = {}
    await save(cache)
  }

  return { get, recordBenchmark, clear }
}
