import { auxiliary, engines, fileProblem } from "../src/lib/engines.mjs"
import { textConditional } from "./transformers-support.mjs"
export { textConditional }
const formats = new Set(Object.keys(engines))
const shard = /-(\d{5})-of-(\d{5})\.gguf$/i

function safeFile(file) {
  return (
    typeof file === "string" &&
    file.length <= 480 &&
    /\.gguf$/i.test(file) &&
    file
      .split("/")
      .every(
        (part) =>
          /^[\w()[\]+.-][\w .()[\]+-]*$/.test(part) && !part.startsWith(".") && !/[. ]$/.test(part),
      )
  )
}

export function validContext(value) {
  return Number.isSafeInteger(value) && (value === 0 || (value >= 128 && value <= 2 ** 24))
}

export function validPlan(plan) {
  if (!plan || !formats.has(plan.format)) return false
  if (plan.contextSize !== undefined && !validContext(plan.contextSize)) return false
  if (plan.gated !== undefined && typeof plan.gated !== "boolean") return false
  if (
    plan.revision !== undefined &&
    (typeof plan.revision !== "string" || !/^[a-f0-9]{40}$/.test(plan.revision))
  )
    return false
  if (plan.fourBit !== undefined && typeof plan.fourBit !== "boolean") return false
  if (plan.fourBit && plan.format) return false
  if (plan.format !== "gguf") return !plan.file
  const parts = typeof plan.file === "string" && plan.file.match(shard)
  return (
    safeFile(plan.file) &&
    !fileProblem(plan.file) &&
    (!parts || (Number(parts[2]) > 0 && Number(parts[2]) <= 1024))
  )
}

