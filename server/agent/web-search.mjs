// Genuine web search & public webpage extraction with strict SSRF protection,
// manual redirect validation, zero bundled API keys, source deduplication/ranking,
// and verifiable citation metadata. Treats all retrieved web content as untrusted data.
import { lookup } from "node:dns/promises"
import { readFileSync } from "node:fs"
import { chmod, mkdir, rename, writeFile } from "node:fs/promises"
import { isIP } from "node:net"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { get as getHttp } from "node:http"
import { get as getHttps } from "node:https"
import { Readable, pipeline } from "node:stream"
import { createGunzip, createBrotliDecompress, createInflate } from "node:zlib"
import { sensitive } from "../../src/lib/route.mjs"

const SEARCH_CONFIG_FILE = join(homedir(), ".mistl", "search-config.json")
const VALID_SEARCH_PROVIDERS = new Set(["builtin", "searxng", "brave", "tavily"])
const SEARCH_CACHE_TTL_MS = 5 * 60_000
const SEARCH_CACHE_MAX = 64

export function validateSearxngUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return ""
  let url
  try {
    url = new URL(rawUrl.trim())
  } catch {
    throw Object.assign(new Error("Enter a valid http(s) SearXNG URL."), { code: "INVALID_SEARXNG_URL" })
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw Object.assign(new Error("SearXNG URL must use http or https."), { code: "INVALID_SEARXNG_URL" })
  }
  if (url.username || url.password) {
    throw Object.assign(new Error("SearXNG URL cannot contain embedded credentials."), {
      code: "INVALID_SEARXNG_URL",
    })
  }
  return url.toString().replace(/\/+$/, "")
}

export function loadSearchConfig(configPath = SEARCH_CONFIG_FILE) {
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"))
    const provider = VALID_SEARCH_PROVIDERS.has(raw?.provider) ? raw.provider : "builtin"
    let searxngUrl = ""
    if (typeof raw?.searxngUrl === "string" && raw.searxngUrl.trim()) {
      try {
        searxngUrl = validateSearxngUrl(raw.searxngUrl)
      } catch {
        searxngUrl = ""
      }
    }
    return {
      provider,
      searxngUrl,
      braveApiKey: typeof raw?.braveApiKey === "string" ? raw.braveApiKey.trim() : "",
      tavilyApiKey: typeof raw?.tavilyApiKey === "string" ? raw.tavilyApiKey.trim() : "",
    }
  } catch {
    return { provider: "builtin", searxngUrl: "", braveApiKey: "", tavilyApiKey: "" }
  }
}

