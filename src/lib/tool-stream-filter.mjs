// Stateful incremental streaming splitter separating normal assistant prose
// from model-emitted tool call blocks at ANY position in the response (including
// after preamble sentences), while passing Markdown fenced code blocks through
// untouched so quoted documentation examples never get swallowed.

const TOOL_MARKERS = Object.freeze([
  "<tool_call>",
  "<tool_call ",
  "<mistl_tool>",
  "<function=",
  "<start_function_call>",
  "<|tool_call|>",
  "〈tool_call〉",
  "<|tool_call_start|>",
  "<|tool_call>",
  "[TOOL_CALLS]",
  "<|python_tag|>",
  "<|start|>assistant",
  "<|channel|>commentary",
  "to=functions.",
  "to=tools.",
  "<｜tool▁call▁begin｜>",
  "<|tool_call_begin|>",
  "functools[",
  "<tool>",
  "<web_search>",
  "<fetch_page>",
  "<list_files>",
  "<search_files>",
  "<search_content>",
  "<read_file>",
  "<outline_file>",
  "<manage_plan>",
  "<edit_file>",
  "<replace_lines>",
  "<create_file>",
  "<create_directory>",
  "<run_command>",
])

const CLOSE_MARKERS = Object.freeze([
  "</tool_call>",
  "</mistl_tool>",
  "</function>",
  "<end_function_call>",
  "<|/tool_call|>",
  "〈/tool_call〉",
  "<|tool_call_end|>",
  "<tool_call|>",
  "<|call|>",
  "<|eom_id|>",
  "<｜tool▁call▁end｜>",
  "<|tool_call_end|>",
  "</tool>",
  "</web_search>",
  "</fetch_page>",
  "</list_files>",
  "</search_files>",
  "</search_content>",
  "</read_file>",
  "</outline_file>",
  "</manage_plan>",
  "</edit_file>",
  "</replace_lines>",
  "</create_file>",
  "</create_directory>",
  "</run_command>",
])

const TOOL_ACTIVITY_LABELS = Object.freeze({
  web_search: "Preparing web search…",
  fetch_page: "Preparing to read page…",
  list_files: "Exploring project…",
  search_files: "Searching files…",
  search_content: "Searching code…",
  read_file: "Preparing to read file…",
  outline_file: "Reading file outline…",
  manage_plan: "Updating plan…",
  edit_file: "Preparing file edit…",
  replace_lines: "Preparing file edit…",
  create_file: "Preparing new file…",
  create_directory: "Preparing folder…",
  run_command: "Preparing command…",
})

const MAX_MARKER_LEN = Math.max(...TOOL_MARKERS.map((m) => m.length))

function matchMarkerPrefix(str) {
  for (const m of TOOL_MARKERS) {
    if (str.startsWith(m)) return { kind: "full", marker: m }
  }
  for (const m of TOOL_MARKERS) {
    if (m.length > str.length && m.startsWith(str)) return { kind: "partial", marker: m }
  }
  return null
}

function detectToolLabel(buf) {
  const names = Object.keys(TOOL_ACTIVITY_LABELS)
  for (const name of names) {
    if (
      buf.includes(`<${name}>`) ||
      buf.includes(`<function=${name}`) ||
      buf.includes(`"${name}"`) ||
      buf.includes(`call:${name}`) ||
      buf.includes(`to=functions.${name}`) ||
      buf.includes(`to=tools.${name}`) ||
      buf.includes(`${name}(`) ||
      buf.includes(`[TOOL_CALLS]${name}`)
    ) {
      return TOOL_ACTIVITY_LABELS[name]
    }
  }
  return "Preparing action…"
}

