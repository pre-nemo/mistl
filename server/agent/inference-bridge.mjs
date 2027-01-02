// Unified server-side inference bridge for autonomous agent turns.
// Reuses Mistl's existing Colab runner, local managed runner, and OpenAI-compatible
// server endpoints without duplicating inference backends.
// Separates model reasoning cleanly via createReplyParser so reasoning never leaks
// into tool parsing or future prompts. Tracks authoritative finish_reason & cached tokens.
import { createReplyParser } from "../../src/lib/reasoning.mjs"
import { endpoint } from "../model-api.mjs"

export function classifyError(err) {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error")
  if (err?.source) return { source: err.source, message: raw }
  const low = raw.toLowerCase()
  if (/colab|gpu|runtime ended|kernel|assignment/.test(low)) return { source: "colab", message: raw }
  if (/hugging face|hf_token|gated|401|403/.test(low)) return { source: "huggingface", message: raw }
  if (/out of memory|vram|context length|context window|llama\.cpp|cuda/.test(low))
    return { source: "engine", message: raw }
  if (/empty reply|thinking ended|no output/.test(low)) return { source: "model", message: raw }
  if (/fetch failed|econnrefused|timeout|aborted|network/.test(low))
    return { source: "network", message: raw }
  return { source: "mistl", message: raw }
}

