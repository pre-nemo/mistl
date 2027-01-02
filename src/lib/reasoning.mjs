const HARMONY = "__harmony__"
const blocks = [
  ["<think>", "</think>"],
  ["<thinking>", "</thinking>"],
  ["<reasoning>", "</reasoning>"],
  ["<analysis>", "</analysis>"],
  ["<thought>", "</thought>"],
  ["<|begin_of_thought|>", "<|end_of_thought|>"],
  ["<|channel>thought", "<channel|>"],
]
const prefixes = [
  ...blocks,
  ...blocks.map(([, close]) => [close, ""]),
  ["<|begin_of_solution|>", "", "<|end_of_solution|>"],
]
const harmonyChannels = ["analysis", "commentary", "thought", "thinking", "reasoning", "final"]
const harmonyRecipients = ["self", "user"]

// Match Harmony-style headers (e.g. to=self<|message|>, <|start|>assistant to=user<|message|>,
// <|start|>assistant<|channel|>analysis<|message|>, optional <|end|> / <|constrain|>).
// Linear scan with exact prefix detection for arbitrary streaming chunk splits.
function matchHarmonyHeader(lower, final) {
  let pos = 0
  const eat = (lit) => {
    if (lower.startsWith(lit, pos)) {
      pos += lit.length
      return "ok"
    }
    if (!final && lit.startsWith(lower.slice(pos))) return "partial"
    return "no"
  }
  const eatOneOf = (list) => {
    for (const item of list) {
      if (lower.startsWith(item, pos)) {
        pos += item.length
        return item
      }
    }
    if (!final) {
      const rem = lower.slice(pos)
      if (!rem || list.some((item) => item.startsWith(rem))) return "partial"
    }
    return null
  }
  const skipSpace = (allowNewline) => {
    let n = 0
    while (pos < lower.length && n < 2) {
      const ch = lower[pos]
      if (ch === " " || ch === "\t" || (allowNewline && (ch === "\n" || ch === "\r"))) {
        pos++
        n++
      } else break
    }
  }

  let hadEnd = false
  const endRes = eat("<|end|>")
  if (endRes === "partial") return "partial"
  if (endRes === "ok") {
    hadEnd = true
    skipSpace(true)
    if (!final && pos === lower.length) return "partial"
  }

  const startRes = eat("<|start|>assistant")
  if (startRes === "partial") return "partial"
  const hadStart = startRes === "ok"
  if (hadStart) {
    skipSpace(true)
    if (!final && pos === lower.length) return "partial"
  }

  let channel = null
  const chanRes = eat("<|channel|>")
  if (chanRes === "partial") return "partial"
  if (chanRes === "ok") {
    const matched = eatOneOf(harmonyChannels)
    if (matched === "partial") return "partial"
    if (!matched) return null
    channel = matched
    skipSpace(false)
    if (!final && pos === lower.length) return "partial"
  }

  let recipient = null
  let isToolRecipient = false
  const toRes = eat("to=")
  if (toRes === "partial") return "partial"
  if (toRes === "ok") {
    const matched = eatOneOf(harmonyRecipients)
    if (matched === "partial") return "partial"
    if (matched) {
      recipient = matched
    } else if (
      lower.startsWith("functions.", pos) ||
      lower.startsWith("tools.", pos) ||
      (!final &&
        ("functions.".startsWith(lower.slice(pos)) || "tools.".startsWith(lower.slice(pos))))
    ) {
      const rem = lower.slice(pos)
      if (!final && ("functions.".startsWith(rem) || "tools.".startsWith(rem))) return "partial"
      pos += rem.startsWith("functions.") ? 10 : 6
      let fnLen = 0
      while (pos < lower.length && fnLen < 64 && /[a-z0-9_.-]/.test(lower[pos])) {
        pos++
        fnLen++
      }
      if (!fnLen) {
        if (!final && pos === lower.length) return "partial"
        return null
      }
      if (!final && pos === lower.length) return "partial"
      isToolRecipient = true
    } else {
      return null
    }
    skipSpace(false)
    if (!final && pos === lower.length) return "partial"
  }

  if (!channel && !recipient && !isToolRecipient) return null
  if (hadEnd && !hadStart && !channel && !recipient && !isToolRecipient) return null

  const constrainRes = eat("<|constrain|>")
  if (constrainRes === "partial") return "partial"
  if (constrainRes === "ok") {
    let count = 0
    while (pos < lower.length && count < 32 && /[a-z0-9._-]/.test(lower[pos])) {
      pos++
      count++
    }
    if (!count && !final && pos === lower.length) return "partial"
    if (!count) return null
    if (!final && pos === lower.length) return "partial"
  }

  const msgRes = eat("<|message|>")
  if (msgRes === "partial") return "partial"
  if (msgRes !== "ok") return null

  const kind = isToolRecipient
    ? "tool"
    : recipient === "self"
      ? "reason"
      : recipient === "user"
        ? "answer"
        : channel === "final"
          ? "answer"
          : "reason"
  return { length: pos, kind }
}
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
  let seenHarmony = false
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

  function retractProvisional() {
    const before = prefix + output
    if (prefix) emit("", true)
    output = ""
    hasAnswer = false
    if (before.trim()) reason(before)
  }

  function marker([, close, stop]) {
    if (!seenBoundary && !close && !stop) retractProvisional()
    seenBoundary = true
    prefix = ""
    closing = close
    if (stop) ending = stop
    if (!close) endReasoning()
  }

  function harmonyMarker(kind) {
    if (kind === "answer" || kind === "tool") {
      if (!seenBoundary) retractProvisional()
      seenBoundary = true
      seenHarmony = true
      prefix = ""
      closing = ""
      ending = kind === "tool" ? "" : "<|return|>"
      endReasoning()
    } else {
      if (closing === HARMONY) endReasoning()
      seenBoundary = true
      seenHarmony = true
      prefix = ""
      closing = HARMONY
    }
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
      const harmonyLead = c === "<" || c === "t" || c === "T"
      if (code || (!harmonyLead && closing !== HARMONY)) {
        i++
        continue
      }
      if (!harmonyLead) {
        i++
        continue
      }
      const fragment = pending.slice(i, i + 112).toLowerCase()
      if (closing === HARMONY) {
        const hm = matchHarmonyHeader(fragment, final)
        if (hm === "partial") break
        if (hm) {
          write(pending.slice(start, i))
          harmonyMarker(hm.kind)
          if (hm.kind === "tool") {
            answer(pending.slice(i, i + hm.length))
          }
          i += hm.length
          start = i
          continue
        }
        if (c === "<") {
          if (!final && "<|end|>".startsWith(fragment) && fragment !== "<|end|>") break
          if (fragment.startsWith("<|end|>")) {
            write(pending.slice(start, i))
            i += 7
            start = i
            closing = ""
            endReasoning()
            continue
          }
          if (!final && "<|return|>".startsWith(fragment) && fragment !== "<|return|>") break
          if (fragment.startsWith("<|return|>")) {
            write(pending.slice(start, i))
            ended = true
            pending = ""
            return
          }
        }
        i++
        continue
      }
      if (closing || ending) {
        if (c === "<") {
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
        }
        if (closing) {
          i++
          continue
        }
      }
      const hm = matchHarmonyHeader(fragment, final)
      if (hm === "partial") break
      if (hm) {
        write(pending.slice(start, i))
        harmonyMarker(hm.kind)
        if (hm.kind === "tool") {
          answer(pending.slice(i, i + hm.length))
        }
        i += hm.length
        start = i
        continue
      }
      if (seenHarmony && c === "<") {
        if (!final && "<|end|>".startsWith(fragment) && fragment !== "<|end|>") break
        if (fragment.startsWith("<|end|>")) {
          write(pending.slice(start, i))
          i += 7
          start = i
          continue
        }
        if (!final && "<|return|>".startsWith(fragment) && fragment !== "<|return|>") break
        if (fragment.startsWith("<|return|>")) {
          write(pending.slice(start, i))
          ended = true
          pending = ""
          return
        }
      }
      if (c !== "<") {
        i++
        continue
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
