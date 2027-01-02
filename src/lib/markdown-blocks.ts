// Pure, deterministic, streaming-safe Markdown block splitter & inline math tokenizer.
// Enables per-block React memoization (never reparsing completed earlier blocks during streaming),
// preserves exact code block source bytes, and guards currency amounts from math parsing.

export type ParsedBlock =
  | { kind: "code"; language: string; code: string; closed: boolean }
  | { kind: "math"; latex: string; raw: string; closed: boolean }
  | { kind: "markdown"; text: string }

export type InlineMathToken =
  | { type: "text"; value: string }
  | { type: "math"; display: boolean; latex: string; raw: string }

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const m = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/)
  if (!m) return false
  return m[1][0] === char && m[1].length >= minLen
}

function isContinuationBlockStart(line: string): boolean {
  const trimmed = line.trimStart()
  if (!trimmed) return false
  // Keep lists, tables, blockquotes, and setext underlines attached cleanly when needed
  if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) return true
  if (trimmed.startsWith(">") || trimmed.startsWith("|")) return true
  if (/^ {4,}\S/.test(line)) return true
  return false
}

/**
 * Split Markdown into stable top-level blocks (code, display math, markdown prose chunks).
 * Completed earlier blocks keep identical content strings across streaming updates so
 * React.memo skips reparsing and re-rendering them completely.
 */