export async function saveSearchConfig(patch = {}, configPath = SEARCH_CONFIG_FILE) {
  const prev = loadSearchConfig(configPath)
  const provider = VALID_SEARCH_PROVIDERS.has(patch.provider) ? patch.provider : prev.provider
  const searxngUrl =
    patch.searxngUrl !== undefined
      ? patch.searxngUrl
        ? validateSearxngUrl(patch.searxngUrl)
        : ""
      : prev.searxngUrl
  const braveApiKey =
    typeof patch.braveApiKey === "string"
      ? patch.braveApiKey.trim()
      : patch.clearBraveKey
        ? ""
        : prev.braveApiKey
  const tavilyApiKey =
    typeof patch.tavilyApiKey === "string"
      ? patch.tavilyApiKey.trim()
      : patch.clearTavilyKey
        ? ""
        : prev.tavilyApiKey
  const next = { provider, searxngUrl, braveApiKey, tavilyApiKey }
  await mkdir(dirname(configPath), { recursive: true })
  const tmp = `${configPath}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => {})
  await rename(tmp, configPath)
  return publicSearchConfig(next)
}

export function publicSearchConfig(cfg = loadSearchConfig()) {
  return {
    provider: VALID_SEARCH_PROVIDERS.has(cfg.provider) ? cfg.provider : "builtin",
    searxngUrl: cfg.searxngUrl || "",
    hasBraveKey: Boolean(cfg.braveApiKey || process.env.BRAVE_SEARCH_API_KEY),
    hasTavilyKey: Boolean(cfg.tavilyApiKey || process.env.TAVILY_API_KEY),
  }
}

async function fetchSearxngJson(baseUrl, query, { fetchImpl = globalThis.fetch, resolveDns = lookup, signal, timeoutMs = 8000 } = {}) {
  const validatedBase = validateSearxngUrl(baseUrl)
  const target = new URL(`${validatedBase}/search?q=${encodeURIComponent(query)}&format=json`)
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1"
  if (!isLoopback) {
    return safeFetch(target.toString(), {
      fetchImpl,
      resolveDns,
      signal,
      timeoutMs,
      headers: { Accept: "application/json" },
    })
  }
  // Explicitly user-configured self-hosted SearXNG on loopback (never used for returned result URLs or fetchPage).
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
  const res = await fetchImpl(target.toString(), {
    method: "GET",
    redirect: "manual",
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: reqSignal,
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw Object.assign(new Error(`SearXNG returned HTTP ${res.status}.`), { code: "HTTP_ERROR", status: res.status })
  }
  const body = (await res.text()).slice(0, MAX_RESPONSE_BYTES)
  return { finalUrl: target.toString(), domain: target.hostname, contentType: res.headers.get("content-type") || "", body }
}

const MAX_REDIRECTS = 3
const MAX_RESPONSE_BYTES = 512 * 1024
const MAX_PAGE_TEXT_CHARS = 12_000
const FETCH_TIMEOUT_MS = 15_000
const USER_AGENT = "Mistl/0.7 (+https://github.com/mistl)"

const QUERY_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "condition", "conditions", "current", "currently",
  "do", "does", "docs", "documentation", "find", "for", "from", "going", "guide", "happening", "how", "in",
  "info", "information", "internet", "into", "is", "it", "latest", "like", "look", "me", "news", "now",
  "of", "on", "online", "or", "overview", "please", "recent", "right", "search", "show", "situation", "state",
  "status", "summary", "tell", "that", "the", "this", "to", "today", "up", "update", "updates", "was", "web",
  "were", "what", "when", "where", "which", "who", "why", "with", "about", "cite", "sources", "answer",
  "briefly", "include", "though", "but", "its", "their", "these", "those", "newest", "using",
  "apa", "terbaru", "terkini", "versi", "sumber", "dengan", "yang", "dan", "saat", "ini", "kondisi", "keadaan",
  "situasi", "kabar", "di", "cari", "carikan", "tolong", "berapa", "sekarang", "adalah", "dari", "untuk", "stable",
])

function extractQueryTerms(query) {
  const raw = String(query || "")
    .toLowerCase()
    .replace(/\.(?=\s|$)/g, " ")
    .replace(/[^\p{L}\p{N}._-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2)
  const filtered = raw.filter((w) => !QUERY_STOPWORDS.has(w))
  return [...new Set(filtered.length ? filtered : raw)]
}

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "ref",
])

export function isPrivateIp(ip) {
  const version = isIP(ip)
  if (version === 4) {
    const parts = ip.split(".").map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a === 169 && b === 254) return true // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true // Multicast / reserved
    return false
  }
  if (version === 6) {
    const lower = ip.toLowerCase()
    if (lower === "::1" || lower === "::") return true
    if (lower.startsWith("::ffff:")) return isPrivateIp(lower.slice(7))
    if (!/^[23][a-f0-9]{3}:/.test(lower) || /^(?:2002:|2001:(?:0?:|db8:))/.test(lower)) return true
    return false
  }
  return true
}

export async function validatePublicUrl(rawUrl, { resolveDns = lookup, pinned } = {}) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw Object.assign(new Error("Invalid URL."), { code: "URL_INVALID" })
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw Object.assign(new Error("Only http and https URLs are allowed."), { code: "URL_BLOCKED" })
  }
  if (url.username || url.password) {
    throw Object.assign(new Error("URLs with embedded credentials are blocked."), { code: "URL_BLOCKED" })
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw Object.assign(new Error("Non-standard ports are blocked."), { code: "URL_BLOCKED" })
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home")
  ) {
    throw Object.assign(new Error("Access to local or private network hosts is blocked."), {
      code: "SSRF_BLOCKED",
    })
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error("Access to private or loopback IP addresses is blocked."), {
        code: "SSRF_BLOCKED",
      })
    }
    return url
  }
  let addresses
  try {
    addresses = await resolveDns(host, { all: true })
  } catch {
    throw Object.assign(new Error(`Could not resolve host "${host}".`), { code: "DNS_FAILED" })
  }
  if (!Array.isArray(addresses) || !addresses.length) {
    throw Object.assign(new Error(`Host "${host}" resolved to no addresses.`), { code: "DNS_FAILED" })
  }
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      throw Object.assign(new Error("Resolved address is in a private or restricted network."), {
        code: "SSRF_BLOCKED",
      })
    }
  }
  pinned?.push(...addresses)
  return url
}

// Connect to the vetted addresses while keeping the original hostname for TLS.
function publicGet(url, options, addresses) {
  const get = url.protocol === "https:" ? getHttps : getHttp
  return new Promise((resolve, reject) => {
    const request = get(url, {
      signal: options.signal,
      agent: false,
      headers: { ...options.headers, "Accept-Encoding": "gzip, br, deflate" },
      lookup(host, opts, done) {
        if (!addresses.length) return done(Error("No approved address"))
        if (opts.all) done(null, addresses)
        else done(null, addresses[0].address, addresses[0].family)
      },
    }, response => {
      const status = response.statusCode
      const empty = [204,205,304].includes(status)
      if (empty) response.resume()
      // The response byte limit is applied to this decoded stream.
      const encoding = String(response.headers["content-encoding"] || "").toLowerCase()
      const decoder = encoding === "gzip" ? createGunzip : encoding === "br" ? createBrotliDecompress :
        encoding === "deflate" ? createInflate : null
      const stream = !empty && decoder ? pipeline(response, decoder(), () => {}) : response
      resolve({
        status, ok: status >= 200 && status < 300, headers: new Headers(response.headers),
        body: empty ? null : Readable.toWeb(stream),
      })
    })
    request.once("error", reject)
  })
}

export function publicRequest(value) {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f]/.test(value)) return false
  let decoded = value
  try { decoded = decodeURIComponent(value.replace(/\+/g, " ")) }
  catch { if (/^https?:/i.test(value)) return false }
  if (sensitive.test(decoded)) return false
  if (/[?&](?:sig|auth|access_token|key|signature|x-amz-signature)=|-----BEGIN/i.test(decoded)) return false
  // Allow Google News RSS article redirect tokens (opaque base64 protobuf slugs, not user secrets).
  let urlWithoutOpaqueSlug = decoded
  try {
    const parsed = new URL(decoded)
    if (
      parsed.hostname.toLowerCase() === "news.google.com" &&
      /^\/(?:rss\/)?articles\/[A-Za-z0-9_-]{20,}$/.test(parsed.pathname)
    ) {
      urlWithoutOpaqueSlug = parsed.origin + parsed.search
    }
  } catch {
    // Non-URL query strings inspect full decoded string
  }
  return !/\b(?=[\w-]*\d)(?=[\w-]*[A-Z])(?=[\w-]*[a-z])[A-Za-z0-9_]{40,}\b/.test(urlWithoutOpaqueSlug)
}

export function canonicalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    u.hash = ""
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key)
    }
    return u.toString().replace(/\/$/, "")
  } catch {
    return rawUrl
  }
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n)
      return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    })
}

function isHiddenHtmlElementTag(attrText) {
  if (!attrText) return false
  if (/\baria-hidden\s*=\s*["']true["']/i.test(attrText)) return true
  if (/\bstyle\s*=\s*(["'])[^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrText)) return true
  // Strip quoted attribute values (e.g. class="overflow-hidden") before checking boolean hidden attribute.
  const unquoted = attrText.replace(/"[^"]*"|'[^']*'/g, " ")
  return /(?:^|\s)hidden(?:\s*=\s*(?:true|hidden))?(?=\s|$)/i.test(unquoted)
}

function stripHiddenHtmlElements(html) {
  const tagRe = /<\/?([a-z0-9-]+)([^>]*)>/gi
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"])
  let out = ""
  let cursor = 0
  let match
  while ((match = tagRe.exec(html)) !== null) {
    const full = match[0]
    const tagName = match[1].toLowerCase()
    const attrs = match[2] || ""
    if (full.startsWith("</") || full.endsWith("/>") || voidTags.has(tagName)) continue
    if (!isHiddenHtmlElementTag(attrs)) continue
    out += html.slice(cursor, match.index) + " "
    let depth = 1
    let endIndex = tagRe.lastIndex
    let inner
    while ((inner = tagRe.exec(html)) !== null) {
      if (inner[1].toLowerCase() === tagName) {
        if (inner[0].startsWith("</")) {
          depth--
          if (depth === 0) {
            endIndex = tagRe.lastIndex
            break
          }
        } else if (!inner[0].endsWith("/>")) {
          depth++
        }
      }
    }
    if (depth > 0) endIndex = html.length
    cursor = endIndex
    tagRe.lastIndex = cursor
  }
  return out + html.slice(cursor)
}

export function extractReadableHtml(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()).slice(0, 180) : ""

  let cleaned = stripHiddenHtmlElements(
    html
      // Remove non-visible & script/style blocks (also mitigates hidden prompt-injection elements)
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|iframe|object|embed|form|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " "),
  ).replace(/<(nav|aside|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")

  // Prefer primary content container (<article> or <main>) when substantial,
  // avoiding wasted context tokens on site chrome and menus.
  const primaryMatch =
    cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]
  if (primaryMatch) {
    const candidate = decodeHtmlEntities(
      primaryMatch
        .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
        .replace(/<\/?(?:p|div|section|article|main|h[1-6]|li|tr|br|hr|pre|blockquote)\b[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " "),
    )
      .replace(/[ \t]+/g, " ")
      .trim()
    if (candidate.length >= 400) {
      cleaned = primaryMatch.replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
    }
  }

  cleaned = cleaned
    .replace(/<\/?(?:p|div|section|article|main|h[1-6]|li|tr|br|hr|pre|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")

  cleaned = decodeHtmlEntities(cleaned)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  const truncated = cleaned.length > MAX_PAGE_TEXT_CHARS
  const text = truncated ? cleaned.slice(0, MAX_PAGE_TEXT_CHARS) : cleaned
  const excerpt = text.replace(/\s+/g, " ").slice(0, 260)
  return { title, text, excerpt, truncated }
}

async function safeFetch(
  rawUrl,
  { fetchImpl = globalThis.fetch, resolveDns = lookup, signal, headers = {}, timeoutMs = FETCH_TIMEOUT_MS } = {},
) {
  let pinned = []
  let current = await validatePublicUrl(rawUrl, { resolveDns, pinned })
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    reqSignal.throwIfAborted()
    const options = {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
        ...headers,
      },
      signal: reqSignal,
    }
    const res = fetchImpl === globalThis.fetch
      ? await publicGet(current, options, pinned)
      : await fetchImpl(current.toString(), options)
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel().catch(() => {})
      const loc = res.headers.get("location")
      if (!loc) throw Object.assign(new Error("Redirect missing Location header."), { code: "REDIRECT_INVALID" })
      const next = new URL(loc, current).toString()
      pinned = []
      const destination = await validatePublicUrl(next, { resolveDns, pinned })
      if (destination.origin !== current.origin) headers = {}
      current = destination
      continue
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw Object.assign(new Error(`Source returned HTTP ${res.status}.`), { code: "HTTP_ERROR", status: res.status })
    }
    const chunks = []
    let size = 0
    if (res.body) {
      for await (const chunk of res.body) {
        reqSignal.throwIfAborted()
        size += chunk.byteLength
        if (size > MAX_RESPONSE_BYTES) {
          const allowed = chunk.byteLength - (size - MAX_RESPONSE_BYTES)
          if (allowed > 0) chunks.push(chunk.subarray(0, allowed))
          break
        }
        chunks.push(chunk)
      }
    }
    const body = Buffer.concat(chunks).toString("utf8")
    const contentType = res.headers.get("content-type") || ""
    return { finalUrl: current.toString(), domain: current.hostname, contentType, body }
  }
  throw Object.assign(new Error("Too many redirects."), { code: "REDIRECT_LIMIT" })
}

function unwrapDuckDuckGoUrl(href) {
  try {
    const u = new URL(href, "https://duckduckgo.com")
    if (u.hostname.endsWith("duckduckgo.com") && u.pathname.startsWith("/l/")) {
      const target = u.searchParams.get("uddg")
      if (target) return target
    }
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString()
  } catch {
    // ignore
  }
  return null
}

export function parseDuckDuckGoHtml(html) {
  const results = []
  // Match result anchors + optional snippets
  const blockRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1200}?)(?=<a[^>]+class="[^"]*result__a|$)/gi
  let match
  while ((match = blockRe.exec(html)) !== null) {
    const url = unwrapDuckDuckGoUrl(decodeHtmlEntities(match[1]))
    if (!url) continue
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
    const snippetMatch = match[3].match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i)
    const snippet = snippetMatch
      ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      : ""
    if (title && url) results.push({ title, url, snippet })
  }
  // Fallback pattern for DuckDuckGo Lite
  if (!results.length) {
    const liteRe = /<a[^>]+class=['"]result-link['"][^>]+href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi
    while ((match = liteRe.exec(html)) !== null) {
      const url = unwrapDuckDuckGoUrl(decodeHtmlEntities(match[1]))
      const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      if (title && url) results.push({ title, url, snippet: "" })
    }
  }
  return results
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hasWholeTerm(haystack, term) {
  if (!haystack || !term) return false
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(term)}(?:$|[^\\p{L}\\p{N}])`, "iu").test(haystack)
}

