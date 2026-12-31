const blocks = [
  ["<think>", "</think>"],
  ["<thinking>", "</thinking>"],
  ["<reasoning>", "</reasoning>"],
  ["<analysis>", "</analysis>"],
  ["<thought>", "</thought>"],
  ["<|begin_of_thought|>", "<|end_of_thought|>"],
  ["<|channel>thought", "<channel|>"],
  ["<|channel|>analysis<|message|>", "<|end|>"],
  ["<|start|>assistant<|channel|>analysis<|message|>", "<|end|>"],
]
const prefixes = [
  ...blocks,
  ...blocks.filter(([, close]) => close !== "<|end|>").map(([, close]) => [close, ""]),
  ["<|begin_of_solution|>", "", "<|end_of_solution|>"],
  ["<|channel|>final<|message|>", "", "<|return|>"],
  ["<|start|>assistant<|channel|>final<|message|>", "", "<|return|>"],
]
// Cues are hints from the model's delimited output, never from the user prompt.
// Keep the UI vocabulary closed: no generated text enters a status label.
function phrase(sample) {
  if (
    /\b(debugging|function|compiler|javascript|python|typescript|pseudocode|algoritma|kode)\b/i.test(
      sample,
    )
  )
    return "Working through the logic…"
  if (
    /\b(equation|calculate|calculating|arithmetic|algebra|persamaan|menghitung)\b|\d\s*[+*/×÷=]\s*\d/i.test(
      sample,
    )
  )
    return "Working through the math…"
  if (/\b(rephrase|wording|rewrite|phrasing|translation|terjemahan|merangkai kata)\b/i.test(sample))
    return "Finding the right words…"
  if (/\b(comparing|trade-?offs|weighing|membandingkan)\b/i.test(sample))
    return "Weighing the options…"
  if (/\b(break it down|step by step|piece together|langkah demi langkah)\b/i.test(sample))
    return "Putting the pieces together…"
  return "Thinking this through…"
}

// A closing tag can be the first marker when a template supplied the opener.
// Until the first explicit channel boundary the streamed prefix is provisional.
// emit("", true) retracts it before the answer is saved, copied or sent again.
export function createReplyParser(emit, onReasoning) {
  let pending = ""
  let closing = ""
  let ending = ""
  let code = ""
  let ended = false
  let seenBoundary = false
  let prefix = ""
  let output = ""
  let hasAnswer = false
  let hasReasoning = false
  let separateBlock = false
  let sample = ""
  let label = ""
  let changedAt = 0

  function reason(text) {
    if (typeof text !== "string" || !text) return
    seenBoundary = true
    prefix = ""
    hasReasoning = true
    if (!onReasoning) return
    sample = (sample + text.slice(-192)).slice(-192)
    // Only a new cue from a live stream can change the label.
    const now = performance.now()
    if (!label || now - changedAt >= 1800) {
      const next = phrase(sample)
      if (next !== label) {
        changedAt = now
        label = next
      }
    }
    onReasoning((separateBlock ? "\n\n" : "") + text, label)
    separateBlock = false
  }

  function endReasoning() {
    if (label) {
      onReasoning("", "")
      separateBlock = true
      label = ""
      sample = ""
    }
  }

  function answer(text) {
    if (!text) return
    endReasoning()
    output += text
  }

  function flush() {
    // Suppress blank lines around channel boundaries without losing indentation.
    if (!hasAnswer) {
      if (!output.trim()) return
      if (seenBoundary) output = output.replace(/^(?:[ \t]*\r?\n)+/, "")
    }
    if (!output) return
    hasAnswer = true
    if (!seenBoundary) prefix += output
    emit(output)
    output = ""
  }

  function marker([, close, stop]) {
    if (!seenBoundary && !close && !stop) {
      const before = prefix + output
      if (prefix) emit("", true)
      output = ""
      hasAnswer = false
      if (before.trim()) reason(before)
    }
    seenBoundary = true
    prefix = ""
    closing = close
    if (stop) ending = stop
    if (!close) endReasoning()
  }

  function scan(final) {
    let i = 0
    let start = 0
    const write = (text) => (closing ? reason(text) : answer(text))
    while (i < pending.length) {
      const c = pending[i]
      // Literal Markdown examples can span many chunks. Don't parse their tags.
      if (c === "\x60" || c === "~") {
        let j = i + 1
        while (pending[j] === c) j++
        if (j === pending.length && !final) break
        const run = pending.slice(i, j)
        if (!code && (c === "\x60" || run.length >= 3)) code = run
        else if (code === run || (code.length >= 3 && run.startsWith(code))) code = ""
        i = j
        continue
      }
      if (c === "\\" && !code) {
        if (i + 1 === pending.length && !final) break
        i += 2
        continue
      }
      if (c !== "<" || code) {
        i++
        continue
      }
      const fragment = pending.slice(i, i + 64).toLowerCase()
      if (closing || ending) {
        const target = closing || ending
        if (!final && target.startsWith(fragment) && fragment !== target) break
        if (fragment.startsWith(target)) {
          write(pending.slice(start, i))
          i += target.length
          start = i
          if (!closing) {
            ended = true
            pending = ""
            return
          }
          closing = ""
          endReasoning()
          continue
        }
        if (closing) {
          i++
          continue
        }
      }
      const match = prefixes.find(([tag]) => fragment.startsWith(tag))
      if (!match) {
        if (!final && prefixes.some(([tag]) => tag.startsWith(fragment))) break
        i++
        continue
      }
      write(pending.slice(start, i))
      marker(match)
      i += match[0].length
      start = i
    }
    write(pending.slice(start, i))
    pending = pending.slice(i)
  }

  function push(text) {
    if (ended || typeof text !== "string" || !text) return
    pending += text
    scan(false)
    flush()
  }

  function finish() {
    scan(true)
    flush()
    if (closing && hasAnswer) throw Error("Thinking ended mid-reply.")
    if (closing || (hasReasoning && !hasAnswer)) throw Error("Thinking ended without an answer.")
    if (!hasAnswer) throw Error("Empty reply. Try increasing the reply length.")
  }

  return { push, reason, finish }
}

// Older chats can contain raw tags. Leave the stored transcript untouched on read.
export function restoreReply(message) {
  if (
    message.role !== "assistant" ||
    message.reasoning !== undefined ||
    !message.content.includes("<")
  )
    return message
  let content = ""
  let reasoning = ""
  const parser = createReplyParser(
    (part, reset) => {
      content = reset ? part : content + part
    },
    (part) => {
      reasoning += part
    },
  )
  parser.push(message.content)
  try {
    parser.finish()
  } catch (error) {
    return { ...message, content, reasoning, error: message.error || error.message }
  }
  return { ...message, content, reasoning }
}