function detect(raw, tags) {
  const q = raw.config?.quantization_config
  const method = typeof q?.quant_method === "string" ? q.quant_method.toLowerCase() : ""
  if (
    raw.library_name === "mlx" ||
    tags.includes("mlx") ||
    (raw.config?.quantization?.group_size && /^mlx-community\//i.test(raw.id))
  )
    return "mlx"
  if (method === "gptqmodel") return "gptq"
  if (method === "autoawq") return "awq"
  if (
    method === "bitsandbytes" ||
    method === "bnb" ||
    (!method && (q?.load_in_4bit || q?.load_in_8bit || q?._load_in_4bit || q?._load_in_8bit))
  )
    return "bitsandbytes"
  if (["awq", "gptq", "fp8", "exl2", "exl3"].includes(method)) return method
  if (method === "compressed-tensors" || method === "compressed_tensors")
    return "compressed-tensors"
  if (method) return "quantized"
  for (const type of ["exl3", "exl2", "bitsandbytes", "gptq", "awq", "fp8"]) {
    if (tags.includes(type) || new RegExp("\\b" + type + "\\b", "i").test(raw.id)) return type
  }
  if (tags.includes("nf4") || /-nf4\b/i.test(raw.id)) return "bitsandbytes"
  return q ? "quantized" : ""
}

function ggufChoices(files) {
  const variants = []
  const byName = new Map(files.map((f) => [f.rfilename, f.size]))
  for (const { rfilename: file, size } of files) {
    if (!safeFile(file) || auxiliary(file) || size === 0) continue
    const match = file.match(shard)
    let bytes = size
    if (match) {
      const n = Number(match[2])
      if (match[1] !== "00001" || n < 1 || n > 1024 || n > files.length) continue
      const sizes = Array.from({ length: n }, (_, i) =>
        byName.get(
          file.replace(shard, "-" + String(i + 1).padStart(5, "0") + "-of-" + match[2] + ".gguf"),
        ),
      )
      if (sizes.some((s) => !Number.isSafeInteger(s) || s <= 0)) continue
      bytes = sizes.reduce((a, b) => a + b, 0)
    }
    const label =
      file
        .replace(shard, "")
        .replace(/\.gguf$/i, "")
        .match(/(?:^|[._/ -])((?:[IT]?Q\d|BF16|F16|F32)[\w.]*(?:-E\d+)?)$/i)?.[1]
        ?.toUpperCase() || "GGUF"
    variants.push({ format: "gguf", file, label, bytes: bytes || null })
  }
  return variants.sort(
    (a, b) =>
      Number(!!fileProblem(a.file)) - Number(!!fileProblem(b.file)) ||
      Number(b.label === "Q4_K_M") - Number(a.label === "Q4_K_M") ||
      a.bytes - b.bytes,
  )
}

export function tensorFiles(files) {
  return files.filter(
    (f) =>
      /^[^/]+\.safetensors$/i.test(f.rfilename) &&
      !/^(?:adapter|optimizer|training_args|mmproj|projector|draft[._-])/i.test(f.rfilename),
  )
}

function completeTensors(tensors) {
  const parts = new Map()
  for (const { rfilename, size } of tensors) {
    if (size === 0) return false
    const match = rfilename.match(/^(.*)-(\d{5})-of-(\d{5})\.safetensors$/i)
    if (!match) continue
    const [, name, i, total] = match
    if (+i < 1 || +i > +total || +total > tensors.length) return false
    const group = parts.get(name) || { total, seen: new Set() }
    if (group.total !== total || group.seen.has(i)) return false
    group.seen.add(i)
    parts.set(name, group)
  }
  return [...parts.values()].every((g) => g.seen.size === +g.total)
}

export function weights(raw, tags) {
  const files = raw.siblings
  const gguf =
    !!raw.gguf || tags.includes("gguf") || files?.some((f) => /\.gguf$/i.test(f.rfilename))
  const source = detect(raw, tags)
  const quant = raw.config?.quantization_config
  const bits =
    Number(quant?.bits) ||
    (quant?.load_in_8bit || quant?._load_in_8bit
      ? 8
      : quant?.load_in_4bit || quant?._load_in_4bit
        ? 4
        : undefined)
  const format = gguf ? "gguf" : source
  const arch = raw.config?.architectures?.[0]
  const tensors = files ? tensorFiles(files) : []
  const conditional = textConditional(arch)
  const hasTemplate =
    tags.includes("conversational") ||
    raw.config?.tokenizer_config?.chat_template ||
    files?.some((f) =>
      ["chat_template.jinja", "tokenizer_config.json", "chat_template.json"].includes(f.rfilename),
    )
  const original =
    (tags.includes("safetensors") || tensors.length > 0) &&
    !tags.includes("peft") &&
    (raw.library_name === "transformers" || source || arch) &&
    (!arch ||
      conditional ||
      (typeof arch === "string" && /(?:ForCausalLM|LMHeadModel)$/.test(arch)))
  const text =
    raw.pipeline_tag === "text-generation" ||
    !raw.pipeline_tag ||
    (conditional && raw.pipeline_tag === "image-text-to-text")
  let unsupported = ""
  if (
    gguf &&
    [
      "feature-extraction",
      "sentence-similarity",
      "text-classification",
      "token-classification",
      "text-to-speech",
      "automatic-speech-recognition",
      "text-to-image",
      "image-classification",
    ].includes(raw.pipeline_tag)
  )
    unsupported = "Choose a text chat model."
  else if (
    !gguf &&
    (tags.includes("peft") ||
      (files?.some((f) => f.rfilename === "adapter_config.json") && !tensors.length))
  )
    unsupported = "This adapter needs a base model. Choose a full chat checkpoint."
  else if (!gguf && !text) unsupported = "Choose a text chat model."
  else if (!gguf && !formats.has(source))
    unsupported = "This compression format needs another runtime. Try a GGUF version."
  else if (!gguf && (!original || (!source && !hasTemplate)))
    unsupported = "Choose a full text chat model with a chat template, or a GGUF file."
  const details = { format, unsupported, bits, gated: !!raw.gated }
  if (unsupported || !files) return details
  const variants = gguf ? ggufChoices(files) : []
  if (
    original &&
    text &&
    formats.has(source) &&
    tensors.length &&
    completeTensors(tensors) &&
    files.some((f) => f.rfilename === "config.json")
  ) {
    variants.push({
      format: source,
      bits,
      bytes: tensors.reduce((sum, f) => sum + f.size, 0) || null,
    })
  }
  if (!variants.length)
    details.unsupported = "No complete chat weights found. Choose another repository."
  else {
    const preferred = variants.findIndex((v) => !fileProblem(v.file))
    if (preferred > 0) variants.unshift(...variants.splice(preferred, 1))
    details.format = variants[0].format
  }
  return { ...details, variants, revision: raw.sha }
}
