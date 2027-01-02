import { createReplyParser } from "./reasoning.mjs"

function consume(message, parser) {
  if (!message) return
  const separate =
    message.reasoning_content ||
    message.reasoning ||
    message.thinking ||
    message.analysis ||
    message.reasoning_details
  if (Array.isArray(separate)) {
    for (const part of separate)
      parser.reason(part?.text ?? part?.thinking ?? part?.summary ?? part)
  } else parser.reason(separate?.text ?? separate)

  if (!Array.isArray(message.content)) return parser.push(message.content)
  for (const part of message.content) {
    if (typeof part === "string") parser.push(part)
    else if (["reasoning", "reasoning_text", "thinking", "analysis"].includes(part?.type))
      parser.reason(part.thinking ?? part.text ?? part.reasoning)
    else if (part?.type === "text" || part?.type === "output_text") parser.push(part.text)
  }
}

/** @param {((data: unknown) => void) | undefined} [onUsage]
 *  @param {((toolCalls: unknown[]) => void) | undefined} [onToolCall]
 *  @param {((reason: string) => void) | undefined} [onFinishReason] */
export async function readReply(
  response,
  emit,
  onReasoning,
  onUsage,
  onToolCall,
  onFinishReason,
) {
  const parser = createReplyParser(emit, onReasoning)
  let finishReason = ""
  // The parser may hold the last few characters of a possible tag until EOF.
  // An authoritative count covers those characters too, including on early stops.
  const finish = (usage) => {
    try {
      parser.finish()
    } finally {
      if (usage) onUsage?.(usage)
      if (finishReason) onFinishReason?.(finishReason)
    }
    return finishReason
  }
  if (response.headers.get("content-type")?.includes("application/json")) {
    const packet = await response.json()
    const choice = packet.choices?.[0]
    const msg = choice?.message
    if (choice?.finish_reason) finishReason = choice.finish_reason
    consume(msg, parser)
    if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) onToolCall?.(msg.tool_calls)
    return finish(packet.usage)
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = "",
    finished = false
  let trailerTimeout
  let lastUsage
  try {
    stream: while (true) {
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
          const message = typeof packet.error === "string" ? packet.error : packet.error.message
          // Pass through only known, non-sensitive reasons. Never persist raw server output in chat.
          if (/out of memory|not enough.*vram/i.test(message)) throw Error("Not enough memory.")
          if (/context length|context window/i.test(message))
            throw Error("Context length exceeded.")
          if (/no output received/i.test(message)) throw Error("Empty reply.")
          throw Error("The model stopped unexpectedly.")
        }
        const choice = packet.choices?.[0]
        const delta = choice?.delta ?? choice?.message
        if (!finished && delta) {
          consume(delta, parser)
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length)
            onToolCall?.(delta.tool_calls)
          if (Object.keys(delta).length) lastUsage = undefined
        }
        // Standard streams may send an empty choices array with final usage
        // after finish_reason. Read that trailer before closing the stream.
        if (packet.usage) {
          lastUsage = packet.usage
          onUsage?.(packet.usage)
        }
        if (choice?.finish_reason && !finished) {
          finishReason = choice.finish_reason
          finished = true
          // Some servers keep SSE open after the last choice without [DONE].
          trailerTimeout = setTimeout(() => void reader.cancel().catch(() => {}), 1000)
        }
      }
      if (done) break
    }
    if (!finished) throw Error("Connection interrupted. Try again.")
    return finish(lastUsage)
  } finally {
    clearTimeout(trailerTimeout)
    await reader.cancel().catch(() => {})
  }
}
