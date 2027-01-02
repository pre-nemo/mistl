// Pure, minimal local utilities.
// No regex intent guessing: the connected model always decides whether to answer
// directly or call authorized tools exposed by the user's permission settings.

export const sensitive =
  /(?:\b(?:password|secret|api[_ -]?key|authorization|bearer|token)\s*[:= ]|(?:sk-|hf_|ghp_)[\w-]{10,}|-----BEGIN|\S+@\S+\.\S+|[A-Z]:\\|\/(?:home|Users)\/)/i

const filler =
  /^(?:please|find|give|show|me|docs|documentation|from|what|whats|s|is|are|a|an|the|latest|newest|current|model|models|version|release|released|stable|tell|about|of|for|in|on|with|as|today|now|but|though|then|and|how|its|it|this|that|price|pricing|cost|much|does|how|cite|sources|briefly|answer|versi|terbaru|dari|apa|yang|ini|itu|berapa|harga|saat|sekarang|cari|di|internet|web|search|look|up|official|source|using|can|you|which|compared?|to|vs|with|using|their|his|her|when|did|come|out)$/iu

export function topicWords(words) {
  return words.filter((w) => !filler.test(w))
}

/**
 * Scope-only turn classifier. Never guesses user intent from prose keywords,
 * never disables tools, and never injects hidden text into user messages.
 * @param {string} text
 * @param {{workspace?:boolean,webMode?:string,attached?:boolean,force?:string,notebook?:boolean}} [options]
 */
export function classifyTurn(
  text,
  { workspace = false, webMode = "off", attached = false, force = "", notebook = false } = {},
) {
  const raw = String(text || "").trim()
  if (!raw) return { kind: "direct" }
  const value = !attached && !force ? calculate(raw.normalize("NFKC").toLowerCase()) : null
  if (value !== null) return { kind: "calculation", value }
  if (attached || notebook || force === "direct") return { kind: "direct" }
  if (workspace) {
    return {
      kind: "workspace",
      forceTool: force === "web" ? "web_search" : force === "workspace" ? "workspace" : "",
    }
  }
  if (webMode !== "off") {
    return {
      kind: "chat_tools",
      forceTool: force === "web" ? "web_search" : "",
    }
  }
  return { kind: "direct" }
}

// Bounded decimal and integer arithmetic using exact rational pairs. No JS evaluation.
export function calculate(input) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input) || input.length > 256) return null
  const expr = input
    .replace(
      /^(?:what(?:'s| is)|calculate|compute|evaluate|solve|berapa(?: hasil(?:nya)?)?|hitung(?:kan)?|calcula|calcule|计算)\s*:?\s*/i,
      "",
    )
    .replace(/[\s=?]+$/, "")
    .replace(/[×x]/gi, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
  if (!/^[\d()+*/.\s-]+$/.test(expr) || !/[+*/-]/.test(expr) || /\d\s+\d/.test(expr)) return null
  const tokens = expr.match(/\d+(?:\.\d+)?|[()+*/-]/g) || []
  if (tokens.join("") !== expr.replace(/\s/g, "")) return null
  let i = 0
  function parse(min = 0) {
    const t = tokens[i++]
    let a, b
    if (t === "(") {
      ;[a, b] = parse()
      if (tokens[i++] !== ")") throw Error()
    } else if (t === "-" || t === "+") {
      ;[a, b] = parse(3)
      if (t === "-") a = -a
    } else {
      if (!t || !/^\d/.test(t)) throw Error()
      a = BigInt(t.replace(".", ""))
      b = 10n ** BigInt(t.split(".")[1]?.length || 0)
    }
    while (i < tokens.length) {
      const op = tokens[i],
        precedence = op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0
      if (precedence <= min) break
      i++
      const [c, d] = parse(precedence)
      if (op === "+") a = a * d + c * b
      if (op === "-") a = a * d - c * b
      if (op === "*") a *= c
      if (op === "/") {
        a *= d
        b *= c
      } else b *= d
      if (!b) throw RangeError()
    }
    return [a, b]
  }
  try {
    let [n, d] = parse()
    if (i !== tokens.length) return null
    const sign = n * d < 0n ? "-" : ""
    if (n < 0n) n = -n
    if (d < 0n) d = -d
    let x = n,
      y = d
    while (y) [x, y] = [y, x % y]
    n /= x
    d /= x
    let out = sign + String(n / d),
      rem = n % d
    if (rem) out += "."
    for (let j = 0; rem && j < 24; j++) {
      rem *= 10n
      out += String(rem / d)
      rem %= d
    }
    return rem ? sign + n + " / " + d : out
  } catch (e) {
    return e instanceof RangeError ? "Division by zero is undefined." : null
  }
}