export function splitMarkdownBlocks(source: string): ParsedBlock[] {
  if (!source) return []
  const normalized = source.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  const blocks: ParsedBlock[] = []
  let mdLines: string[] = []

  const flushMarkdown = () => {
    if (!mdLines.length) return
    const text = mdLines.join("\n").trim()
    if (text) blocks.push({ kind: "markdown", text })
    mdLines = []
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // 1. Top-level fenced code block (``` or ~~~)
    const fence = line.match(FENCE_OPEN_RE)
    if (fence) {
      const marker = fence[1]
      const fenceChar = marker[0]
      const info = fence[2].trim()
      // CommonMark: backtick info strings cannot contain backticks
      if (!(fenceChar === "`" && info.includes("`"))) {
        flushMarkdown()
        const codeLines: string[] = []
        let closed = false
        i++
        while (i < lines.length) {
          if (isFenceClose(lines[i], fenceChar, marker.length)) {
            closed = true
            i++
            break
          }
          codeLines.push(lines[i])
          i++
        }
        blocks.push({
          kind: "code",
          language: info,
          code: codeLines.join("\n"),
          closed,
        })
        continue
      }
    }

    // 2. Top-level display math: single-line $$ ... $$ or multiline $$ ... $$
    if (/^[ ]{0,3}\$\$/.test(line)) {
      const afterOpen = trimmed.slice(2)
      // Single-line $$ expr $$
      if (afterOpen.endsWith("$$") && afterOpen.length >= 2) {
        const inner = afterOpen.slice(0, -2).trim()
        if (inner) {
          flushMarkdown()
          blocks.push({ kind: "math", latex: inner, raw: line, closed: true })
          i++
          continue
        }
      }
      // Opening $$ on its own line (or with start of expression on same line)
      if (!afterOpen.includes("$$")) {
        flushMarkdown()
        const startIdx = i
        const innerLines: string[] = []
        if (afterOpen.trim()) innerLines.push(afterOpen.trim())
        let closed = false
        i++
        while (i < lines.length) {
          const cur = lines[i]
          const curTrim = cur.trim()
          if (curTrim === "$$") {
            closed = true
            i++
            break
          }
          if (curTrim.endsWith("$$") && !curTrim.endsWith("\\$$")) {
            const beforeClose = curTrim.slice(0, -2).trim()
            if (beforeClose) innerLines.push(beforeClose)
            closed = true
            i++
            break
          }
          innerLines.push(cur)
          i++
        }
        const latex = innerLines.join("\n").trim()
        const raw = lines.slice(startIdx, i).join("\n")
        blocks.push({ kind: "math", latex, raw, closed })
        continue
      }
    }

    // 3. Top-level display math: \[ ... \]
    if (/^[ ]{0,3}\\\[(?!.*\\\].*\\\[)/.test(line)) {
      const afterOpen = trimmed.slice(2)
      if (afterOpen.endsWith("\\]")) {
        const inner = afterOpen.slice(0, -2).trim()
        if (inner) {
          flushMarkdown()
          blocks.push({ kind: "math", latex: inner, raw: line, closed: true })
          i++
          continue
        }
      }
      if (!afterOpen.includes("\\]")) {
        flushMarkdown()
        const startIdx = i
        const innerLines: string[] = []
        if (afterOpen.trim()) innerLines.push(afterOpen.trim())
        let closed = false
        i++
        while (i < lines.length) {
          const cur = lines[i]
          const curTrim = cur.trim()
          if (curTrim === "\\]") {
            closed = true
            i++
            break
          }
          if (curTrim.endsWith("\\]")) {
            const beforeClose = curTrim.slice(0, -2).trim()
            if (beforeClose) innerLines.push(beforeClose)
            closed = true
            i++
            break
          }
          innerLines.push(cur)
          i++
        }
        const latex = innerLines.join("\n").trim()
        const raw = lines.slice(startIdx, i).join("\n")
        blocks.push({ kind: "math", latex, raw, closed })
        continue
      }
    }

    // 4. Paragraph boundary flush for streaming memoization:
    // Flush completed prose chunks at blank lines when next line isn't a list/blockquote/indented continuation
    // and current chunk is not inside an open list/blockquote.
    if (trimmed === "" && mdLines.length > 0) {
      const nextLine = lines[i + 1] ?? ""
      const prevLine = mdLines[mdLines.length - 1] ?? ""
      const prevIsListOrQuote = isContinuationBlockStart(prevLine)
      const nextIsListOrQuote = isContinuationBlockStart(nextLine)
      if (!prevIsListOrQuote && !nextIsListOrQuote) {
        flushMarkdown()
        i++
        continue
      }
    }

    mdLines.push(line)
    i++
  }

  flushMarkdown()
  return blocks
}

const MATH_SIGNAL_RE = /[\\=^_{}<>+\-*/|!∑∫∏√±×÷≤≥≠≈∞α-ωΑ-Ω]|(?:\b(?:sin|cos|tan|log|ln|lim|det|max|min|mod)\b)/

/**
 * Guard against treating currency spans like "$12.50 vs $25.00" or "$5 million and $10 million"
 * as inline LaTeX math. Returns true when a single-dollar span looks like ordinary currency/prose.
 */
export function isLikelyCurrencySpan(inner: string): boolean {
  if (!inner || inner.includes("\n")) return true
  const trimmed = inner.trim()
  if (!trimmed) return true
  // Reject "12.50 vs " or "5 million and " or "100 USD to "
  if (/^\d[\d,.]*(?:\s+[a-zA-Z]{2,})/.test(trimmed) && !/[\\=^_{}]/.test(trimmed)) {
    return true
  }
  // Reject prose sentences between two $ signs (3+ alphabetic words with no math commands/operators)
  const words = trimmed.match(/\b[a-zA-Z]{2,}\b/g) || []
  if (words.length >= 3 && !MATH_SIGNAL_RE.test(trimmed)) {
    return true
  }
  // Reject standalone currency words like "USD" or "50k" when paired with another $ later
  if (/^\d[\d,.]*[kKmMbB]?\s*(?:USD|EUR|GBP|IDR|CAD|AUD)?$/.test(trimmed)) {
    return false
  }
  return false
}

function isWordOrDigit(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch))
}

function isDigit(ch: string | undefined): boolean {
  return Boolean(ch && /[0-9]/.test(ch))
}

function isWhitespace(ch: string | undefined): boolean {
  return Boolean(ch && /[ \t\r\n]/.test(ch))
}

/**
 * Tokenize inline and embedded display math inside a plain Markdown text node.
 * Preserves escaped \$ and guards currency amounts ($12.50 vs $25.00) while supporting
 * $...$, $$...$$, \(...\), and \[...\].
 */