const TERM_EQUIVALENTS = [
  ["usa", "us", "u.s", "u.s.", "united states", "america", "american"],
  ["uk", "u.k", "u.k.", "united kingdom", "britain", "british"],
  ["uae", "united arab emirates"],
  ["ai", "artificial intelligence"],
  ["eu", "european union"],
]

function termAliases(term) {
  const low = term.toLowerCase()
  for (const group of TERM_EQUIVALENTS) {
    if (group.includes(low)) return group
  }
  return [low]
}

function termMatchesText(haystack, term) {
  if (!haystack || !term) return false
  const aliases = termAliases(term)
  for (const alias of aliases) {
    if (hasWholeTerm(haystack, alias)) return true
  }
  // Light stem prefix match for longer content words (e.g. "economy" <-> "economic")
  if (term.length >= 6 && /^[a-z]+$/.test(term)) {
    const stem = term.replace(/(?:ies|ing|tion|ment|ness|ity|al|ic|ly|ed|es|s|y)$/i, "")
    if (stem.length >= 5 && new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(stem)}`, "iu").test(haystack)) {
      return true
    }
  }
  return false
}

const GENERIC_MODIFIERS = new Set([
  "model", "models", "announcement", "announcements", "announced", "pricing", "cost", "price", "harga",
  "best", "changelog", "date", "example", "examples", "feature", "features",
  "new", "note", "notes", "official", "overview", "release", "releases", "released", "launched", "available", "updates", "model",
  "stable", "tutorial", "update", "updates", "version", "versions",
])

function isSubstantiveSubjectTerm(term) {
  if (GENERIC_MODIFIERS.has(term)) return false
  if (/^v?\d+(?:\.\d+)*$/i.test(term)) return false
  return term.length >= 2
}

// Rank by subject, intent, origin and date. No product or domain allowlist.
const announcement = /\b(?:release[ds]?|debut\w*|introduc\w+|announc\w+|launch\w*|rolls? out|unveil\w*|now available|general availability|changelog|release notes|what.s new|new model|latest models?|model updates|rilis|diluncurkan)\b/i
// A course launch or an app built with the package isn't evidence of a
// package version. Allow numbered versions and the publisher's release index.
const versionEvidence = /\b(?:v?\d+\.\d+(?:\.\d+)*|(?:version|versi|release|rilis)\s+v?\d+|changelog|release notes|version history)\b/i
const procedure = /\b(?:how to|instructions?|steps?|guide|procedure|requirements?|cara|panduan|langkah|syarat)\b/i
const actionWord = /^(?:renew(?:al)?|apply|register|obtain|perpanjang|memperpanjang|daftar)$/
const commerce = /\b(?:prices?|pricing|costs?|rates?|fees?|harga|per million|per token|per month)\b|[$€£]\s*\d/i
function releaseIntent(query) {
  return /\b(?:latest|current|newest|terbaru|new|recent)\b/i.test(query) &&
    !/\b(?:pricing|cost|price|harga|news|issues?|incidents?|problems?|security|reviews?|weather|events?|president|ceo|score|time|status|rates?|trends?|headlines?|results?)\b/i.test(query) &&
    (/\b(?:models?|releases?|versions?|versi|launch|announcements?)\b/i.test(query) ||
      /\b(?:latest|newest|terbaru)\b/i.test(query) && /\b[A-Z]{2,}\b/.test(query))
}

export function rankAndDeduplicate(rawResults, limit, query = "") {
  const seen = new Set()
  const unique = []
  const terms = extractQueryTerms(query)
  const subjectTerms = terms.filter(isSubstantiveSubjectTerm)
  const action = subjectTerms.find(t => actionWord.test(t))
  const headlineTerms = subjectTerms.filter(t =>
    !actionWord.test(t) && !procedure.test(t) && !/^(?:get|use|make|learn|buy|read|check|help|buat|beli)$/.test(t))
  const cleanPhrase = terms.join(" ")
  const releases = releaseIntent(query)
  const wantsVersion = releases && /\b(?:versions?|versi)\b/i.test(query)
  const pricing = commerce.test(query)

  for (let i = 0; i < rawResults.length; i++) {
    const item = rawResults[i]
    if (!item?.url || !item?.title) continue
    let u
    try {
      u = new URL(item.url)
      if (u.protocol !== "https:" && u.protocol !== "http:") continue
      const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")
      if (u.username || u.password || u.port || /(^|\.)(localhost|local|lan|home|internal)$/.test(host) ||
          (isIP(host) && isPrivateIp(host))) continue
    } catch {
      continue
    }
    const canon = canonicalizeUrl(u.toString())
    if (seen.has(canon)) continue
    seen.add(canon)
    const domain = u.hostname.toLowerCase()
    const title = String(item.title).trim().slice(0, 180)
    // A syndicated headline can otherwise match only the city in a newspaper
    // name plus a generic action word, even when the subject is absent.
    const snippet = String(item.snippet || "").trim().slice(0, 460)
    const evidence = title + " " + snippet
    if (item._headlineOnly && headlineTerms.length && !releases) {
      const headline = title.split(" - ")[0].toLowerCase()
      // News and encyclopedia snippets are weak evidence for instructions.
      // A story about the same object may describe a different action.
      if (action) {
        if (!procedure.test(headline) && !headline.includes(action.replace(/al$/, ""))) continue
        const matches = headlineTerms.filter((term) => termMatchesText(headline, term)).length
        if (!termMatchesText(headline, headlineTerms[0]) || matches < Math.ceil(headlineTerms.length / 2)) continue
      } else {
        // For general news/research queries, do not blindly require headlineTerms[0] verbatim
        // (e.g. "USA economy" matches "US economic outlook"); require subject presence in headline/snippet.
        const pool = item._isNewsFeed ? (headline + " " + snippet).toLowerCase() : headline
        const matches = headlineTerms.filter((term) => termMatchesText(pool, term)).length
        if (matches === 0) continue
        if (!item._isNewsFeed && matches < Math.ceil(headlineTerms.length / 2)) continue
      }
    }
    const versionMatch = wantsVersion && versionEvidence.test(evidence)
    if (wantsVersion && !versionMatch) continue
    if (releases && ((!announcement.test(evidence) && !versionMatch) ||
        /\b(?:rumou?rs?|leaks?|reportedly|might|could|about to|expected to|will launch|predictions?|attack|breach|stolen|shipments?|deployments?)\b/i.test(title))) continue
    if (pricing && !commerce.test(evidence)) continue
    if (releases && !item.publisherPage) {
      const primary = subjectTerms[0]
      const focus = title.toLowerCase().split(/\b(?:vs\.?|against|trails?|that of|compared (?:to|with)|rival(?:ing)?|beats?|takes? on|faster than)\s+/)[0]
      if (primary && !hasWholeTerm(focus, primary) && hasWholeTerm(title.toLowerCase(),primary)) continue
      if (/\b(?:drivers?|patches|firmware|testing unit|stock price)\b/i.test(title) &&
          !/\b(?:drivers?|patches|firmware|testing unit|stock price)\b/i.test(query)) continue
    }
    let relevance = 0
    let matchedTerms = 0
    let matchedSubjectTerms = 0
    if (terms.length > 0) {
      const titleLow = title.toLowerCase()
      const urlLow = (domain + u.pathname).toLowerCase()
      const snipLow = snippet.toLowerCase()
      const combined = `${titleLow} ${urlLow} ${snipLow}`
      for (const term of terms) {
        const inTitle = termMatchesText(titleLow, term)
        const inUrl = hasWholeTerm(urlLow, term) || (term.length >= 4 && urlLow.includes(term))
        const inSnip = termMatchesText(snipLow, term)
        if (inTitle || inUrl || inSnip) {
          matchedTerms++
          if (isSubstantiveSubjectTerm(term)) matchedSubjectTerms++
          if (inTitle) relevance += 15
          if (inUrl) relevance += 8
          if (inSnip) relevance += 5
        }
      }
      if (cleanPhrase.length >= 4 && combined.includes(cleanPhrase)) {
        relevance += 24
      }
      // Drop completely off-topic hits (zero meaningful overlap, or zero primary subject overlap
      // so "Firefox 19 release notes" cannot slip in for "React 19 release").
      if (matchedTerms === 0) continue
      if (subjectTerms.length > 0 && matchedSubjectTerms === 0) continue
      const coverage = matchedTerms / terms.length
      const allowSynonymHit = item._generalSearch === true && !releases && !pricing && !action
      if (!item.publisherPage && !allowSynonymHit && terms.length >= 3 && matchedTerms < 2) continue
      if (terms.length >= 3 && coverage < 0.34) {
        relevance -= 18
      } else {
        relevance += Math.round(coverage * 22)
      }
    }

    const subjectDomain = subjectTerms.some(term => domain.split(".").includes(term))
    const referencePage = /(?:^|\.)docs?\.|\/(?:docs|reference|changelog|releases?|pricing)\b/i.test(domain + u.pathname)
    const officialBoost = (subjectDomain ? 16 : 0) + (referencePage ? 12 : 0) + (item.publisherPage ? 65 : 0)
    const date = Date.parse(item.publishedAt)
    if (releases && Number.isFinite(date)) {
      const days = (Date.now() - date) / 86400000
      if (days < -1) continue
      relevance += Math.round(50 / (1 + Math.max(0, days) / 30))
    }
    if (!item.publisherPage && (releases || pricing) && subjectTerms.length && matchedSubjectTerms < Math.min(2,subjectTerms.length)) continue
    const providerWeight = typeof item._weight === "number" ? item._weight : 0
    const rankScore = relevance + officialBoost + providerWeight + Math.max(0, 10 - i)
    if (terms.length >= 2 && rankScore < 10) continue

    unique.push({
      title,
      url: u.toString(),
      domain,
      snippet: releases && !item.publisherPage && announcement.test(title) ? "Announcement. Availability unverified. " + snippet : snippet,
      ...(item.source ? { source: item.source } : {}),
      ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
      _score: rankScore,
    })
  }
  unique.sort((a, b) => b._score - a._score)
  const diverse = []
  const publishers = new Set()
  const headlines = new Set()
  const reserve = []
  for (const { _score, ...result } of unique) {
    const publisher = result.source || result.domain
    const headline = result.title.toLowerCase().split(" - ")[0].replace(/\s+/g, " ")
    if (headlines.has(headline)) continue
    headlines.add(headline)
    if (publishers.has(publisher)) reserve.push(result)
    else diverse.push(result)
    publishers.add(publisher)
  }
  return [...diverse, ...reserve].slice(0,limit)
}

export function parseRssItems(xml) {
  const results = []
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let match
  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1]
    const getTag = (tag) => {
      const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"))
      if (!m) return ""
      const inner = m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
      return decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
    }
    const title = getTag("title")
    const url = getTag("link")
    // RSS descriptions can be entity-escaped HTML, including long tracking links.
    const snippet = getTag("description").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    const pubDate = getTag("pubDate")
    const sourceMatch = block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i)
    const source = sourceMatch
      ? decodeHtmlEntities(sourceMatch[1].replace(/<[^>]+>/g, "").trim())
      : ""
    if (title && /^https?:\/\//i.test(url)) {
      const cleanSnippet =
        snippet && snippet !== title && !title.includes(snippet) && !snippet.startsWith(title.split(" - ")[0])
          ? snippet
          : [source, pubDate].filter(Boolean).join(" — ")
      results.push({
        title, url, _headlineOnly: true, _isNewsFeed: true, _generalSearch: true,
        snippet: pubDate && !cleanSnippet.includes(pubDate) ? pubDate + " " + cleanSnippet : cleanSnippet,
        ...(source ? { source } : {}),
        ...(pubDate ? { publishedAt: pubDate } : {}),
      })
    }
  }
  return results
}

function parseMdnSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.documents)) return []
    return data.documents
      .filter((doc) => typeof doc?.mdn_url === "string" && typeof doc?.title === "string")
      .map((doc) => ({
        title: doc.title,
        url: `https://developer.mozilla.org${doc.mdn_url}`,
        snippet: String(doc.summary || "").replace(/\s+/g, " ").trim(),
        _weight: 6,
      }))
  } catch {
    return []
  }
}

function parseWikipediaSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    const items = data?.query?.search
    if (!Array.isArray(items)) return []
    return items
      .filter((item) => typeof item?.title === "string")
      .map((item) => ({
        title: `${item.title} — Wikipedia`,
        _headlineOnly: true,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
        snippet: decodeHtmlEntities(String(item.snippet || "").replace(/<[^>]+>/g, "")).trim(),
        _weight: 2,
      }))
  } catch {
    return []
  }
}

function parseHackerNewsSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.hits)) return []
    return data.hits
      .filter((h) => typeof h?.title === "string" && typeof h?.url === "string" && /^https?:\/\//i.test(h.url))
      .map((h) => {
        const date = typeof h.created_at === "string" ? h.created_at.slice(0, 10) : ""
        const pts = Number.isInteger(h.points) ? `${h.points} pts` : ""
        return {
          title: h.title,
          url: h.url,
          snippet: [date, pts, h.story_text ? String(h.story_text).replace(/<[^>]+>/g, " ").slice(0, 220) : ""]
            .filter(Boolean)
            .join(" — "),
          _weight: 6,
        }
      })
  } catch {
    return []
  }
}

function parseStackOverflowSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.items)) return []
    return data.items
      .filter((it) => typeof it?.link === "string" && typeof it?.title === "string")
      .map((it) => ({
        title: decodeHtmlEntities(it.title),
        url: it.link,
        snippet: [
          Array.isArray(it.tags) && it.tags.length ? `Tags: ${it.tags.join(", ")}` : "",
          typeof it.answer_count === "number" ? `${it.answer_count} answers` : "",
          it.is_answered ? "Answered" : "",
        ]
          .filter(Boolean)
          .join(" — "),
        _weight: 5,
      }))
  } catch {
    return []
  }
}

function parseNpmSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.objects)) return []
    return data.objects
      .filter((o) => o?.package?.name)
      .map((o) => {
        const p = o.package
        const url =
          (typeof p.links?.homepage === "string" && /^https?:\/\//i.test(p.links.homepage)
            ? p.links.homepage
            : null) ||
          (typeof p.links?.npm === "string" && /^https?:\/\//i.test(p.links.npm)
            ? p.links.npm
            : `https://www.npmjs.com/package/${encodeURIComponent(p.name)}`)
        return {
          title: `${p.name} v${p.version || "latest"} (npm)`,
          url,
          snippet: String(p.description || "").trim(),
          _weight: 7,
        }
      })
  } catch {
    return []
  }
}

function parseGitHubSearch(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.items)) return []
    return data.items
      .filter((r) => typeof r?.html_url === "string" && typeof r?.full_name === "string")
      .map((r) => ({
        title: r.full_name,
        url:
          typeof r.homepage === "string" && /^https?:\/\//i.test(r.homepage)
            ? r.homepage
            : r.html_url,
        snippet: String(r.description || "").trim(),
        _weight: 2,
      }))
  } catch {
    return []
  }
}

function parseBraveApi(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    const items = data?.web?.results
    if (!Array.isArray(items)) return []
    return items
      .filter((it) => typeof it?.url === "string" && typeof it?.title === "string")
      .map((it) => ({
        title: it.title,
        url: it.url,
        snippet: String(it.description || "").trim(),
        _weight: 10,
      }))
  } catch {
    return []
  }
}

function parseSearxJson(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.results)) return []
    return data.results
      .filter((it) => typeof it?.url === "string" && typeof it?.title === "string")
      .map((it) => ({
        title: it.title,
        url: it.url,
        snippet: String(it.content || "").trim(),
        _generalSearch: true,
        _weight: 10,
      }))
  } catch {
    return []
  }
}

