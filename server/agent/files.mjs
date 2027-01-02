// An edit capability is bound to one exact file revision. Both apply and undo
// repeat authorization and use a freshly staged replacement in the same folder.
import { createHash, randomUUID } from "node:crypto"
import { constants, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync } from "node:fs"
import { lstat, open, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"

const maxBytes = 64 * 1024
const maxAgentReadBytes = 512 * 1024
const maxAgentWriteBytes = 512 * 1024
const defaultRangeBytes = 128 * 1024
const bom = Buffer.from([0xef, 0xbb, 0xbf])
const windows = process.platform === "win32"
const locks = new Set()
const statOptions = { bigint: true }
const fileId = (s) => [s.dev, s.ino, s.birthtimeNs].join("/")
const stamp = (s) => [fileId(s), s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.gid].join("/")
const hash = (snapshot, bytes) =>
  createHash("sha256")
    .update(JSON.stringify([snapshot.path, snapshot.parents, stamp(snapshot.stat)]))
    .update(bytes)
    .digest("hex")
const contentHash = (text) => createHash("sha256").update(text).digest("hex")

function problem(code, details) {
  return Object.assign(new Error(code), { code, ...(details ? { details } : {}) })
}

function check(handleStat, expected) {
  if (!handleStat.isFile() || handleStat.nlink !== 1n || stamp(handleStat) !== stamp(expected))
    throw problem("FILE_CHANGED")
}

// Synchronous for the final bounded check and rename. No asynchronous callbacks
// or other Mistl operations can run between verification and replacement.
function checkParents({ parents }) {
  for (const { path, id } of parents) {
    const stat = lstatSync(path, statOptions)
    if (!stat.isDirectory() || stat.isSymbolicLink() || fileId(stat) !== id)
      throw problem("FILE_CHANGED")
  }
  const parent = parents.at(-1).path
  const canonical = realpathSync.native(parent)
  if (canonical !== parent && !(windows && canonical.toLowerCase() === parent.toLowerCase()))
    throw problem("FILE_CHANGED")
}

function validText(text) {
  return (
    typeof text === "string" &&
    text.isWellFormed() &&
    // Keep control codes and bidi overrides from disguising a reviewed change.
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(text)
  )
}

function decode(bytes) {
  let raw
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw problem("FILE_ENCODING")
  }
  if (!validText(raw)) throw problem("FILE_ENCODING")
  // Deny common credential material even when pasted into an ordinary text file.
  if (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:hf_[a-zA-Z0-9]{24,}|gh[pors]_[a-zA-Z0-9]{32,}|github_pat_[a-zA-Z0-9_]{32,}|AKIA[A-Z0-9]{16}|sk-(?:proj-)?[a-zA-Z0-9_-]{32,})\b/.test(
      raw,
    )
  )
    throw problem("FILE_DENIED")
  return raw
}

function findClosestLines(text, needle) {
  const lines = text.split("\n")
  const first = needle
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
  if (!first) return []
  const token = first.toLowerCase().slice(0, 60)
  const scored = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim().toLowerCase()
    if (!trimmed) continue
    let score = 0
    if (trimmed === token) score = 100
    else if (trimmed.includes(token) || token.includes(trimmed)) score = 70
    else {
      const words = token.split(/\W+/).filter((w) => w.length >= 3)
      if (words.length) {
        let hits = 0
        for (const w of words) if (trimmed.includes(w)) hits++
        score = Math.round((hits / words.length) * 50)
      }
    }
    if (score >= 25) scored.push({ line: i + 1, score, text: lines[i].slice(0, 160) })
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line)
  return scored.slice(0, 3).map(({ line, text: snippet }) => ({ line, text: snippet }))
}

function findMatchLines(text, needle) {
  const found = []
  let from = 0
  while (found.length < 10) {
    const idx = text.indexOf(needle, from)
    if (idx < 0) break
    found.push(text.slice(0, idx).split("\n").length)
    from = idx + Math.max(1, needle.length)
  }
  return found
}

function encodePreservingFormat(snapshot, nextText, limit = maxAgentWriteBytes) {
  const { bytes, raw } = snapshot
  const endings = raw.match(/\r?\n/g) ?? []
  const crlfCount = endings.filter((e) => e === "\r\n").length
  const defaultEol = crlfCount > endings.length / 2 ? "\r\n" : "\n"
  const serialized =
    defaultEol === "\r\n" ? nextText.replaceAll("\n", "\r\n") : nextText
  const updated = Buffer.from(serialized, "utf8")
  const next = bytes.subarray(0, 3).equals(bom) ? Buffer.concat([bom, updated]) : updated
  if (next.length > limit) throw problem("FILE_TOO_LARGE")
  if (decode(next).replaceAll("\r\n", "\n") !== nextText) throw problem("EDIT_INVALID")
  return next
}

// Compute character start/end offsets for a line span [startLineIdx, endLineIdx) in LF text.
function spanOffsets(lines, startLineIdx, count) {
  let start = 0
  for (let i = 0; i < startLineIdx; i++) start += lines[i].length + 1
  let length = 0
  for (let i = 0; i < count; i++) length += lines[startLineIdx + i].length + (i + 1 < count ? 1 : 0)
  return { start, end: start + length }
}