export function tokenizeInlineMath(text: string): InlineMathToken[] {
  if (!text || (!text.includes("$") && !text.includes("\\(") && !text.includes("\\["))) {
    return [{ type: "text", value: text }]
  }

  const out: InlineMathToken[] = []
  let buf = ""
  const flushText = () => {
    if (buf) {
      out.push({ type: "text", value: buf })
      buf = ""
    }
  }

  const n = text.length
  let i = 0
  while (i < n) {
    const ch = text[i]

    // Escaped delimiters: \$, \(, \[ when preceded by backslash
    if (ch === "\\" && i + 1 < n) {
      const next = text[i + 1]
      if (next === "$") {
        buf += "$"
        i += 2
        continue
      }
      // Inline \( ... \)
      if (next === "(") {
        let close = -1
        for (let j = i + 2; j < n - 1; j++) {
          if (text[j] === "\\" && text[j + 1] === ")") {
            // Ensure backslash itself isn't escaped
            let slashes = 0
            for (let k = j - 1; k >= i + 2 && text[k] === "\\"; k--) slashes++
            if (slashes % 2 === 0) {
              close = j
              break
            }
          }
        }
        if (close > i + 2) {
          const inner = text.slice(i + 2, close).trim()
          if (inner) {
            flushText()
            out.push({ type: "math", display: false, latex: inner, raw: text.slice(i, close + 2) })
            i = close + 2
            continue
          }
        }
      }
      // Embedded display \[ ... \]
      if (next === "[") {
        let close = -1
        for (let j = i + 2; j < n - 1; j++) {
          if (text[j] === "\\" && text[j + 1] === "]") {
            let slashes = 0
            for (let k = j - 1; k >= i + 2 && text[k] === "\\"; k--) slashes++
            if (slashes % 2 === 0) {
              close = j
              break
            }
          }
        }
        if (close > i + 2) {
          const inner = text.slice(i + 2, close).trim()
          if (inner) {
            flushText()
            out.push({ type: "math", display: true, latex: inner, raw: text.slice(i, close + 2) })
            i = close + 2
            continue
          }
        }
      }
    }

    // Embedded display $$ ... $$
    if (ch === "$" && text[i + 1] === "$") {
      let close = -1
      for (let j = i + 2; j < n - 1; j++) {
        if (text[j] === "$" && text[j + 1] === "$" && text[j - 1] !== "\\") {
          close = j
          break
        }
      }
      if (close > i + 2) {
        const inner = text.slice(i + 2, close).trim()
        if (inner) {
          flushText()
          out.push({ type: "math", display: true, latex: inner, raw: text.slice(i, close + 2) })
          i = close + 2
          continue
        }
      }
    }

    // Inline $ ... $ with strict Pandoc/currency rules
    if (ch === "$" && text[i + 1] !== "$") {
      const prev = i > 0 ? text[i - 1] : undefined
      const afterOpen = text[i + 1]
      if (!isWordOrDigit(prev) && afterOpen && !isWhitespace(afterOpen)) {
        let close = -1
        for (let j = i + 1; j < n; j++) {
          if (text[j] === "\n") break
          if (text[j] === "\\" && j + 1 < n) {
            j++
            continue
          }
          if (text[j] === "$" && text[j + 1] !== "$") {
            const beforeClose = text[j - 1]
            const afterClose = text[j + 1]
            if (!isWhitespace(beforeClose) && !isDigit(afterClose)) {
              close = j
              break
            }
          }
        }
        if (close > i + 1) {
          const inner = text.slice(i + 1, close)
          if (!isLikelyCurrencySpan(inner)) {
            flushText()
            out.push({
              type: "math",
              display: false,
              latex: inner.trim(),
              raw: text.slice(i, close + 1),
            })
            i = close + 1
            continue
          }
        }
      }
    }

    buf += ch
    i++
  }

  flushText()
  return out
}

export type ProtectedMathSlot = {
  display: boolean
  latex: string
  raw: string
}