function findCloseEnd(buf, openMarker) {
  if (openMarker === "```tool_code") {
    const afterOpener = buf.indexOf("\n")
    if (afterOpener < 0) return -1
    const rest = buf.slice(afterOpener + 1)
    const closeMatch = rest.match(/(?:^|\n)[ \t]*`{3,}[ \t]*(?=\r?\n|$)/)
    if (!closeMatch) return -1
    return afterOpener + 1 + closeMatch.index + closeMatch[0].length
  }
  if (openMarker === "<|start|>assistant" || openMarker === "<|channel|>commentary") {
    // Harmony commentary/tool block ends at <|call|>, <|end|>, or <|start|>
    const callIdx = buf.indexOf("<|call|>")
    if (callIdx >= 0) return callIdx + "<|call|>".length
    const endIdx = buf.indexOf("<|end|>")
    if (endIdx >= 0) return endIdx + "<|end|>".length
    return -1
  }
  if (openMarker === "<tool_call>") {
    const idx = buf.indexOf("</tool_call>")
    return idx >= 0 ? idx + "</tool_call>".length : -1
  }
  if (openMarker === "<mistl_tool>") {
    const idx = buf.indexOf("</mistl_tool>")
    return idx >= 0 ? idx + "</mistl_tool>".length : -1
  }
  if (openMarker === "<function=") {
    const idx = buf.indexOf("</function>")
    return idx >= 0 ? idx + "</function>".length : -1
  }
  if (openMarker === "<|tool_call>") {
    const idx = buf.indexOf("<tool_call|>")
    return idx >= 0 ? idx + "<tool_call|>".length : -1
  }
  if (openMarker === "<|tool_call|>" || openMarker === "〈tool_call〉") {
    const closeTok = openMarker === "〈tool_call〉" ? "〈/tool_call〉" : "<|/tool_call|>"
    const idx = buf.indexOf(closeTok)
    if (idx >= 0) return idx + closeTok.length
    // Granite emits <|tool_call|> / 〈tool_call〉 followed by JSON array/object until EOF
    return -1
  }
  if (openMarker === "<|tool_call_start|>") {
    const idx = buf.indexOf("<|tool_call_end|>")
    return idx >= 0 ? idx + "<|tool_call_end|>".length : -1
  }
  if (openMarker === "<start_function_call>") {
    const idx = buf.indexOf("<end_function_call>")
    return idx >= 0 ? idx + "<end_function_call>".length : -1
  }
  if (openMarker.startsWith("<") && openMarker.endsWith(">") && !openMarker.includes("|")) {
    const closer = `</${openMarker.slice(1)}`
    const idx = buf.indexOf(closer)
    return idx >= 0 ? idx + closer.length : -1
  }
  if (openMarker === "json_brace" || openMarker === "json_bracket") {
    const openCh = openMarker === "json_brace" ? "{" : "["
    const closeCh = openMarker === "json_brace" ? "}" : "]"
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === "\\") esc = true
        else if (ch === '"') inStr = false
      } else if (ch === '"') {
        inStr = true
      } else if (ch === openCh) {
        depth++
      } else if (ch === closeCh) {
        depth--
        if (depth === 0) {
          // Swallow an optional stray extra '}' right after ']' (Phi-4-mini artifact)
          if (openCh === "[" && buf[i + 1] === "}") return i + 2
          return i + 1
        }
      }
    }
    return -1
  }
  if (openMarker === "functools[") {
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = openMarker.length - 1; i < buf.length; i++) {
      const ch = buf[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === "\\") esc = true
        else if (ch === '"') inStr = false
      } else if (ch === '"') inStr = true
      else if (ch === "[") depth++
      else if (ch === "]") {
        depth--
        if (depth === 0) return i + 1
      }
    }
    return -1
  }
  for (const c of CLOSE_MARKERS) {
    const idx = buf.indexOf(c)
    if (idx >= 0) return idx + c.length
  }
  return -1
}

export function createToolStreamFilter({ onText, onToolActivity } = {}) {
  let mode = "text" // "text" | "tool"
  let holdback = ""
  let toolBuf = ""
  let openMarker = ""
  let lastActivity = ""
  let sawTool = false
  let visibleEmitted = ""
  let atLineStart = true
  let linePrefix = ""
  let activeFence = "" // "" | "```" | "~~~" (length >= 3)

  function emitVisible(chunk) {
    if (!chunk) return
    // Track markdown fenced code blocks across chunks (line-start only).
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]
      if (atLineStart) {
        if (ch === "\n") {
          linePrefix = ""
          continue
        }
        linePrefix += ch
        const trimmed = linePrefix.trimStart()
        if (trimmed.length >= 3 && (ch === "`" || ch === "~")) {
          const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
          if (fenceMatch) {
            if (!activeFence) activeFence = fenceMatch[1][0].repeat(fenceMatch[1].length)
            else if (
              fenceMatch[1][0] === activeFence[0] &&
              fenceMatch[1].length >= activeFence.length
            ) {
              activeFence = ""
            }
          }
        }
        if (linePrefix.length > 16 || !/^\s*[`~]*$/.test(linePrefix)) {
          atLineStart = false
          linePrefix = ""
        }
      } else if (ch === "\n") {
        atLineStart = true
        linePrefix = ""
      }
    }
    visibleEmitted += chunk
    onText?.(chunk)
  }

  function updateToolActivity() {
    const label = detectToolLabel(toolBuf)
    if (label && label !== lastActivity) {
      lastActivity = label
      onToolActivity?.(label)
    }
  }

  function processText() {
    while (holdback.length > 0) {
      if (mode === "tool") {
        const closeEnd = findCloseEnd(toolBuf + holdback, openMarker)
        if (closeEnd < 0) {
          toolBuf += holdback
          holdback = ""
          updateToolActivity()
          return
        }
        const combined = toolBuf + holdback
        toolBuf = ""
        openMarker = ""
        mode = "text"
        holdback = combined.slice(closeEnd)
        continue
      }

      // If currently inside a fenced Markdown code block, stream characters directly.
      if (activeFence) {
        const nl = holdback.indexOf("\n")
        if (nl >= 0) {
          const chunk = holdback.slice(0, nl + 1)
          holdback = holdback.slice(nl + 1)
          emitVisible(chunk)
          continue
        }
        emitVisible(holdback)
        holdback = ""
        return
      }

      // Check for a solo top-level OR line-start bare JSON tool call outside code fences.
      if (atLineStart) {
        const ts = holdback.trimStart()
        const isLeadingJson = ts.startsWith("{") || ts.startsWith("[")
        if (isLeadingJson) {
          const isToolJsonStart =
          /^\[\s*\{\s*"(?:name|tool)"\s*:|^\{\s*"(?:name|tool)"\s*:|^\{\s*"type"\s*:\s*"function"\s*,\s*"(?:name|tool)"\s*:/.test(
            ts,
          )
          if (isToolJsonStart) {
            const leadWsLen = holdback.length - ts.length
            const openMarkerKind = ts[0] === "[" ? "json_bracket" : "json_brace"
            sawTool = true
            mode = "tool"
            openMarker = openMarkerKind
            toolBuf = ts
            holdback = ""
            updateToolActivity()
            const closeEnd = findCloseEnd(toolBuf, openMarker)
            if (closeEnd >= 0) {
              const rest = toolBuf.slice(closeEnd)
              toolBuf = ""
              openMarker = ""
              mode = "text"
              holdback = rest
            }
            if (leadWsLen > 0) {
              // preserve leading newline separation silently
            }
            continue
          }
          // Hold ambiguous short line-start JSON prefix until we know whether it's a tool call
          if (
            /^\[(?:\s*\{(?:\s*"(?:n|na|nam|name|t|to|too|tool)"?\s*:?)?)?$/.test(ts) ||
            /^\{(?:\s*"(?:n|na|nam|name|t|to|too|tool|ty|typ|type)"?\s*:?\s*(?:"(?:f|fu|fun|func|funct|functi|functio|function)"?\s*,?\s*(?:"(?:n|na|nam|name|t|to|too|tool)"?\s*:?)?)?)?$/.test(
              ts,
            )
          ) {
            return
          }
        }
      }

      // Line-start fence opener: `tool_code` is a native executable tool block (hide cleanly),
      // while all other Markdown fences toggle activeFence so quoted code examples stream untouched.
      if (atLineStart) {
        const fenceLine = holdback.match(/^(\s*(?:`{3,}|~{3,})[^\n]*\n)/)
        if (fenceLine) {
          const info = fenceLine[1].trimStart().match(/^(`{3,}|~{3,})\s*(\S*)/)
          if (info && info[1][0] === "`" && info[2].toLowerCase() === "tool_code") {
            sawTool = true
            mode = "tool"
            openMarker = "```tool_code"
            toolBuf = fenceLine[1]
            holdback = holdback.slice(fenceLine[1].length)
            updateToolActivity()
            continue
          }
          holdback = holdback.slice(fenceLine[1].length)
          emitVisible(fenceLine[1])
          continue
        }
        // Hold partial line-start fence prefix until newline arrives
        if (/^\s*(?:`{1,}|~{1,})[^\n]*$/.test(holdback)) {
          return
        }
      }

      // Scan line-by-line (up to first '\n' if present) so an inline fence opener on a later line
      // is handled cleanly before scanning content inside that fence.
      const nlIdx = holdback.indexOf("\n")
      const scanEnd = nlIdx >= 0 ? nlIdx + 1 : holdback.length
      const segment = holdback.slice(0, scanEnd)

      // Scan for any possible start character of a known tool marker within the current line.
      let foundIdx = -1
      let matchInfo = null
      for (let i = 0; i < segment.length; i++) {
        const ch = segment[i]
        if (ch !== "<" && ch !== "[" && ch !== "t" && ch !== "f" && ch !== "〈") continue
        const slice = holdback.slice(i)
        const m = matchMarkerPrefix(slice)
        if (m) {
          // Avoid false holds on normal words starting with "t"/"f" unless prefix is meaningful.
          if ((ch === "t" || ch === "f") && slice.length < 3) {
            if (i > 0) {
              emitVisible(holdback.slice(0, i))
              holdback = holdback.slice(i)
            }
            return
          }
          // Skip `<|start|>assistant` if followed by normal prose (not `to=functions.` / `to=tools.` / `<|channel|>commentary`).
          if (m.marker === "<|start|>assistant" && m.kind === "full") {
            const afterStart = slice.slice(m.marker.length)
            if (afterStart.length < 20 && !afterStart.includes("<|message|>")) {
              if (i > 0) {
                emitVisible(holdback.slice(0, i))
                holdback = holdback.slice(i)
              }
              return
            }
            if (!/to=(?:functions|tools)\.|<\|channel\|>commentary/.test(afterStart.slice(0, 64))) {
              continue
            }
          }
          foundIdx = i
          matchInfo = m
          break
        }
      }

      if (foundIdx < 0) {
        emitVisible(segment)
        holdback = holdback.slice(scanEnd)
        continue
      }

      if (foundIdx > 0) {
        emitVisible(holdback.slice(0, foundIdx))
        holdback = holdback.slice(foundIdx)
      }

      if (matchInfo.kind === "partial") {
        // Wait for more characters to decide whether this is a real tool marker.
        if (holdback.length > MAX_MARKER_LEN) {
          emitVisible(holdback[0])
          holdback = holdback.slice(1)
          continue
        }
        return
      }

      // Full tool marker matched outside a code fence!
      sawTool = true
      mode = "tool"
      openMarker = matchInfo.marker
      toolBuf = ""
      updateToolActivity()
      // Move marker + remaining buffer into toolBuf processing
      const nextChunk = holdback
      holdback = ""
      toolBuf = nextChunk
      const closeEnd = findCloseEnd(toolBuf, openMarker)
      if (closeEnd >= 0) {
        const rest = toolBuf.slice(closeEnd)
        toolBuf = ""
        openMarker = ""
        mode = "text"
        holdback = rest
      } else {
        updateToolActivity()
        return
      }
    }
  }

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return
      holdback += chunk
      processText()
    },
    flush() {
      if (mode === "text" && holdback) {
        emitVisible(holdback)
      }
      holdback = ""
    },
    reset() {
      mode = "text"
      holdback = ""
      toolBuf = ""
      openMarker = ""
      lastActivity = ""
      sawTool = false
      visibleEmitted = ""
      atLineStart = true
      linePrefix = ""
      activeFence = ""
    },
    get sawTool() {
      return sawTool
    },
    get visibleText() {
      return visibleEmitted
    },
    get inTool() {
      return mode === "tool"
    },
  }
}
