// Read only a bounded prefix. Large vocab arrays often extend beyond the range.
// Missing data is unknown, never proof that a chat template is absent.
export function readGguf(prefix, fileSize) {
  const data = Buffer.isBuffer(prefix) ? prefix : Buffer.from(prefix)
  if (data.length < 24 || data.toString("utf8", 0, 4) !== "GGUF")
    return { problem: "This file has no valid GGUF header." }
  const version = data.readUInt32LE(4)
  if (version !== 2 && version !== 3) return { problem: "Choose a GGUF v2 or v3 file." }
  const tensors = Number(data.readBigUInt64LE(8))
  if (!tensors) return { problem: "This file contains no model weights." }
  const entries = Number(data.readBigUInt64LE(16))
  const invalid = { problem: "This GGUF has invalid metadata." }
  if (!Number.isSafeInteger(tensors) || !Number.isSafeInteger(entries)) return invalid
  // Even an empty key needs its length, type and value. A tensor descriptor
  // needs a name length, dimension count, one extent, type and offset.
  if (fileSize && 24 + entries * 13 + tensors * 32 > fileSize)
    return { problem: "The GGUF file is incomplete." }
  let offset = 24
  const meta = Object.create(null)
  const u32 = () => {
    const v = data.readUInt32LE(offset)
    offset += 4
    return v
  }
  const u64 = () => {
    const v = Number(data.readBigUInt64LE(offset))
    if (!Number.isSafeInteger(v)) throw invalid
    offset += 8
    return v
  }
  const widths = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8]
  function string(limit) {
    const length = u64()
    const start = offset
    offset += length
    if (fileSize && offset > fileSize) throw invalid
    if (offset > data.length) throw new RangeError()
    return length > limit ? "" : data.toString("utf8", start, offset)
  }
  let complete = false
  let template = false
  const types = new Set()
  let directory = false
  // Large tokenizers can contain a 256K vocabulary and over 500K merge rules.
  // Reserve the extra parsing budget for these two tables only.
  let strings = 0
  let tokenizerStrings = 0
  let skipTo
  let minimumBytes = 0
  try {
    let i = 0
    for (; i < Math.min(entries, 4096); i++) {
      const name = string(256)
      const type = u32()
      if (type === 8) {
        if (name === "tokenizer.chat_template") {
          const length = data.readBigUInt64LE(offset)
          const content = string(65536)
          template = length > 65536n || !!content.trim()
        } else meta[name] = string(100)
      } else if (type === 9) {
        const element = u32(),
          count = u64()
        if (widths[element]) {
          // The parser uses the type and count only. The payload of a numeric
          // array has a known end, unlike strings, templates and tensor entries.
          offset += widths[element] * count
          if (offset > data.length) skipTo = offset
        } else if (element === 8) {
          strings += count
          if (name === "tokenizer.ggml.tokens" || name === "tokenizer.ggml.merges")
            tokenizerStrings += count
          if (strings > 1024 ** 2 || strings - tokenizerStrings > 600000) break
          // Skip values without decoding vocabulary text or allocating BigInts.
          for (let j = 0; j < count; j++) {
            if (offset + 8 > data.length) {
              minimumBytes = offset + 8 * (count - j)
              throw new RangeError()
            }
            if (data.readUInt32LE(offset + 4) !== 0) throw invalid
            offset += 8 + data.readUInt32LE(offset)
            if (fileSize && offset > fileSize) throw invalid
            if (offset > data.length) {
              minimumBytes = offset + 8 * (count - j - 1)
              throw new RangeError()
            }
          }
        } else return invalid
      } else if (widths[type]) {
        if ([0, 2, 4, 10].includes(type))
          meta[name] =
            type === 10
              ? Number(data.readBigUInt64LE(offset))
              : data.readUIntLE(offset, widths[type])
        offset += widths[type]
      } else return invalid
      if (fileSize && offset > fileSize) return invalid
      if (offset > data.length) break
    }
    complete = i === entries
    // Tensor descriptors come after the vocabulary. Never inspect tensor data.
    if (complete && tensors <= 65536) {
      let lastOffset = 0
      for (let j = 0; j < tensors; j++) {
        string(0)
        const dimensions = u32()
        if (!dimensions || dimensions > 4) return { problem: "Invalid GGUF tensor dimensions." }
        for (let d = 0; d < dimensions; d++) {
          if (!u64()) return { problem: "This GGUF contains an empty tensor." }
        }
        types.add(u32())
        lastOffset = Math.max(lastOffset, u64())
      }
      const alignment = meta["general.alignment"] ?? 32
      if (!Number.isInteger(alignment) || alignment <= 0 || alignment % 8)
        return { problem: "Invalid GGUF alignment." }
      if (fileSize && Math.ceil(offset / alignment) * alignment + lastOffset >= fileSize)
        return { problem: "The GGUF file is incomplete." }
      directory = true
    }
  } catch (error) {
    if (error === invalid) return invalid
    if (!(error instanceof RangeError)) throw error
    if (data.length >= fileSize) return { problem: "The GGUF file is incomplete." }
  }
  const arch = meta["general.architecture"]
  if (
    ["adapter", "imatrix"].includes(meta["general.type"]) ||
    ["clip", "dflash", "dstrix", "dspark", "mmproj", "eagle3", "gemma4-assistant"].includes(arch) ||
    meta["split.no"] > 0
  )
    return { problem: "Choose the first file of the main chat model." }
  if (
    typeof arch === "string" &&
    /(?:bert|embedding|tts$|^wavtokenizer|^llama-embed|^t5encoder)/.test(arch)
  )
    return { problem: "This GGUF isn’t a text chat model." }
  if (complete && !template) return { problem: "This GGUF has no chat template." }
  if (complete && (!arch || typeof arch !== "string"))
    return { problem: "The GGUF architecture is missing." }
  const get = (key) => meta[arch + "." + key]
  return {
    architecture: typeof arch === "string" ? arch : undefined,
    contextMax: get("context_length"),
    cacheBytesPerToken: denseCache(arch, {
      num_hidden_layers: get("block_count"),
      num_attention_heads: get("attention.head_count"),
      num_key_value_heads: get("attention.head_count_kv"),
      hidden_size: get("embedding_length"),
      head_dim: get("attention.key_length"),
      value_dim: get("attention.value_length"),
      sliding_window: get("attention.sliding_window"),
      layer_types: get("attention.sliding_window_pattern"),
    }),
    template,
    partial: !directory,
    minimumBytes,
    skipTo,
    largeTokenizer: tokenizerStrings > 600000,
    splitCount: meta["split.count"],
    tensorTypes: [...types],
  }
}

export function denseCache(arch, config) {
  if (
    !["llama", "qwen2", "qwen3", "mistral"].includes(arch) ||
    config.sliding_window ||
    config.layer_types
  )
    return
  const { num_hidden_layers: layers, num_attention_heads: heads, num_key_value_heads: kv } = config
  const key = config.head_dim ?? config.hidden_size / heads
  const value = config.value_dim ?? key
  if (
    ![layers, heads, kv, key, value].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 65536) ||
    kv > heads
  )
    return
  return layers * kv * (key + value) * 2
}