function parseGdeltJson(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    const articles = data?.articles
    if (!Array.isArray(articles)) return []
    return articles
      .filter((a) => typeof a?.url === "string" && /^https?:\/\//i.test(a.url) && typeof a?.title === "string")
      .map((a) => {
        // GDELT seendate format: YYYYMMDDTHHMMSSZ
        let publishedAt
        if (typeof a.seendate === "string") {
          const m = a.seendate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
          if (m) publishedAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`
        }
        return {
          title: a.title.trim(),
          url: a.url,
          snippet: [a.domain || "", publishedAt ? publishedAt.slice(0, 10) : ""].filter(Boolean).join(" — "),
          source: a.domain || undefined,
          publishedAt,
          _generalSearch: true,
          _weight: 4,
        }
      })
  } catch {
    return []
  }
}

function parseTavilyJson(rawJson) {
  try {
    const data = JSON.parse(rawJson)
    if (!Array.isArray(data?.results)) return []
    return data.results
      .filter((it) => typeof it?.url === "string" && typeof it?.title === "string")
      .map((it) => ({
        title: it.title,
        url: it.url,
        snippet: String(it.content || "").trim(),
        _generalSearch: true,
        _weight: 11,
      }))
  } catch {
    return []
  }
}

const ID_LOCALE_RE = /\b(?:apa|bagaimana|berapa|berita|cari|carikan|cuaca|dan|dari|dengan|dimana|harga|ini|indonesia|jakarta|bandung|terbaru|terkini|sekarang|saat|syarat|panduan|cara|perpanjang|versi|rilis|untuk|yang)\b/i

function detectLocale(query) {
  if (ID_LOCALE_RE.test(query)) {
    return { hl: "id", gl: "ID", ceid: "ID:id", wikiHost: "id.wikipedia.org" }
  }
  return { hl: "en-US", gl: "US", ceid: "US:en", wikiHost: "en.wikipedia.org" }
}

const WEB_TECH_RE = /\b(?:css|html|javascript|js|ts|typescript|dom|web|mdn|flex|grid|svg|aria|wcag|fetch|canvas|http|cors|backdrop|prefers-color-scheme)\b/i
const DEV_TECH_RE = /\b(?:react|vue|svelte|next\.?js|nuxt|vite|tailwind|node\.?js|npm|python|rust|go|golang|typescript|javascript|css|html|api|sdk|library|framework|error|exception|compiler|package|release|version|github|docker|sql|postgres|sqlite|llama|gguf|pytorch|transformers|vllm)\b/i
const JS_PKG_RE = /\b(?:npm|react|vue|svelte|next|vite|tailwind|tailwindcss|radix|shadcn|playwright|eslint|typescript|express|zod|axios|lucide)\b/i

// Preserve date/title pairs from chronological announcement lists. A month
// does not establish the order of announcements within that month.
export function datedAnnouncements(text, subjects) {
  const blocks = text.split(/\n+/).map(s=>s.trim()).filter(Boolean)
  const rows = []
  for (let i=1; i<blocks.length; i++) {
    const match = blocks[i].match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/i)
    const title = blocks[i-1]
    if (!match || title.length > 180 || !subjects.some(s => hasWholeTerm(title.toLowerCase(),s))) continue
    const time = Date.parse(match[1] + " 1, " + match[2] + " UTC")
    if (Number.isFinite(time) && time <= Date.now()) rows.push({time,title})
  }
  if (rows.length < 2) return ""
  const groups = new Map()
  for (const row of rows.sort((a,b)=>b.time-a.time)) {
    const date = new Date(row.time).toISOString().slice(0,7)
    if (!groups.has(date)) groups.set(date,new Set())
    groups.get(date).add(row.title)
  }
  const lines = ["Announcements (newest first)"]
  for (const [date,titles] of groups) {
    for (const title of titles) {
      const line = date + "  " + title
      if (lines.join("\n").length + line.length >= 459) return lines.join("\n")
      lines.push(line)
    }
  }
  return lines.join("\n")
}

// Follow one explicit Website field from a matching public encyclopedia entry.
// The listing is a discovery hint. The linked page itself must provide evidence.
async function discoverPublisher(items, subjects, query, options) {
  const terms = extractQueryTerms(query)
  const score = item => terms.reduce((n,word) => n + Number(hasWholeTerm(item.title.toLowerCase(),word)) *
    (/^(?:model|language|framework|game|phone|film|company|browser|artist|software|band|series)$/.test(word) ? 2 : 1),0)
  const article = items.filter(item => item.url.startsWith("https://en.wikipedia.org/wiki/") &&
    subjects.some(s => hasWholeTerm(item.title.toLowerCase(),s)) &&
    !/disambiguation/i.test(item.title)).sort((a,b) => score(b)-score(a))[0]
  if (!article) return
  const signal = AbortSignal.any([AbortSignal.timeout(7200), ...(options.signal ? [options.signal] : [])])
  const fetchOptions = {...options, signal}
  try {
    const entry = await safeFetch(article.url, fetchOptions)
    const href = entry.body.match(/>\s*(?:official )?website\s*<\/th>[\s\S]{0,300}?href="(https:\/\/[^"]+)"/i)?.[1]
    if (!href || !publicRequest(href)) return
    const site = await safeFetch(decodeHtmlEntities(href),fetchOptions)
    const main = site.body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || site.body
    const page = extractReadableHtml(main)
    // Preserve block boundaries so adjacent announcements cannot inherit one date.
    const text = page.text.replace(/\s*\n+\s*/g," | ")
    if (!subjects.some(s => hasWholeTerm(text.toLowerCase(), s))) return
    const index = text.search(releaseIntent(query) ? announcement : commerce)
    if (index < 0) return
    const dates = releaseIntent(query) ? datedAnnouncements(page.text,subjects) : ""
    const evidence = text.slice(index,index+460)
    const boundary = evidence.lastIndexOf(" | ")
    return {title: extractReadableHtml(site.body).title || site.domain, url: site.finalUrl,
      snippet: dates || (boundary > 240 ? evidence.slice(0,boundary) : evidence), publisherPage:true}
  } catch {
    options.signal?.throwIfAborted()
  }
}

export function createWebSearcher({
  fetchImpl = globalThis.fetch,
  resolveDns = lookup,
  searchProvider = null,
  getConfig = null,
  braveApiKey = process.env.BRAVE_SEARCH_API_KEY || "",
  tavilyApiKey = process.env.TAVILY_API_KEY || "",
  searxngUrl = process.env.MISTL_SEARXNG_URL || "",
} = {}) {
  const queryCache = new Map() // key -> { at, value }

  function readCache(key) {
    const hit = queryCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at >= SEARCH_CACHE_TTL_MS) {
      queryCache.delete(key)
      return null
    }
    // Refresh LRU order
    queryCache.delete(key)
    queryCache.set(key, hit)
    return hit.value
  }

  function writeCache(key, value) {
    if (queryCache.has(key)) queryCache.delete(key)
    queryCache.set(key, { at: Date.now(), value })
    while (queryCache.size > SEARCH_CACHE_MAX) {
      const oldest = queryCache.keys().next().value
      queryCache.delete(oldest)
    }
  }

  function resolveActiveConfig() {
    const hasLiveConfig = typeof getConfig === "function"
    const live = hasLiveConfig ? getConfig() || {} : {}
    const provider = live.provider || "builtin"
    return {
      provider,
      explicitBuiltin: hasLiveConfig && provider === "builtin",
      braveApiKey: live.braveApiKey || braveApiKey || process.env.BRAVE_SEARCH_API_KEY || "",
      tavilyApiKey: live.tavilyApiKey || tavilyApiKey || process.env.TAVILY_API_KEY || "",
      searxngUrl: live.searxngUrl || searxngUrl || process.env.MISTL_SEARXNG_URL || "",
    }
  }

  async function search(query, { limit = 10, signal } = {}) {
    if (typeof query !== "string" || !query.trim() || query.length > 300) {
      throw Object.assign(new Error("Provide a search query between 1 and 300 characters."), {
        code: "INVALID_QUERY",
      })
    }
    if (!publicRequest(query)) throw Object.assign(Error("Remove private details from the search."),{code:"PRIVATE_QUERY"})
    const cleanQuery = query.trim()
    const cleanLimit = Math.min(25, Math.max(1, Number.isSafeInteger(limit) ? limit : 10))
    const fetchedAt = new Date().toISOString()

    if (searchProvider) {
      const raw = await searchProvider(cleanQuery, { limit: cleanLimit, signal })
      const valid = []
      for (const item of raw || []) {
        try {
          await validatePublicUrl(item.url, { resolveDns })
          valid.push(item)
        } catch {
          // Drop any private/invalid URLs from custom provider.
        }
      }
      return {
        query: cleanQuery,
        provider: "custom",
        fetchedAt,
        results: rankAndDeduplicate(valid, cleanLimit, cleanQuery),
      }
    }

    const activeCfg = resolveActiveConfig()
    const cacheKey = `${activeCfg.provider}|${activeCfg.searxngUrl}|${cleanLimit}|${cleanQuery.toLowerCase()}`
    const cached = readCache(cacheKey)
    if (cached) {
      return { ...cached, cached: true }
    }

    // 1. Optional user-configured search APIs (zero bundled keys; never required).
    // When Settings explicitly selects "builtin", ignore saved keys/URLs so switching back works immediately.
    const tryTavily =
      !activeCfg.explicitBuiltin &&
      Boolean(activeCfg.tavilyApiKey) &&
      (activeCfg.provider === "tavily" || activeCfg.provider === "builtin")
    const tryBrave =
      !activeCfg.explicitBuiltin &&
      Boolean(activeCfg.braveApiKey) &&
      (activeCfg.provider === "brave" || activeCfg.provider === "builtin")
    const trySearx =
      !activeCfg.explicitBuiltin &&
      Boolean(activeCfg.searxngUrl) &&
      (activeCfg.provider === "searxng" || activeCfg.provider === "builtin")

    if (tryTavily && fetchImpl === globalThis.fetch) {
      try {
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
          : AbortSignal.timeout(8000)
        const res = await fetchImpl("https://api.tavily.com/search", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${activeCfg.tavilyApiKey}` },
          body: JSON.stringify({ query: cleanQuery, max_results: Math.min(20, cleanLimit) }),
          signal: reqSignal,
        })
        if (res.ok) {
          const ranked = rankAndDeduplicate(parseTavilyJson(await res.text()), cleanLimit, cleanQuery)
          if (ranked.length) {
            const out = { query: cleanQuery, provider: "tavily", fetchedAt, results: ranked }
            writeCache(cacheKey, out)
            return out
          }
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err
      }
    }
    if (tryBrave) {
      try {
        const res = await safeFetch(
          `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(cleanQuery)}&count=${Math.min(20, cleanLimit)}`,
          {
            fetchImpl,
            resolveDns,
            signal,
            timeoutMs: 8000,
            headers: { "X-Subscription-Token": activeCfg.braveApiKey, Accept: "application/json" },
          },
        )
        const items = parseBraveApi(res.body).map((x) => ({ ...x, _generalSearch: true }))
        const ranked = rankAndDeduplicate(items, cleanLimit, cleanQuery)
        if (ranked.length) {
          const out = { query: cleanQuery, provider: "brave", fetchedAt, results: ranked }
          writeCache(cacheKey, out)
          return out
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err
      }
    }
    if (trySearx) {
      try {
        const res = await fetchSearxngJson(activeCfg.searxngUrl, cleanQuery, {
          fetchImpl,
          resolveDns,
          signal,
          timeoutMs: 8000,
        })
        const ranked = rankAndDeduplicate(parseSearxJson(res.body), cleanLimit, cleanQuery)
        if (ranked.length) {
          const out = { query: cleanQuery, provider: "searxng", fetchedAt, results: ranked }
          writeCache(cacheKey, out)
          return out
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err
      }
    }

    // 2. Clean zero-key public search providers run in parallel without keyword pruning or query rewriting.
    const terms = extractQueryTerms(cleanQuery)
    const subject = terms.filter(isSubstantiveSubjectTerm)
    const locale = detectLocale(cleanQuery)
    const isWebTech = WEB_TECH_RE.test(cleanQuery)
    const isDevTech = isWebTech || DEV_TECH_RE.test(cleanQuery)
    const isJsPkg = JS_PKG_RE.test(cleanQuery)
    const coreTerms = terms.slice(0, 6).join(" ") || cleanQuery
    const releases = releaseIntent(cleanQuery)

    const eolSlug =
      subject.length === 1 && /^[a-z][a-z0-9.-]{1,45}$/.test(subject[0]) && releases
        ? subject[0].replace(/\./g, "")
        : ""

    const providers = [
      {
        name: "duckduckgo",
        url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`,
        parse: (html) => parseDuckDuckGoHtml(html).map((x) => ({ ...x, _generalSearch: true })),
        timeoutMs: 4500,
      },
      {
        name: "google_news",
        url: `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=${locale.hl}&gl=${locale.gl}&ceid=${encodeURIComponent(locale.ceid)}`,
        parse: parseRssItems,
        timeoutMs: 6500,
      },
      ...(locale.hl === "id"
        ? [
            {
              name: "google_news_en",
              url: `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery)}&hl=en-US&gl=US&ceid=US:en`,
              parse: parseRssItems,
              timeoutMs: 6500,
            },
          ]
        : []),
      {
        name: "gdelt",
        url: `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(coreTerms)}&mode=artlist&maxrecords=${Math.min(20, Math.max(10, cleanLimit))}&format=json&sort=HybridRel`,
        parse: parseGdeltJson,
        timeoutMs: 5500,
      },
      {
        name: "wikipedia",
        url: `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(coreTerms)}&format=json&srlimit=8`,
        parse: parseWikipediaSearch,
        timeoutMs: 5500,
      },
      ...(locale.wikiHost !== "en.wikipedia.org"
        ? [
            {
              name: "wikipedia_id",
              url: `https://id.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(coreTerms)}&format=json&srlimit=6`,
              parse: (raw) =>
                parseWikipediaSearch(raw).map((item) => ({
                  ...item,
                  url: item.url.replace("en.wikipedia.org", "id.wikipedia.org"),
                })),
              timeoutMs: 5500,
            },
          ]
        : []),
      {
        name: "hackernews",
        url: `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(coreTerms)}&tags=story&hitsPerPage=10`,
        parse: parseHackerNewsSearch,
        timeoutMs: 5500,
      },
      ...(eolSlug
        ? [
            {
              name: "endoflife.date",
              url: `https://endoflife.date/api/v1/products/${eolSlug}/`,
              parse: (raw) => {
                try {
                  const product = JSON.parse(raw).result
                  const release = product?.releases?.find(
                    (r) => r.latest?.name && r.latest.date && r.latest.date <= fetchedAt.slice(0, 10),
                  )
                  if (product?.name === eolSlug && release) {
                    const { name, date } = release.latest
                    return [
                      {
                        title: `${product.label} ${name}`,
                        snippet: `${product.label} ${name} released ${date} (release series ${release.name}).`,
                        url: `https://endoflife.date/${eolSlug}`,
                        publisherPage: true,
                        _weight: 10,
                      },
                    ]
                  }
                } catch {
                  // ignore malformed response
                }
                return []
              },
              timeoutMs: 5000,
            },
          ]
        : []),
      ...(isWebTech
        ? [
            {
              name: "mdn",
              url: `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(coreTerms)}&size=6`,
              parse: parseMdnSearch,
              timeoutMs: 5500,
            },
          ]
        : []),
      ...(isDevTech
        ? [
            {
              name: "stackoverflow",
              url: `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(coreTerms)}&site=stackoverflow&pagesize=6`,
              parse: parseStackOverflowSearch,
              timeoutMs: 5500,
            },
            {
              name: "github",
              url: `https://api.github.com/search/repositories?q=${encodeURIComponent(coreTerms)}&sort=stars&per_page=4`,
              parse: parseGitHubSearch,
              timeoutMs: 5500,
            },
          ]
        : []),
      ...(isJsPkg
        ? [
            {
              name: "npm",
              url: `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(coreTerms)}&size=4`,
              parse: parseNpmSearch,
              timeoutMs: 5000,
            },
          ]
        : []),
    ]

    const chosen = providers
    let discovery
    const settled = await Promise.allSettled(
      chosen.map(async (p) => {
        const res = await safeFetch(p.url, {
          fetchImpl,
          resolveDns,
          signal,
          timeoutMs: p.timeoutMs,
        })
        const items = p.parse(res.body)
        if (p.name === "wikipedia" && releases && subject.length) {
          discovery = discoverPublisher(items, subject, cleanQuery, { fetchImpl, resolveDns, signal }).catch(() => undefined)
        }
        return { name: p.name, items }
      }),
    )

    signal?.throwIfAborted()
    const collected = []
    const usedProviders = []
    const providerErrors = []
    let ddgFound = false
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]
      if (outcome.status === "fulfilled") {
        if (outcome.value.items.length) {
          collected.push(...outcome.value.items)
          usedProviders.push(outcome.value.name)
          if (outcome.value.name === "duckduckgo") ddgFound = true
        }
      } else {
        if (outcome.reason?.name === "AbortError" && signal?.aborted) throw outcome.reason
        providerErrors.push(`${chosen[i].name}: ${outcome.reason?.message || "unavailable"}`)
      }
    }

    // Fallback to DuckDuckGo Lite if HTML returned 0 results (e.g. layout/throttle variance).
    if (!ddgFound && !signal?.aborted) {
      try {
        const liteRes = await safeFetch(
          `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleanQuery)}`,
          { fetchImpl, resolveDns, signal, timeoutMs: 4000 },
        )
        const liteItems = parseDuckDuckGoHtml(liteRes.body).map((x) => ({ ...x, _generalSearch: true }))
        if (liteItems.length) {
          collected.push(...liteItems)
          usedProviders.push("duckduckgo_lite")
        }
      } catch {
        signal?.throwIfAborted()
      }
    }

    const publisher = await discovery
    signal?.throwIfAborted()
    if (publisher) collected.unshift(publisher)
    const ranked = rankAndDeduplicate(collected, cleanLimit, cleanQuery)
    if (ranked.length) {
      const out = {
        query: cleanQuery,
        provider: usedProviders.join("+"),
        fetchedAt,
        results: ranked,
      }
      writeCache(cacheKey, out)
      return out
    }
    if (providerErrors.length === chosen.length) {
      throw Object.assign(
        new Error("All public search providers are currently unreachable or rate-limited."),
        { code: "SEARCH_UNAVAILABLE", details: providerErrors.slice(0, 4) },
      )
    }
    return {
      query: cleanQuery,
      provider: usedProviders.join("+") || "none",
      fetchedAt,
      results: [],
      note: "No genuinely relevant public web results matched this query. Try more specific search terms.",
    }
  }

  async function fetchPage(url, { signal } = {}) {
    if (!publicRequest(url)) throw Object.assign(Error("Use a public link without credentials."),{code:"PRIVATE_QUERY"})
    const res = await safeFetch(url, { fetchImpl, resolveDns, signal })
    const fetchedAt = new Date().toISOString()
    const mime = res.contentType.split(";")[0].trim().toLowerCase()
    if (mime && !mime.startsWith("text/") && !["application/json", "application/xhtml+xml", "application/xml"].includes(mime))
      throw Object.assign(new Error("Choose a public text or HTML page."), {code:"UNSUPPORTED_PAGE"})
    if (mime && mime !== "text/html" && mime !== "application/xhtml+xml") {
      const text = res.body.slice(0, MAX_PAGE_TEXT_CHARS)
      return {
        url: res.finalUrl,
        domain: res.domain,
        title: res.domain,
        text,
        excerpt: text.replace(/\s+/g, " ").slice(0, 260),
        truncated: res.body.length > MAX_PAGE_TEXT_CHARS,
        fetchedAt,
      }
    }
    const extracted = extractReadableHtml(res.body)
    return {
      url: res.finalUrl,
      domain: res.domain,
      title: extracted.title || res.domain,
      text: extracted.text,
      excerpt: extracted.excerpt,
      truncated: extracted.truncated,
      fetchedAt,
    }
  }

  return { search, fetchPage }
}