async function readOpenAiStream(
  response,
  { onDelta, onToolCallDelta, onUsage, onFinishReason, signal },
) {
  const type = response.headers.get("content-type") || ""
  if (type.includes("application/json")) {
    const packet = await response.json()
    const choice = packet.choices?.[0]
    const msg = choice?.message
    if (msg) onDelta(msg)
    if (Array.isArray(msg?.tool_calls)) {
      msg.tool_calls.forEach((tc, i) =>
        onToolCallDelta(Number.isInteger(tc?.index) ? tc : { ...tc, index: i }),
      )
    }
    if (choice?.finish_reason) onFinishReason?.(choice.finish_reason)
    if (packet.usage) onUsage?.(packet.usage)
    return
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  let finished = false
  try {
    stream: while (true) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      buffer += done ? "\n" : value
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (!data) continue
        if (data === "[DONE]") {
          finished = true
          break stream
        }
        let packet
        try {
          packet = JSON.parse(data)
        } catch {
          continue
        }
        if (packet.error) {
          const msg = typeof packet.error === "string" ? packet.error : packet.error.message
          throw Object.assign(Error(msg || "Model server error."), { source: "engine" })
        }
        if (packet.usage) onUsage?.(packet.usage)
        const choice = packet.choices?.[0]
        const delta = choice?.delta ?? choice?.message
        if (delta) {
          onDelta(delta)
          if (Array.isArray(delta.tool_calls)) {
            delta.tool_calls.forEach((tc, i) =>
              onToolCallDelta(Number.isInteger(tc?.index) ? tc : { ...tc, index: i }),
            )
          }
        }
        if (choice?.finish_reason) {
          onFinishReason?.(choice.finish_reason)
          finished = true
        }
      }
      if (done) break
    }
    if (!finished) throw Object.assign(Error("Connection interrupted."), { source: "network" })
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function accumulateToolCalls(target, delta) {
  const idx = Number.isInteger(delta.index) ? delta.index : 0
  let entry = target[idx]
  if (!entry) {
    entry = { id: delta.id || "", type: "function", function: { name: "", arguments: "" } }
    target[idx] = entry
  }
  if (delta.id) entry.id = delta.id
  if (delta.function?.name) entry.function.name += delta.function.name
  if (typeof delta.function?.arguments === "string")
    entry.function.arguments += delta.function.arguments
}

function feedMessageToParser(delta, parser) {
  if (!delta) return
  const separate =
    delta.reasoning_content || delta.reasoning || delta.thinking || delta.analysis || delta.reasoning_details
  if (Array.isArray(separate)) {
    for (const part of separate)
      parser.reason(part?.text ?? part?.thinking ?? part?.summary ?? part)
  } else if (separate) {
    parser.reason(separate?.text ?? separate)
  }
  if (!Array.isArray(delta.content)) {
    if (typeof delta.content === "string") parser.push(delta.content)
    return
  }
  for (const part of delta.content) {
    if (typeof part === "string") parser.push(part)
    else if (["reasoning", "reasoning_text", "thinking", "analysis"].includes(part?.type))
      parser.reason(part.thinking ?? part.text ?? part.reasoning)
    else if (part?.type === "text" || part?.type === "output_text") parser.push(part.text)
  }
}

export function createInferenceBridge({ colabRunner = null, localRunner = null } = {}) {
  // Serialize concurrent agent/chat calls targeting the same single-slot local URL
  // cleanly in FIFO order so multiple background conversations never collide with HTTP 409.
  const endpointLocks = new Map()
  // Cache successful negotiation only for this endpoint/model and feature.
  const rejected = new Map()
  async function withEndpointSlot(key, signal, fn) {
    const prev = endpointLocks.get(key) || Promise.resolve()
    let release
    const next = new Promise((r) => {
      release = r
    })
    const chained = prev.then(() => next)
    endpointLocks.set(key, chained)
    try {
      await Promise.race([
        prev,
        ...(signal
          ? [
              new Promise((_, reject) => {
                if (signal.aborted) reject(signal.reason || new DOMException("Aborted", "AbortError"))
                else
                  signal.addEventListener(
                    "abort",
                    () => reject(signal.reason || new DOMException("Aborted", "AbortError")),
                    { once: true },
                  )
              }),
            ]
          : []),
      ])
      signal?.throwIfAborted()
      return await fn()
    } finally {
      release()
      if (endpointLocks.get(key) === chained) endpointLocks.delete(key)
    }
  }

  function getRuntimeCapabilities(target = {}) {
    if (target?.provider === "colab" && colabRunner) {
      const st = colabRunner.status?.()
      if (st?.capabilities) {
        return {
          ...st.capabilities,
          ...(st.capabilities.supportsTemplateTools ? { supportsNativeTools: true } : {}),
          engine: st.variant?.endsWith(".gguf") ? "llama.cpp" : undefined,
        }
      }
    }
    if (target?.provider === "local" && localRunner) {
      const st = localRunner.run?.({ action: "status" })
      if (st?.capabilities) {
        return {
          ...st.capabilities,
          ...(st.capabilities.supportsTemplateTools ? { supportsNativeTools: true } : {}),
          engine: st.variant?.endsWith(".gguf") ? "llama.cpp" : undefined,
        }
      }
    }
    return null
  }

  /**
   * Execute one model completion turn and return separated
   * { text, reasoning, toolCalls, usage, finishReason, cachedTokens, ttftMs, elapsedMs }.
   */
  async function completeTurn({
    target,
    messages,
    adapterPayload = {},
    sampling = null,
    onReasoning,
    onText,
    signal,
  }) {
    signal?.throwIfAborted()
    const startedAt = Date.now()
    let ttftMs = null
    let text = ""
    let reasoning = ""
    let usage = null
    let finishReason = null
    let protocolFallback = false
    const toolCalls = []

    const parser = createReplyParser(
      (part, replace) => {
        if (ttftMs === null && part) ttftMs = Date.now() - startedAt
        text = replace ? part : text + part
        onText?.(part, replace)
      },
      (part, label) => {
        if (ttftMs === null && part) ttftMs = Date.now() - startedAt
        if (part) reasoning += part
        onReasoning?.(part, label)
      },
    )

    const temperature =
      typeof sampling?.temperature === "number"
        ? sampling.temperature
        : typeof target.temperature === "number"
          ? target.temperature
          : 0.2

    const chat = {
      model: target.model,
      stream: true,
      temperature,
      max_tokens: Number.isSafeInteger(target.maxTokens)
        ? target.maxTokens
        : Number.isSafeInteger(target.replyLimit)
          ? target.replyLimit
          : 2048,
      messages,
      ...(target.provider === "server" ? { stream_options: { include_usage: true } } : {}),
      ...(typeof sampling?.topP === "number" ? { top_p: sampling.topP } : {}),
      ...(Number.isSafeInteger(sampling?.topK) && sampling.topK > 0 ? { top_k: sampling.topK } : {}),
      ...(Array.isArray(sampling?.stop) && sampling.stop.length ? { stop: sampling.stop } : {}),
      ...(Number.isSafeInteger(target.contextWindow) && target.contextWindow > 0
        ? { context_window: target.contextWindow }
        : {}),
      ...adapterPayload,
    }

    if (target.provider === "colab") {
      if (!colabRunner)
        throw Object.assign(Error("Colab runtime is unavailable."), { source: "colab" })
      const colabChat = {
        model: chat.model,
        stream: true,
        temperature: chat.temperature,
        max_tokens: chat.max_tokens,
        messages: chat.messages,
        ...(chat.context_window ? { context_window: chat.context_window } : {}),
        ...(typeof chat.top_p === "number" ? { top_p: chat.top_p } : {}),
        ...(Number.isSafeInteger(chat.top_k) ? { top_k: chat.top_k } : {}),
        ...(Array.isArray(chat.stop) ? { stop: chat.stop } : {}),
        ...(chat.response_format ? { response_format: chat.response_format } : {}),
        ...(Array.isArray(chat.tools) && chat.tools.length
          ? { tools: chat.tools, tool_choice: chat.tool_choice || "auto" }
          : {}),
        ...(Array.isArray(chat.protocol_tools) && chat.protocol_tools.length
          ? { protocol_tools: chat.protocol_tools }
          : {}),
      }
      const res = await colabRunner.runCompletion(colabChat, {
        job: target.job,
        signal,
        onChunk: (chunk) => parser.push(chunk),
        onToolCall: (tcs) => {
          for (const tc of tcs) accumulateToolCalls(toolCalls, tc)
        },
        onUsage: (u) => {
          usage = u
        },
      })
      if (res?.usage) usage = res.usage
      finishReason = res?.finishReason ?? usage?.finish_reason ?? null
      if (res?.ttftMs != null && ttftMs === null) ttftMs = res.ttftMs
    } else {
      let targetUrl = target.url
      if (target.provider === "local" && localRunner && !targetUrl) {
        const status = localRunner.run({ action: "status" })
        if (status.phase !== "ready" || !status.port)
          throw Object.assign(Error("Local model is not ready."), { source: "engine" })
        targetUrl = `http://127.0.0.1:${status.port}/v1`
      }
      if (!targetUrl)
        throw Object.assign(Error("No active model connection."), { source: "mistl" })
      const resolved = endpoint(targetUrl, "/chat")
      const doLocalFetch = async () => {
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(300_000)])
          : AbortSignal.timeout(300_000)
        const post = async (payload) => {
          // If a regular chat turn holds the local single-slot lock (HTTP 409), wait briefly and retry cleanly.
          for (let attempt = 0; attempt < 30; attempt++) {
            const response = await fetch(resolved, {
              method: "POST",
              redirect: "error",
              headers: {
                "Content-Type": "application/json",
                ...(target.key ? { Authorization: "Bearer " + target.key } : {}),
              },
              body: JSON.stringify(payload),
              signal: reqSignal,
            })
            if (response.status !== 409 || attempt === 29) return response
            await response.body?.cancel().catch(() => {})
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, 600)
              const onAbort = () => {
                clearTimeout(t)
                reject(reqSignal.reason || new DOMException("Aborted", "AbortError"))
              }
              reqSignal.addEventListener("abort", onAbort, { once: true })
            })
          }
        }
        const feature = chat.tools ? "tools" : chat.response_format?.type
        const key = JSON.stringify([resolved,target.model,feature])
        const fallback = () => {
          const payload = { ...chat }
          delete payload.top_k
          if (chat.tools) {
            delete payload.tools
            delete payload.tool_choice
            protocolFallback = true
            const schema = chat.tools.map((t) => t.function)
            const first = chat.messages[0]
            const protocolNotice =
              "\n\nTo invoke a tool in this session, output ONLY:\n" +
              '<mistl_tool>{"tool":"NAME","arguments":{...}}</mistl_tool>\n' +
              "Available tools: " +
              JSON.stringify(schema)
            const content =
              typeof first?.content === "string"
                ? first.content.includes("<mistl_tool>")
                  ? first.content
                  : first.content + protocolNotice
                : protocolNotice.trim()
            const convertedRest = chat.messages.slice(1).map((m) => {
              if (m?.role === "tool") {
                return {
                  role: "user",
                  content: `<tool_result name="${m.name || "tool"}">\n${m.content || ""}\n</tool_result>`,
                }
              }
              if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
                const calls = m.tool_calls.map((tc) => {
                  let parsedArgs = {}
                  try {
                    parsedArgs =
                      typeof tc.function?.arguments === "string"
                        ? JSON.parse(tc.function.arguments || "{}")
                        : tc.function?.arguments || {}
                  } catch {
                    parsedArgs = {}
                  }
                  return `<mistl_tool>${JSON.stringify({
                    tool: tc.function?.name || "",
                    arguments: parsedArgs,
                  })}</mistl_tool>`
                })
                return { role: "assistant", content: calls.join("\n") }
              }
              return m
            })
            payload.messages = [{ ...(first || { role: "system" }), content }, ...convertedRest]
          }
          // Structured mode still declares the JSON contract in its system prompt.
          delete payload.response_format
          delete payload.protocol_tools
          return payload
        }
        if (target.provider === "server") {
          delete chat.top_k
          delete chat.protocol_tools
        }
        const prior = feature && rejected.get(key) > Date.now()
        let res = await post(prior ? fallback() : chat)
        if (!prior && [400,422].includes(res.status) && (feature || chat.top_k)) {
          await res.body?.cancel().catch(() => {})
          res = await post(fallback())
          if (res.ok && feature) {
            if (rejected.size >= 32) rejected.delete(rejected.keys().next().value)
            rejected.set(key, Date.now() + 300_000)
          }
        }
        if (!res.ok) {
          let errDetail = ""
          try {
            const rawErr = (await res.text()).slice(0, 2048)
            try {
              const parsedErr = JSON.parse(rawErr)
              errDetail = parsedErr?.error?.message || parsedErr?.error || rawErr
            } catch {
              errDetail = rawErr
            }
          } catch {
            errDetail = ""
          }
          throw Object.assign(
            Error(errDetail ? `Model server (${res.status}): ${errDetail}` : `Model server returned status ${res.status}.`),
            { source: "engine" },
          )
        }
        await readOpenAiStream(res, {
          signal: reqSignal,
          onDelta: (delta) => feedMessageToParser(delta, parser),
          onToolCallDelta: (tc) => accumulateToolCalls(toolCalls, tc),
          onUsage: (u) => {
            usage = u
          },
          onFinishReason: (fr) => {
            finishReason = fr
          },
        })
      }
      await withEndpointSlot(resolved, signal, doLocalFetch)
    }

    const filteredToolCalls = toolCalls.filter(Boolean)
    if (filteredToolCalls.length === 0) {
      try {
        parser.finish()
      } catch (err) {
        // If generation hit max_tokens inside reasoning without answer, classify cleanly.
        const msg = err instanceof Error ? err.message : String(err)
        throw Object.assign(Error(msg), {
          source: "model",
          finishReason: finishReason || "length",
        })
      }
    }

    const cachedTokens =
      Number.isSafeInteger(usage?.cached_tokens)
        ? usage.cached_tokens
        : Number.isSafeInteger(usage?.prompt_tokens_details?.cached_tokens)
          ? usage.prompt_tokens_details.cached_tokens
          : 0

    return {
      text: text.trim(),
      reasoning: reasoning.trim(),
      toolCalls: filteredToolCalls,
      protocolFallback,
      usage,
      finishReason,
      cachedTokens,
      ttftMs,
      elapsedMs: Date.now() - startedAt,
    }
  }

  return { completeTurn, getRuntimeCapabilities }
}
