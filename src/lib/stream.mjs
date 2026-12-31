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

export async function readReply(response, emit, onReasoning) {
  const parser = createReplyParser(emit, onReasoning)
  if (response.headers.get("content-type")?.includes("application/json")) {
    const message = (await response.json()).choices?.[0]?.message
    consume(message, parser)
    return parser.finish()
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = "",
    finished = false
  try {
    while (true) {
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
          break
        }
        const packet = JSON.parse(data)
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
        consume(choice?.delta ?? choice?.message, parser)
        if (choice?.finish_reason) finished = true
      }
      if (done || finished) break
    }
    if (!finished) throw Error("Connection interrupted. Try again.")
    parser.finish()
  } finally {
    await reader.cancel().catch(() => {})
  }
}