// Re-indent `after` lines by the leading-whitespace delta between the file's actual block
// and the model's `before` block (Tier 3 indentation-normalized matching only).
export function lineHash(line) {
  const normalized = String(line ?? "").trim()
  let h = 0x811c9dc5
  for (let i = 0; i < normalized.length; i++) {
    h ^= normalized.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (((h ^ (h >>> 8) ^ (h >>> 16)) >>> 0) & 0xff).toString(16).padStart(2, "0")
}

function indentColumns(ws) {
  let cols = 0
  for (let i = 0; i < ws.length; i++) cols += ws[i] === "\t" ? 4 : 1
  return cols
}

function unescapeToolBlock(value) {
  return String(value ?? "").replace(/\\(n|r|t|"|'|\\)/g, (_m, ch) => {
    if (ch === "n") return "\n"
    if (ch === "r") return "\r"
    if (ch === "t") return "\t"
    return ch
  })
}

function normalizedLevenshteinSimilarity(a, b) {
  if (a === b) return 1
  const maxLen = Math.max(a.length, b.length)
  if (!maxLen) return 1
  if (Math.abs(a.length - b.length) / maxLen > 0.2) return 0
  if (maxLen > 8000) return 0
  let s1 = a
  let s2 = b
  if (s1.length < s2.length) {
    s1 = b
    s2 = a
  }
  let prev = new Uint32Array(s2.length + 1)
  let curr = new Uint32Array(s2.length + 1)
  for (let j = 0; j <= s2.length; j++) prev[j] = j
  for (let i = 0; i < s1.length; i++) {
    curr[0] = i + 1
    const c1 = s1.charCodeAt(i)
    for (let j = 0; j < s2.length; j++) {
      const cost = c1 === s2.charCodeAt(j) ? 0 : 1
      curr[j + 1] = Math.min(curr[j] + 1, prev[j + 1] + 1, prev[j] + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return 1 - prev[s2.length] / maxLen
}

function sliceLineSpanOffset(rawLines, startIdx, count) {
  let start = 0
  for (let i = 0; i < startIdx; i++) start += rawLines[i].length + 1
  let spanLen = 0
  for (let k = 0; k < count; k++) {
    if (k > 0) spanLen += 1
    spanLen += rawLines[startIdx + k].length
  }
  return { start, end: start + spanLen }
}

function reindentBlock(afterText, fileIndent, beforeIndent) {
  const afterLines = afterText.split("\n")
  if (fileIndent === beforeIndent) return afterText
  const baseCols = indentColumns(beforeIndent || "")
  const fileCols = indentColumns(fileIndent || "")
  const fileUsesTabs = (fileIndent || "").includes("\t")
  return afterLines
    .map((line) => {
      if (!line.trim()) return line
      if (beforeIndent && line.startsWith(beforeIndent)) {
        return fileIndent + line.slice(beforeIndent.length)
      }
      if (!beforeIndent) {
        return fileIndent + line
      }
      const lineWs = (line.match(/^[ \t]*/) || [""])[0]
      const rest = line.slice(lineWs.length)
      const targetCols = Math.max(0, fileCols + (indentColumns(lineWs) - baseCols))
      if (targetCols === 0) return rest
      if (fileUsesTabs) {
        const tabs = Math.floor(targetCols / 4)
        const spaces = targetCols % 4
        return "\t".repeat(tabs) + " ".repeat(spaces) + rest
      }
      return " ".repeat(targetCols) + rest
    })
    .join("\n")
}

function findTieredMatch(text, before, after) {
  // Tier 1: Exact substring match.
  const exactAt = text.indexOf(before)
  if (exactAt >= 0) {
    if (exactAt !== text.lastIndexOf(before)) {
      return {
        ambiguous: true,
        reason: "The target text matched multiple locations. Include more surrounding context.",
        lines: findMatchLines(text, before),
      }
    }
    return { at: exactAt, length: before.length, after, tier: "exact" }
  }

  const fileLines = text.split("\n")
  const rawBeforeLines = before.split("\n")
  const n = rawBeforeLines.length
  if (n === 0 || n > fileLines.length) return null

  // Tier 2: Unique line-end whitespace-trimmed match.
  const trimmedEndBefore = rawBeforeLines.map((l) => l.trimEnd())
  const t2Hits = []
  for (let i = 0; i <= fileLines.length - n; i++) {
    let ok = true
    for (let j = 0; j < n; j++) {
      if (fileLines[i + j].trimEnd() !== trimmedEndBefore[j]) {
        ok = false
        break
      }
    }
    if (ok) {
      t2Hits.push(i)
      if (t2Hits.length > 1) break
    }
  }
  if (t2Hits.length === 1) {
    const { start, end } = spanOffsets(fileLines, t2Hits[0], n)
    return { at: start, length: end - start, after, tier: "trim_end" }
  }
  if (t2Hits.length > 1) {
    return {
      ambiguous: true,
      reason: "The target text matched multiple locations. Include more surrounding context.",
      lines: t2Hits.slice(0, 10).map((idx) => idx + 1),
    }
  }

  // Tier 3: Unique indentation-normalized multi-line block match (>= 2 non-empty lines).
  const nonEmptyCount = rawBeforeLines.filter((l) => l.trim().length > 0).length
  if (nonEmptyCount >= 2) {
    const trimmedBefore = rawBeforeLines.map((l) => l.trim())
    const t3Hits = []
    for (let i = 0; i <= fileLines.length - n; i++) {
      let ok = true
      for (let j = 0; j < n; j++) {
        if (fileLines[i + j].trim() !== trimmedBefore[j]) {
          ok = false
          break
        }
      }
      if (ok) {
        t3Hits.push(i)
        if (t3Hits.length > 1) break
      }
    }
    if (t3Hits.length === 1) {
      const startIdx = t3Hits[0]
      const { start, end } = spanOffsets(fileLines, startIdx, n)
      const firstNonEmpty = rawBeforeLines.findIndex((l) => l.trim().length > 0)
      const beforeIndent = rawBeforeLines[firstNonEmpty].match(/^[\t ]*/)?.[0] || ""
      const fileIndent = fileLines[startIdx + firstNonEmpty].match(/^[\t ]*/)?.[0] || ""
      return {
        at: start,
        length: end - start,
        after: reindentBlock(after, fileIndent, beforeIndent),
        tier: "indent_normalized",
      }
    }
    if (t3Hits.length > 1) {
      return {
        ambiguous: true,
        reason: "The target block matched multiple locations. Include more surrounding context.",
        lines: t3Hits.slice(0, 10).map((idx) => idx + 1),
      }
    }
  }

  // Tier 2b: Trailing newline difference at EOF (model wrote trailing "\n", file omits it)
  if (before.endsWith("\n") && !text.endsWith("\n")) {
    const trimmedBefore = before.slice(0, -1)
    if (trimmedBefore && text.endsWith(trimmedBefore)) {
      const firstIdx = text.indexOf(trimmedBefore)
      const expectedIdx = text.length - trimmedBefore.length
      if (firstIdx === expectedIdx) {
        return {
          at: expectedIdx,
          length: trimmedBefore.length,
          after: after.endsWith("\n") ? after.slice(0, -1) : after,
          tier: "trim_end",
        }
      }
    }
  }

  const cascadeFileLines = text.split("\n")
  const cascadeBeforeLines = before.split("\n")

  // Tier 3b: Unique single-line indent normalization
  if (cascadeBeforeLines.length === 1 && before.trim().length > 0) {
    const targetTrim = before.trim()
    const hits = []
    for (let i = 0; i < cascadeFileLines.length; i++) {
      if (cascadeFileLines[i].trim() === targetTrim) hits.push(i)
    }
    if (hits.length === 1) {
      const idx = hits[0]
      const fileIndent = (cascadeFileLines[idx].match(/^[ \t]*/) || [""])[0]
      const beforeIndent = (before.match(/^[ \t]*/) || [""])[0]
      const span = sliceLineSpanOffset(cascadeFileLines, idx, 1)
      return {
        at: span.start,
        length: span.end - span.start,
        after: reindentBlock(after, fileIndent, beforeIndent),
        tier: "indent_normalized",
      }
    }
    if (hits.length > 1) {
      return {
        ambiguous: true,
        reason: "The target line matched multiple locations. Include surrounding lines for context.",
        lines: hits.slice(0, 10).map((idx) => idx + 1),
      }
    }
  }

  // Tier 4: Double-escaped JSON string literals (\\n, \\t, \\", \\')
  if (/\\(?:n|r|t|"|')/.test(before)) {
    const unescapedBefore = unescapeToolBlock(before)
    if (unescapedBefore !== before && unescapedBefore.trim().length >= 8) {
      const first = text.indexOf(unescapedBefore)
      if (first !== -1) {
        const second = text.indexOf(unescapedBefore, first + Math.max(1, unescapedBefore.length))
        if (second !== -1) {
          return {
            ambiguous: true,
            reason: "The target text matched multiple locations. Include more surrounding context.",
            lines: [text.slice(0, first).split("\n").length, text.slice(0, second).split("\n").length],
          }
        }
        return {
          at: first,
          length: unescapedBefore.length,
          after: unescapeToolBlock(after),
          tier: "escape_normalized",
        }
      }
    }
  }

  // Tier 5: Horizontal whitespace normalized match (non-trivial snippets >= 8 trimmed chars)
  const normLine = (line) => line.trim().replace(/[ \t]+/g, " ")
  if (normLine(before).length >= 8) {
    const normBeforeLines = cascadeBeforeLines.map(normLine)
    if (normBeforeLines.some(Boolean) && normBeforeLines.length <= cascadeFileLines.length) {
      const wsHits = []
      const limit = cascadeFileLines.length - normBeforeLines.length
      for (let i = 0; i <= limit; i++) {
        let matched = true
        for (let k = 0; k < normBeforeLines.length; k++) {
          if (normLine(cascadeFileLines[i + k]) !== normBeforeLines[k]) {
            matched = false
            break
          }
        }
        if (matched) wsHits.push(i)
      }
      if (wsHits.length === 1) {
        const idx = wsHits[0]
        const firstNonEmpty =
          cascadeBeforeLines.find((l) => l.trim().length > 0) || cascadeBeforeLines[0] || ""
        const fileLineIdx = cascadeBeforeLines.findIndex((l) => l.trim().length > 0)
        const refFileLine = cascadeFileLines[idx + Math.max(0, fileLineIdx)] || ""
        const fileIndent = (refFileLine.match(/^[ \t]*/) || [""])[0]
        const beforeIndent = (firstNonEmpty.match(/^[ \t]*/) || [""])[0]
        const span = sliceLineSpanOffset(cascadeFileLines, idx, normBeforeLines.length)
        return {
          at: span.start,
          length: span.end - span.start,
          after: reindentBlock(after, fileIndent, beforeIndent),
          tier: "whitespace_normalized",
        }
      }
      if (wsHits.length > 1) {
        return {
          ambiguous: true,
          reason: "The target block matched multiple locations. Include more surrounding context.",
          lines: wsHits.slice(0, 10).map((idx) => idx + 1),
        }
      }
    }
  }

  // Tier 6: Block anchor match (>= 3 lines, unique first+last anchor, normalized Levenshtein >= 0.90)
  if (cascadeBeforeLines.length >= 3 && cascadeBeforeLines.length <= cascadeFileLines.length) {
    const firstTrim = cascadeBeforeLines[0].trim()
    const lastTrim = cascadeBeforeLines[cascadeBeforeLines.length - 1].trim()
    if ((firstTrim.length >= 10 && lastTrim.length >= 1) || (firstTrim.length >= 6 && lastTrim.length >= 6)) {
      const spanLen = cascadeBeforeLines.length
      const anchors = []
      for (let i = 0; i <= cascadeFileLines.length - spanLen; i++) {
        if (
          cascadeFileLines[i].trim() === firstTrim &&
          cascadeFileLines[i + spanLen - 1].trim() === lastTrim
        ) {
          anchors.push(i)
        }
      }
      if (anchors.length === 1) {
        const idx = anchors[0]
        const beforeMid = cascadeBeforeLines.slice(1, -1).map((l) => l.trim()).join("\n")
        const fileMid = cascadeFileLines.slice(idx + 1, idx + spanLen - 1).map((l) => l.trim()).join("\n")
        if (normalizedLevenshteinSimilarity(beforeMid, fileMid) >= 0.9) {
          const fileIndent = (cascadeFileLines[idx].match(/^[ \t]*/) || [""])[0]
          const beforeIndent = (cascadeBeforeLines[0].match(/^[ \t]*/) || [""])[0]
          const span = sliceLineSpanOffset(cascadeFileLines, idx, spanLen)
          return {
            at: span.start,
            length: span.end - span.start,
            after: reindentBlock(after, fileIndent, beforeIndent),
            tier: "block_anchor",
          }
        }
      } else if (anchors.length > 1) {
        return {
          ambiguous: true,
          reason: "The target block anchors matched multiple locations. Include more surrounding context.",
          lines: anchors.slice(0, 10).map((idx) => idx + 1),
        }
      }
    }
  }

  // Diagnostic hint when the model copied read_file line-number / Hashline prefixes into 'before'
  if (/^[ \t]*\d+(?::[0-9a-f]{2})?\| /m.test(before)) {
    const stripped = before.replace(/^[ \t]*\d+(?::[0-9a-f]{2})?\| ?/gm, "")
    if (stripped !== before && text.includes(stripped)) {
      return {
        ambiguous: true,
        reason: "Your 'before' text included read_file line prefixes (for example '12:a3| '). Strip the prefixes and pass raw file text.",
        lines: [],
      }
    }
  }

  return null
}

function applySingleEdit(text, raw, bytes, before, after, limit) {
  if (
    !validText(before) ||
    !validText(after) ||
    !before ||
    Buffer.byteLength(before) > limit ||
    Buffer.byteLength(after) > limit
  )
    throw problem("EDIT_INVALID", { reason: "Edit fragments must be valid non-empty UTF-8 text." })
  before = before.replaceAll("\r\n", "\n")
  after = after.replaceAll("\r\n", "\n")
  const match = findTieredMatch(text, before, after)
  if (!match) {
    throw problem("EDIT_INVALID", {
      reason: "The target text was not found in the file.",
      closest: findClosestLines(text, before),
    })
  }
  if (match.ambiguous) {
    throw problem("EDIT_INVALID", {
      reason: match.reason,
      lines: match.lines,
    })
  }
  const at = match.at
  const matchedBefore = text.slice(at, at + match.length)
  after = match.after
  // Preserve EOF even if an editor or model silently trimmed the last newline.
  if (at + matchedBefore.length === text.length) {
    if (
      text.endsWith("\n") &&
      !after.endsWith("\n") &&
      (after || !text.slice(0, at).endsWith("\n"))
    )
      after += "\n"
    if (!text.endsWith("\n")) after = after.replace(/\n+$/, "")
  }
  const result = text.slice(0, at) + after + text.slice(at + matchedBefore.length)
  if (result === text || result.endsWith("\n") !== text.endsWith("\n"))
    throw problem("EDIT_INVALID", { reason: "The edit produced no change." })
  // Preserve mixed line endings outside the selected passage byte-for-byte.
  const first = text.slice(0, at).split("\n").length - 1
  const lineBreaks = matchedBefore.split("\n").length - 1
  const endings = raw.match(/\r?\n/g) ?? []
  const prefix = at + endings.slice(0, first).filter((e) => e === "\r\n").length
  const previous = endings.slice(first, first + lineBreaks)
  const suffix = prefix + matchedBefore.length + previous.filter((e) => e === "\r\n").length
  const defaultEol = endings[first] ?? endings.at(-1) ?? "\n"
  let i = 0
  const inserted = after.replaceAll("\n", () => previous[i++] ?? defaultEol)
  const updatedRaw = raw.slice(0, prefix) + inserted + raw.slice(suffix)
  const updated = Buffer.from(updatedRaw, "utf8")
  const next = bytes.subarray(0, 3).equals(bom) ? Buffer.concat([bom, updated]) : updated
  if (next.length > limit) throw problem("FILE_TOO_LARGE")
  if (decode(next).replaceAll("\r\n", "\n") !== result) throw problem("EDIT_INVALID")
  return {
    before: matchedBefore,
    after,
    startLine: first + 1,
    next,
    nextText: result,
    nextRaw: updatedRaw,
    matchTier: match.tier,
  }
}

function replacement(snapshot, before, after) {
  return applySingleEdit(snapshot.text, snapshot.raw, snapshot.bytes, before, after, maxBytes)
}

export function createFileAccess(
  resolveFile,
  access,
  { resolveCreateFile, resolveCreateDirectory, onMutate } = {},
) {
  const active = (signal) => (signal ? AbortSignal.any([signal, access]) : access)

  async function snapshot(relative, signal, limit = maxBytes) {
    const target = await resolveFile(relative, signal)
    const { path, stat } = target
    if (stat.size > limit) throw problem("FILE_TOO_LARGE")
    try {
      checkParents(target)
      const file = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
      )
      try {
        check(await file.stat(statOptions), stat)
        checkParents(target)
        signal.throwIfAborted()
        const buffer = Buffer.alloc(Number(stat.size) + 1)
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
        if (BigInt(bytesRead) !== stat.size) throw problem("FILE_CHANGED")
        check(await file.stat(statOptions), stat)
        const bytes = buffer.subarray(0, bytesRead)
        const current = await resolveFile(relative, signal)
        const revision = hash(target, bytes)
        if (revision !== hash(current, bytes)) throw problem("FILE_CHANGED")
        const raw = decode(bytes)
        const hasBom = bytes.subarray(0, 3).equals(bom)
        return {
          ...target,
          bytes,
          revision,
          hasBom,
          text: raw.replaceAll("\r\n", "\n"),
          raw,
        }
      } finally {
        await file.close()
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error.code?.startsWith("FILE_") || error.code?.startsWith("WORKSPACE_")) throw error
      throw problem("FILE_DENIED")
    }
  }

  async function replace(relative, revision, bytes, signal, limit = maxBytes) {
    const current = await snapshot(relative, signal, limit)
    if (current.revision !== revision) throw problem("FILE_CHANGED")
    const { path, stat } = current
    if (!(stat.mode & 0o222n) || stat.mode & 0o7000n) throw problem("FILE_DENIED")
    const lock = fileId(stat)
    if (locks.has(lock)) throw problem("FILE_BUSY")
    locks.add(lock)
    const temporary = join(dirname(path), ".mistl-" + randomUUID() + ".tmp")
    let staged
    try {
      checkParents(current)
      signal.throwIfAborted()
      const file = await open(temporary, "wx", 0o600)
      try {
        staged = await file.stat(statOptions)
        checkParents(current)
        if (!windows && (stat.uid !== staged.uid || stat.gid !== staged.gid))
          throw problem("FILE_DENIED")
        signal.throwIfAborted()
        await file.writeFile(bytes)
        if (!windows) await file.chmod(Number(stat.mode & 0o777n))
        await file.sync()
      } finally {
        await file.close()
      }
      // Bind the fully flushed temp file to the exact bytes shown in review.
      // Reopen after close because Windows can finalize timestamps on close.
      const verify = await open(
        temporary,
        constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
      )
      try {
        const pending = await verify.stat(statOptions)
        if (
          fileId(pending) !== fileId(staged) ||
          !pending.isFile() ||
          pending.nlink !== 1n ||
          pending.size !== BigInt(bytes.length)
        )
          throw problem("FILE_CHANGED")
        const copy = Buffer.alloc(bytes.length)
        const { bytesRead } = await verify.read(copy, 0, copy.length, 0)
        if (bytesRead !== bytes.length || !bytes.equals(copy)) throw problem("FILE_CHANGED")
        staged = pending
      } finally {
        await verify.close()
      }
      const fresh = await snapshot(relative, signal, limit)
      if (fresh.revision !== revision) throw problem("FILE_CHANGED")
      checkParents(current)
      check(lstatSync(temporary, statOptions), staged)
      check(lstatSync(path, statOptions), stat)
      signal.throwIfAborted()
      renameSync(temporary, path)
      const committed = staged
      staged = null
      onMutate?.()
      // The rename committed. A concurrent removal must invalidate undo,
      // never report that the already completed change failed.
      try {
        const installed = lstatSync(path, statOptions)
        if (installed.dev !== committed.dev || installed.ino !== committed.ino) return null
        return hash({ ...current, stat: installed }, bytes)
      } catch {
        return null
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error.code?.startsWith("FILE_") || error.code?.startsWith("WORKSPACE_")) throw error
      throw problem("WRITE_FAILED")
    } finally {
      locks.delete(lock)
      if (staged) {
        try {
          checkParents(current)
          if (fileId(lstatSync(temporary, statOptions)) === fileId(staged)) await unlink(temporary)
        } catch {
          // Never follow a replaced directory to clean up a stale temp file.
        }
      }
    }
  }

  async function read(path, { signal } = {}) {
    const { text, revision } = await snapshot(path, active(signal), maxBytes)
    return { path, text, revision }
  }

  async function readRange(
    path,
    { startLine = 1, endLine = null, maxBytes: cap = defaultRangeBytes, signal } = {},
  ) {
    const sig = active(signal)
    const snap = await snapshot(path, sig, maxAgentReadBytes)
    const lines = snap.text === "" ? [] : snap.text.split("\n")
    // Trailing newline creates a final empty string element; don't double-count an extra phantom line.
    const trailingNewline = snap.text.endsWith("\n")
    const logicalLines = trailingNewline ? lines.slice(0, -1) : lines
    const totalLines = logicalLines.length
    const from = Math.max(1, Number.isSafeInteger(startLine) ? startLine : 1)
    const to =
      endLine !== null && Number.isSafeInteger(endLine)
        ? Math.min(totalLines, Math.max(from, endLine))
        : totalLines
    const byteCap = Math.min(Math.max(1024, cap || defaultRangeBytes), defaultRangeBytes)
    const selected = []
    let usedBytes = 0
    let truncated = false
    let actualEnd = from - 1
    for (let i = from; i <= to; i++) {
      const line = logicalLines[i - 1]
      const lineBytes = Buffer.byteLength(line, "utf8") + 1
      if (selected.length > 0 && usedBytes + lineBytes > byteCap) {
        truncated = true
        break
      }
      if (selected.length === 0 && lineBytes > byteCap) {
        selected.push(line.slice(0, Math.floor(byteCap / 2)))
        usedBytes = Buffer.byteLength(selected[0], "utf8")
        actualEnd = i
        truncated = true
        break
      }
      selected.push(line)
      usedBytes += lineBytes
      actualEnd = i
    }
    if (actualEnd < totalLines) truncated = true
    const eol = snap.raw.includes("\r\n") ? "crlf" : "lf"
    return {
      path,
      revision: snap.revision,
      text: selected.join("\n"),
      startLine: totalLines ? from : 0,
      endLine: totalLines ? Math.max(from, actualEnd) : 0,
      totalLines,
      truncated,
      byteLength: snap.bytes.length,
      eol,
      hasBom: snap.hasBom,
      trailingNewline,
    }
  }

  async function prepare(path, revision, before, after, { signal } = {}) {
    const current = await snapshot(path, active(signal), maxBytes)
    if (revision !== current.revision) throw problem("FILE_CHANGED")
    const edit = replacement(current, before, after)
    let used = false
    return Object.freeze({
      path,
      before: edit.before,
      after: edit.after,
      startLine: edit.startLine,
      async apply({ signal } = {}) {
        if (used) throw problem("FILE_CHANGED")
        used = true
        const next = await replace(path, revision, edit.next, active(signal), maxBytes)
        return {
          async undo({ signal } = {}) {
            await replace(path, next, current.bytes, active(signal), maxBytes)
          },
        }
      },
    })
  }

  async function prepareMultiEdit(
    path,
    revision,
    edits,
    { replaceFile = false, content = null, signal } = {},
  ) {
    const sig = active(signal)
    const current = await snapshot(path, sig, maxAgentWriteBytes)
    if (revision !== current.revision) throw problem("FILE_CHANGED")
    let finalText = current.text
    let finalBytes
    if (replaceFile) {
      if (typeof content !== "string" || !validText(content))
        throw problem("EDIT_INVALID", { reason: "Replacement content must be valid UTF-8 text." })
      const normalized = content.replaceAll("\r\n", "\n")
      if (normalized === current.text)
        throw problem("EDIT_INVALID", { reason: "The new content is identical to the current file." })
      finalText = normalized
      finalBytes = encodePreservingFormat(current, finalText, maxAgentWriteBytes)
    } else {
      if (!Array.isArray(edits) || edits.length === 0 || edits.length > 32)
        throw problem("EDIT_INVALID", { reason: "Provide between 1 and 32 edits." })
      let workingText = current.text
      let workingRaw = current.raw
      let workingBytes = current.bytes
      for (let i = 0; i < edits.length; i++) {
        const item = edits[i]
        if (!item || typeof item !== "object")
          throw problem("EDIT_INVALID", { reason: `Edit ${i + 1} is malformed.` })
        try {
          const step = applySingleEdit(
            workingText,
            workingRaw,
            workingBytes,
            item.before,
            item.after,
            maxAgentWriteBytes,
          )
          workingText = step.nextText
          workingRaw = step.nextRaw
          workingBytes = step.next
        } catch (err) {
          if (err.code === "EDIT_INVALID") {
            throw problem("EDIT_INVALID", {
              editIndex: i,
              ...(err.details || {}),
            })
          }
          throw err
        }
      }
      if (workingText === current.text)
        throw problem("EDIT_INVALID", { reason: "The combined edits produced no change." })
      finalText = workingText
      finalBytes = workingBytes
    }
    const diffHash = contentHash(path + "\0" + revision + "\0" + finalText)
    let used = false
    return Object.freeze({
      kind: "edit_file",
      path,
      revision,
      original: current.text,
      updated: finalText,
      diffHash,
      async apply({ signal } = {}) {
        if (used) throw problem("FILE_CHANGED")
        used = true
        const nextRevision = await replace(
          path,
          revision,
          finalBytes,
          active(signal),
          maxAgentWriteBytes,
        )
        return {
          path,
          kind: "edit_file",
          previousRevision: revision,
          nextRevision,
          async undo({ signal, expectedRevision } = {}) {
            const rev = expectedRevision || nextRevision
            if (!rev) throw problem("FILE_CHANGED")
            return await replace(path, rev, current.bytes, active(signal), maxAgentWriteBytes)
          },
        }
      },
    })
  }

  async function prepareCreateFile(path, content, { signal } = {}) {
    if (!resolveCreateFile) throw problem("FILE_DENIED")
    const sig = active(signal)
    if (typeof content !== "string" || !validText(content))
      throw problem("EDIT_INVALID", { reason: "File content must be valid UTF-8 text." })
    const normalized = content.replaceAll("\r\n", "\n")
    const bytes = Buffer.from(normalized, "utf8")
    if (bytes.length > maxAgentWriteBytes) throw problem("FILE_TOO_LARGE")
    decode(bytes)
    const target = await resolveCreateFile(path, sig)
    const diffHash = contentHash("create\0" + path + "\0" + normalized)
    let used = false
    return Object.freeze({
      kind: "create_file",
      path,
      revision: "new",
      original: "",
      updated: normalized,
      diffHash,
      async apply({ signal } = {}) {
        if (used) throw problem("FILE_CHANGED")
        used = true
        const applySig = active(signal)
        const freshTarget = await resolveCreateFile(path, applySig)
        const lockKey = "create:" + freshTarget.path
        if (locks.has(lockKey)) throw problem("FILE_BUSY")
        locks.add(lockKey)
        let createdStat
        try {
          checkParents(freshTarget)
          applySig.throwIfAborted()
          const file = await open(freshTarget.path, "wx", 0o644)
          try {
            createdStat = await file.stat(statOptions)
            checkParents(freshTarget)
            applySig.throwIfAborted()
            await file.writeFile(bytes)
            await file.sync()
          } finally {
            await file.close()
          }
          onMutate?.()
          const installed = lstatSync(freshTarget.path, statOptions)
          const nextRevision =
            installed.dev === createdStat.dev && installed.ino === createdStat.ino
              ? hash({ ...freshTarget, stat: installed }, bytes)
              : null
          return {
            path,
            kind: "create_file",
            previousRevision: null,
            nextRevision,
            async undo({ signal, expectedRevision } = {}) {
              const undoSig = active(signal)
              const rev = expectedRevision || nextRevision
              if (!rev) throw problem("FILE_CHANGED")
              const current = await snapshot(path, undoSig, maxAgentWriteBytes)
              if (current.revision !== rev) throw problem("FILE_CHANGED")
              checkParents(current)
              check(lstatSync(current.path, statOptions), current.stat)
              undoSig.throwIfAborted()
              await unlink(current.path)
              onMutate?.()
              return null
            },
          }
        } catch (error) {
          applySig.throwIfAborted()
          if (error.code === "EEXIST") throw problem("FILE_CHANGED")
          if (error.code?.startsWith("FILE_") || error.code?.startsWith("WORKSPACE_")) throw error
          throw problem("WRITE_FAILED")
        } finally {
          locks.delete(lockKey)
        }
      },
    })
  }

  async function prepareCreateDirectory(path, { signal } = {}) {
    if (!resolveCreateDirectory) throw problem("FILE_DENIED")
    const sig = active(signal)
    const plan = await resolveCreateDirectory(path, sig)
    const diffHash = contentHash("mkdir\0" + path + "\0" + plan.toCreate.join("/"))
    let used = false
    return Object.freeze({
      kind: "create_directory",
      path,
      revision: "mkdir",
      original: "",
      updated: "",
      toCreate: [...plan.toCreate],
      diffHash,
      async apply({ signal } = {}) {
        if (used) throw problem("FILE_CHANGED")
        used = true
        const applySig = active(signal)
        const fresh = await resolveCreateDirectory(path, applySig)
        const created = []
        try {
          checkParents(fresh)
          let cursor = fresh.parentPath
          for (const segment of fresh.toCreate) {
            applySig.throwIfAborted()
            cursor = join(cursor, segment)
            mkdirSync(cursor, { mode: 0o755 })
            const st = lstatSync(cursor, statOptions)
            if (!st.isDirectory() || st.isSymbolicLink()) throw problem("FILE_CHANGED")
            created.push({ path: cursor, id: fileId(st) })
          }
          onMutate?.()
          return {
            path,
            kind: "create_directory",
            createdPaths: fresh.toCreate.map((_, idx) =>
              [fresh.existingPrefix, ...fresh.toCreate.slice(0, idx + 1)].filter(Boolean).join("/"),
            ),
            async undo({ signal } = {}) {
              const undoSig = active(signal)
              undoSig.throwIfAborted()
              checkParents(fresh)
              // Remove newly created directories in reverse order only if unchanged and empty.
              for (let i = created.length - 1; i >= 0; i--) {
                const entry = created[i]
                const st = await lstat(entry.path, statOptions).catch(() => null)
                if (!st || !st.isDirectory() || st.isSymbolicLink() || fileId(st) !== entry.id)
                  throw problem("FILE_CHANGED")
                try {
                  rmdirSync(entry.path)
                } catch {
                  throw problem("FILE_CHANGED")
                }
              }
              onMutate?.()
            },
          }
        } catch (error) {
          applySig.throwIfAborted()
          if (error.code === "EEXIST") throw problem("FILE_CHANGED")
          if (error.code?.startsWith("FILE_") || error.code?.startsWith("WORKSPACE_")) throw error
          throw problem("WRITE_FAILED")
        }
      },
    })
  }

  async function prepareReplaceLines(
    path,
    revision,
    startLine,
    endLine,
    content,
    { signal, startHash, endHash } = {},
  ) {
    const sig = active(signal)
    const current = await snapshot(path, sig, maxAgentWriteBytes)
    if (revision !== current.revision) throw problem("FILE_CHANGED")
    if (typeof content !== "string" || !validText(content))
      throw problem("EDIT_INVALID", { reason: "Replacement content must be valid UTF-8 text." })
    const trailingNewline = current.text.endsWith("\n")
    const rawLines = current.text === "" ? [] : current.text.split("\n")
    const lines = trailingNewline ? rawLines.slice(0, -1) : rawLines
    const total = lines.length
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine))
      throw problem("EDIT_INVALID", { reason: "startLine and endLine must be integers." })
    const isAppendAtEof = startLine === total + 1 && endLine === total + 1
    if (
      startLine < 1 ||
      endLine < startLine ||
      (!isAppendAtEof && (startLine > total || endLine > total))
    )
      throw problem("EDIT_INVALID", {
        reason: `Line range ${startLine}-${endLine} is out of bounds for ${path} (${total} lines).`,
      })
    if (!isAppendAtEof && typeof startHash === "string" && startHash.trim()) {
      const actualStartHash = lineHash(lines[startLine - 1])
      if (actualStartHash !== startHash.trim().toLowerCase()) {
        throw problem("FILE_CHANGED", {
          reason: `Line ${startLine} content hash mismatch (expected ${startHash}, got ${actualStartHash}). Read the latest revision first.`,
        })
      }
    }
    if (!isAppendAtEof && typeof endHash === "string" && endHash.trim()) {
      const actualEndHash = lineHash(lines[endLine - 1])
      if (actualEndHash !== endHash.trim().toLowerCase()) {
        throw problem("FILE_CHANGED", {
          reason: `Line ${endLine} content hash mismatch (expected ${endHash}, got ${actualEndHash}). Read the latest revision first.`,
        })
      }
    }
    const normalizedInsert = content.replaceAll("\r\n", "\n")
    const insertLines =
      normalizedInsert === ""
        ? []
        : normalizedInsert.endsWith("\n")
          ? normalizedInsert.slice(0, -1).split("\n")
          : normalizedInsert.split("\n")
    const nextLines = [
      ...lines.slice(0, startLine - 1),
      ...insertLines,
      ...lines.slice(Math.min(endLine, total)),
    ]
    const finalText =
      nextLines.length === 0
        ? ""
        : nextLines.join("\n") + (trailingNewline || normalizedInsert.endsWith("\n") ? "\n" : "")
    if (finalText === current.text)
      throw problem("EDIT_INVALID", { reason: "The line-range replacement produced no change." })
    const finalBytes = encodePreservingFormat(current, finalText, maxAgentWriteBytes)
    const diffHash = contentHash(path + "\0" + revision + "\0" + finalText)
    let used = false
    return Object.freeze({
      kind: "edit_file",
      path,
      revision,
      original: current.text,
      updated: finalText,
      diffHash,
      async apply({ signal } = {}) {
        if (used) throw problem("FILE_CHANGED")
        used = true
        const nextRevision = await replace(
          path,
          revision,
          finalBytes,
          active(signal),
          maxAgentWriteBytes,
        )
        return {
          path,
          kind: "edit_file",
          previousRevision: revision,
          nextRevision,
          async undo({ signal, expectedRevision } = {}) {
            const rev = expectedRevision || nextRevision
            if (!rev) throw problem("FILE_CHANGED")
            return await replace(path, rev, current.bytes, active(signal), maxAgentWriteBytes)
          },
        }
      },
    })
  }

  async function verifyContent(path, expectedText, expectedRevision = null, { signal } = {}) {
    const sig = active(signal)
    try {
      const fresh = await snapshot(path, sig, maxAgentReadBytes)
      const expectedNormalized = String(expectedText ?? "").replaceAll("\r\n", "\n")
      if (fresh.text !== expectedNormalized) {
        return {
          verified: false,
          revision: fresh.revision,
          byteLength: fresh.bytes.length,
          mismatchReason: "Disk contents do not match the approved proposal.",
        }
      }
      if (expectedRevision && fresh.revision !== expectedRevision) {
        return {
          verified: false,
          revision: fresh.revision,
          byteLength: fresh.bytes.length,
          mismatchReason: "File changed on disk right after writing.",
        }
      }
      return {
        verified: true,
        revision: fresh.revision,
        byteLength: fresh.bytes.length,
      }
    } catch (err) {
      return {
        verified: false,
        revision: null,
        byteLength: 0,
        mismatchReason: err?.message || "Could not re-read file to verify changes.",
      }
    }
  }

  return {
    read,
    readRange,
    prepare,
    prepareMultiEdit,
    prepareReplaceLines,
    prepareCreateFile,
    prepareCreateDirectory,
    verifyContent,
  }
}
