import { common, createLowlight } from "lowlight"
import dart from "highlight.js/lib/languages/dart"
import asciidoc from "highlight.js/lib/languages/asciidoc"
import dockerfile from "highlight.js/lib/languages/dockerfile"
import powershell from "highlight.js/lib/languages/powershell"
import scala from "highlight.js/lib/languages/scala"
import dos from "highlight.js/lib/languages/dos"
import protobuf from "highlight.js/lib/languages/protobuf"
import latex from "highlight.js/lib/languages/latex"

// Use deterministic grammars, including for data files. Never auto-detect by
// trying every grammar against a private document.
const syntax = createLowlight({
  ...common,
  asciidoc,
  dockerfile,
  dart,
  powershell,
  scala,
  dos,
  protobuf,
  latex,
  fish: (hljs) => ({
    name: "Fish",
    keywords: {
      keyword:
        "and begin break case continue else end for function if in not or return switch while",
      built_in:
        "set echo read string test source status eval contains printf cd count math command",
      literal: "true false",
    },
    contains: [
      hljs.HASH_COMMENT_MODE,
      hljs.APOS_STRING_MODE,
      hljs.QUOTE_STRING_MODE,
      { scope: "variable", match: /\$[a-zA-Z_]\w*/ },
    ],
  }),
  rst: () => ({
    name: "reStructuredText",
    contains: [
      { scope: "section", match: /^.+\n[=\-~^+#*]{3,}$/m },
      { scope: "meta", match: /^\.\. [\w-]+::/m },
      { scope: "comment", match: /^\.\. .+$/m },
      { scope: "string", match: /``[^`\n]+``|`[^`\n]+`_?/ },
      { scope: "strong", match: /\*\*[^*\n]+\*\*/ },
      { scope: "bullet", match: /^\s*[-*+](?= )/m },
    ],
  }),
  requirements: (hljs) => ({
    name: "Python dependencies",
    contains: [
      hljs.HASH_COMMENT_MODE,
      { scope: "title", match: /^[\w.-]+/m },
      { scope: "keyword", match: /[<>=~!]+/ },
      { scope: "number", match: /\b\d[\w.]*/ },
    ],
  }),
})

export type Tokens = { text: string; style: string }[][]
// Tokenize the whole document to keep multi-line strings and comments intact.
// Return text runs, never markup. React renders only the original source.
function tokenize(language: string, source: string): Tokens {
  const tree = syntax.highlight(language, source)
  const lines: Tokens = [[]]
  function visit(nodes: typeof tree.children, style = "") {
    for (const node of nodes) {
      if (node.type === "element") {
        const classes = node.properties.className
        visit(node.children, Array.isArray(classes) ? classes.join(" ") : style)
      } else if (node.type === "text") {
        node.value.split("\n").forEach((text, i) => {
          if (i) lines.push([])
          if (text) lines[lines.length - 1].push({ text, style })
        })
      }
    }
  }
  visit(tree.children)
  return lines
}

// Delimited text has no highlight.js grammar. Keep separators, escaped
// quotes and embedded newlines intact, even inside quoted fields.
function delimited(source: string, delimiter: string): Tokens {
  const lines: Tokens = [[]]
  let start = 0
  let quoted = false
  let header = true
  for (let i = 0; i <= source.length; i++) {
    const char = source[i]
    if (char === '"' && (quoted || start === i)) {
      if (quoted && source[i + 1] === '"') i++
      else quoted = !quoted
    }
    if (i < source.length && char !== "\n" && (char !== delimiter || quoted)) continue
    const row = lines[lines.length - 1]
    const text = source.slice(start, i)
    const style = header
      ? "hljs-title"
      : /^-?\d+(?:\.\d+)?$/.test(text.trim())
        ? "hljs-number"
        : "hljs-string"
    if (text) row.push({ text, style })
    if (char === delimiter) row.push({ text: char, style: "hljs-punctuation" })
    if (char === "\n") {
      if (!quoted) header = false
      lines.push([])
    }
    start = i + 1
  }
  return lines
}

export type HighlightRequest = {
  id?: number
  language: string
  original: string
  updated?: string
}

self.onmessage = ({ data }: MessageEvent<HighlightRequest>) => {
  const { id, language, original, updated } = data
  const sources = updated === undefined ? [original] : [original, updated]
  const table = language === "csv" || language === "tsv"
  if (!table && !syntax.registered(language)) {
    return self.postMessage(id !== undefined ? { id, tokens: null } : null)
  }
  const tokens = sources.map((source) =>
    table ? delimited(source, language === "csv" ? "," : "\t") : tokenize(language, source),
  )
  self.postMessage(id !== undefined ? { id, tokens } : tokens)
}
self.postMessage("ready")