export const MATH_SENTINEL_RE = /\uE000M(\d+)\uE001/g

/**
 * Protect inline/nested math expressions ($...$, $$...$$, \(...\), \[...\]) from CommonMark
 * backslash-unescaping (\(, \), \[, \]) and emphasis splitting ($a_1 + b_2$, $a * b * c$)
 * BEFORE remark parses a markdown segment. Skips fenced code blocks, inline code spans,
 * escaped \$, and currency amounts.
 */
export function protectInlineMath(markdownText: string): {
  safeText: string
  slots: ProtectedMathSlot[]
} {
  if (
    !markdownText ||
    (!markdownText.includes("$") &&
      !markdownText.includes("\\(") &&
      !markdownText.includes("\\["))
  ) {
    return { safeText: markdownText, slots: [] }
  }

  const slots: ProtectedMathSlot[] = []
  const lines = markdownText.split("\n")
  const outLines: string[] = []
  let fence: { char: string; len: number } | null = null

  for (const line of lines) {
    // Strip leading blockquote markers & indentation to detect nested fenced code blocks
    const stripped = line.replace(/^[ \t]*(?:>[ \t]?)*[ \t]*/, "")
    if (fence) {
      outLines.push(line)
      const closeMatch = stripped.match(/^(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
        fence = null
      }
      continue
    }
    const openMatch = stripped.match(/^(`{3,}|~{3,})([^\r\n]*)$/)
    if (openMatch && !(openMatch[1][0] === "`" && openMatch[2].includes("`"))) {
      fence = { char: openMatch[1][0], len: openMatch[1].length }
      outLines.push(line)
      continue
    }

    // Protect math tokens on this line while preserving inline code spans (`...`) and escaped \$
    let res = ""
    let i = 0
    const n = line.length
    let proseStart = 0

    const flushProse = (end: number) => {
      if (end <= proseStart) return
      const slice = line.slice(proseStart, end)
      if (!slice.includes("$") && !slice.includes("\\(") && !slice.includes("\\[")) {
        res += slice
        return
      }
      // Run inline math tokenizer while keeping escaped \$ as \$ for CommonMark
      res += replaceMathInProseSlice(slice, slots)
    }

    while (i < n) {
      const ch = line[i]
      if (ch === "\\" && i + 1 < n && line[i + 1] === "`") {
        i += 2
        continue
      }
      if (ch === "`") {
        // Count opening backtick run
        let run = 1
        while (i + run < n && line[i + run] === "`") run++
        // Find matching exact-length closing backtick run on this line
        let j = i + run
        let matchEnd = -1
        while (j < n) {
          if (line[j] === "`") {
            let closeRun = 1
            while (j + closeRun < n && line[j + closeRun] === "`") closeRun++
            if (closeRun === run) {
              matchEnd = j + closeRun
              break
            }
            j += closeRun
          } else {
            j++
          }
        }
        if (matchEnd !== -1) {
          flushProse(i)
          res += line.slice(i, matchEnd)
          i = matchEnd
          proseStart = i
          continue
        }
        i += run
        continue
      }
      i++
    }
    flushProse(n)
    outLines.push(res)
  }

  return { safeText: outLines.join("\n"), slots }
}

function replaceMathInProseSlice(slice: string, slots: ProtectedMathSlot[]): string {
  // Temporarily shield escaped \$ so CommonMark still unescapes it as literal $
  const ESC_DOLLAR = "\uE002"
  const shielded = slice.replace(/\\\$/g, ESC_DOLLAR)
  const tokens = tokenizeInlineMath(shielded)
  let out = ""
  for (const tok of tokens) {
    if (tok.type === "text") {
      out += tok.value.replaceAll(ESC_DOLLAR, "\\$")
    } else {
      const idx = slots.length
      slots.push({
        display: tok.display,
        latex: tok.latex.replaceAll(ESC_DOLLAR, "\\$"),
        raw: tok.raw.replaceAll(ESC_DOLLAR, "\\$"),
      })
      out += `\uE000M${idx}\uE001`
    }
  }
  return out
}
