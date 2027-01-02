import { sensitive, topicWords } from "./route.mjs"

// Models may request another lookup, never a URL of their own choosing. Restrict
// automatic refinements to public search terms and retrieved public headlines.
const terms = text => String(text).normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
export function publicRefinement(query, original, sources) {
  if (!query || query.length > 300 || sensitive.test(query) || /[^\p{L}\p{N}\p{M} .,+?'"()-]/u.test(query)) return false
  const allowed = new Set(terms([original,...sources.map(s=>s.title)].join(" ")))
  const requested = terms(query)
  return requested.length > 0 && requested.every(word => allowed.has(word))
}

function relatedQuery(query, original) {
  if (!query || query.length > 300 || sensitive.test(query) || /[\x00-\x1f<>{}]/.test(query)) return null
  const originalTerms = terms(original)
  const subjects = topicWords(originalTerms)
  const words = new Set(subjects.length ? subjects : originalTerms)
  return terms(query).some(w=>words.has(w)) ? query : null
}

// A single complete value is required. Never execute a snippet inside prose.
export function modelSearchQuery(raw, original) {
  // This turn sees ONLY the already-public question, never the chat or attachments.
  const text = raw.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i,"$1")
  if (text.length > 400) return null
  let query
  try {
    if (/^\{\s*"(?:search|query|search_query)"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}$/.test(text)) query = Object.values(JSON.parse(text))[0].trim()
    else if (/^"(?:[^"\\]|\\.)*"$/.test(text)) query = JSON.parse(text).trim()
    else {
      const xml = text.match(/^<tool_call>\s*<function=web_search>\s*<parameter=query>([^<>]+)<\/parameter>\s*<\/function>\s*<\/tool_call>$/i)
      if (xml) query = xml[1].trim()
      else if (/^(?:<tool_call>|<mistl_tool>)/.test(text)) {
        const match = text.match(/^<(tool_call|mistl_tool)>\s*(\{[^\n]+\})\s*<\/\1>$/)
        if (!match) return null
        const call = JSON.parse(match[2])
        if ((call.tool || call.name) !== "web_search" || Object.keys(call.arguments).join() !== "query") return null
        query = call.arguments.query.trim()
      } else return null
    }
  } catch { return null }
  return relatedQuery(query,original)
}

// Some chat templates emit bare words instead of structured values. They can
// be reviewed by the person asking, never sent automatically.
export function reviewableQuery(raw,original) {
  const line = raw.trim()
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} +,#.-]{0,139}$/u.test(line) ||
      line.endsWith(".") || terms(line).length > 16) return null
  return relatedQuery(line,original)
}

export function readResearchAction(text, original, sources) {
  if (!text || text.length > 400) return null
  const field = text.trim().match(/^\{\s*"(search|open)"\s*:\s*("(?:[^"\\]|\\.)*"|\d+)\s*\}$/)
  if (!field) return null
  let value
  try { value = JSON.parse(field[2]) } catch { return null }
  if (field[1] === "search") {
    if (typeof value !== "string" || !publicRefinement(value,original,sources)) return null
    return {query:value.trim()}
  }
  const match = sources.find(s => s.id === value)
  return match ? {url: match.url} : null
}

// Validate references against this turn's evidence. This checks provenance,
// not semantic entailment. Code samples and inline literals are opaque.
function canonCiteUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    u.hash = ""
    return u.toString().replace(/\/$/, "")
  } catch {
    return String(rawUrl || "").replace(/\/$/, "")
  }
}

export function groundReferences(answer, sources) {
  const numbers = new Set(sources.map(s=>s.id))
  const byUrl = new Map()
  for (const s of sources) {
    byUrl.set(s.url, s.id)
    byUrl.set(canonCiteUrl(s.url), s.id)
  }
  const referenced = new Set()
  const pattern = /~~~[\s\S]*?(?:~~~|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|!?\[([^\]\n]{1,200})\](?:\((https?:\/\/[^\s)]*)\))?/gi
  const text = answer.replace(pattern, (raw, label, url, offset) => {
    if (!label) return raw
    const prevChar = offset > 0 ? answer[offset - 1] : ""
    // Preserve array subscripts like arr[0], items[1], fn()[0] verbatim outside backticks.
    if (!url && prevChar && /[A-Za-z0-9_$\])]/.test(prevChar)) return raw
    if (url) {
      const cleanLabel = label.replace(/^(?:citation(?:Id)?|sources?|refs?)\s*[:=#]?\s*/i, "")
      const numeric = /^\d+(?:\s*,\s*\d+)*$/.test(cleanLabel)
      const id = byUrl.get(url) ?? byUrl.get(canonCiteUrl(url))
      if (!id) return numeric ? "[unverified]" : label
      referenced.add(id)
      return (numeric ? "" : label+" ")+"["+id+"]"
    }
    const parts = label.split(/\s*[,;]\s*/).map((part) =>
      part.trim().replace(/^(?:citation(?:Id)?|sources?|refs?)\s*[:=#]?\s*/i, ""),
    )
    if (!parts.length || !parts.every((p) => /^\d+(?:\s*[-–]\s*\d+)?$/.test(p))) return raw
    const expanded = []
    for (const part of parts) {
      const range = part.match(/^(\d+)\s*[-–]\s*(\d+)$/)
      if (range) {
        const a = Number(range[1])
        const b = Number(range[2])
        if (a >= 1 && b >= a && b - a <= 20) {
          for (let n = a; n <= b; n++) expanded.push(n)
        } else {
          expanded.push(a, b)
        }
      } else {
        expanded.push(Number(part))
      }
    }
    return expanded.map(id => {
      if (!numbers.has(id)) return "[unverified]"
      referenced.add(id)
      return "["+id+"]"
    }).join("")
  })
  return {text, referenced}
}
