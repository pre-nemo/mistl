// Shared by the library and the allocator. Only exact format identifiers select a loader.
export const engines = {
  "": "Transformers",
  bitsandbytes: "Transformers",
  gguf: "llama.cpp",
  mlx: "MLX LM",
  exl2: "ExLlamaV2",
  exl3: "ExLlamaV3",
  awq: "vLLM",
  gptq: "vLLM",
  fp8: "vLLM",
  "compressed-tensors": "vLLM",
}

export function engine(format) {
  return Object.hasOwn(engines, format) ? engines[format] : ""
}

// Match a filename component, not arbitrary occurrences in the publisher or repo name.
export function auxiliary(file) {
  return (
    /(?:^|[ /._-])(?:mmproj|imatrix|ggml-vocab|dflash|dstrix|dspark|eagle3|draft(?:er)?|mtp|projector|speculative|lora|adapter|vision-encoder|audio-encoder)(?:[ /._-]|$)/i.test(
      file,
    ) || /(?:^|\/)(?:tokenizer|vocab)(?:[._-]|$)/i.test(file)
  )
}

export function fileProblem(file = "") {
  if (auxiliary(file)) return "This is a helper file. Choose the main chat model."
  if (/(?:^|[ /._-])(?:rocmiq|rocmfpx)(?:[ /._-]|$)/i.test(file))
    return "This file needs the ROCmFPX version of llama.cpp."
  if (
    /(?:^|[ /._-])(?:[it]?q\d[\w]*_strix|q4_0_[48]_[48]|iq4_nl_[48]_[48])(?:[ /._-]|$)/i.test(file)
  )
    return "Choose a standard GGUF file for llama.cpp."
  if (/-(?!00001)\d{5}-of-\d{5}\.gguf$/i.test(file))
    return "Select the first file in this split model."
  return ""
}

export function colabProblem(plan, gpu) {
  if (!engine(plan.format)) return "This format needs another runtime."
  if (plan.format === "gguf") return fileProblem(plan.file)
  if (plan.format === "mlx") return "MLX needs a Mac with Apple silicon."
  if (plan.format === "exl3" && gpu === "T4") return "EXL3 needs a newer GPU."
  if (plan.fp8Activations && ["T4", "A100"].includes(gpu))
    return "This FP8 model needs native FP8 support."
  return ""
}

const GiB = 2 ** 30
// Full offload, one active sequence. Dynamic engines grow their cache on demand.
// Reserve is an estimate. Only the weights and fixed cache are used for a hard stop.
export function footprint(plan, facts, available, cpu = false) {
  const fixed = ["llama.cpp", "ExLlamaV2", "ExLlamaV3", "vLLM"].includes(engine(plan.format))
  const bytes = plan.format ? facts.bytes : 0
  const params = facts.params || 0
  const weights = bytes || params * (plan.fourBit ? 0.65 : cpu ? 4 : 2) || facts.bytes || 0
  const window = Math.min(
    facts.contextMax || Infinity,
    plan.contextSize || (facts.contextMax ? 8192 : 4096),
  )
  const cache = (facts.cacheBytesPerToken || 0) * window * (cpu && !fixed ? 2 : 1)
  const reserve = (cpu ? 1 : 1.5) * GiB + weights * 0.1
  const required = weights + reserve + cache
  const ratio = weights && available ? required / available : 0
  // Packed tensor counts aren't original parameter counts. Don't hard-block on
  // inferred sizes. An explicit 4-bit conversion packs at most two weights per byte.
  const minimum =
    bytes || (plan.format || facts.approximate ? 0 : params * (plan.fourBit ? 0.5 : cpu ? 4 : 2))
  const minimumBytes = minimum + (fixed ? cache : 0)
  const tooLarge = !!available && minimumBytes > available
  return { available, required, weights, minimumBytes, ratio, tooLarge, cpu, cache, window, fixed }
}

export function fitOnColab(plan, facts, gpu) {
  const usage = footprint(plan, facts, gpu?.vramGiB ? gpu.vramGiB * GiB : undefined)
  const problem =
    colabProblem({ ...plan, fp8Activations: facts.fp8Activations }, gpu?.id) ||
    facts.problem ||
    facts.colabIssue ||
    (usage.tooLarge ? "Not enough GPU memory." : "")
  return { usage, problem }
}
