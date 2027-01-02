// Keep every directory walk inside the same workspace capability. No absolute
// user-supplied path is accepted after the root is selected.
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, opendir, realpath } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, join, parse, resolve, sep } from "node:path"
import ignore from "ignore"
import { createFileAccess } from "./files.mjs"

const windows = process.platform === "win32"
const MAX_ENTRIES = 4096
const MAX_DEPTH = 16
const MAX_RULE_BYTES = 64 * 1024
const MAX_ROOT_DEPTH = 64
const MAX_SCAN_MS = 4000
const ruleFiles = [".gitignore", ".mistlignore"]
const skipFolders = new Set([
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "test-results",
  "__pycache__",
  "venv",
  "cache",
  "caches",
  "weights",
  "checkpoints",
  "$recycle.bin",
  "system volume information",
])
const privateName =
  /(?:^|[._ -])(?:credentials?|private[-_ ]?keys?|secrets?|tokens?|sessions?|passwords?|passwds?|cookies?|keychain|keystore|id_(?:rsa|ed25519|ecdsa|dsa)|colab-auth|client[-_ ]?secret|service[-_ ]?account|api[-_ ]?keys?)(?:[._ -]|$)/i
const textFile =
  /(?:\.(?:txt|mdx?|rst|adoc|html?|css|scss|less|vue|svelte|astro|[cm]?[jt]sx?|pyi?|ipynb|rb|php|java|kts?|swift|scala|c|cpp|cc|cs|h|hpp|rs|go|sh|fish|bash|ps1|bat|cmd|sql|r|lua|dart|jsonc?|ya?ml|toml|ini|xml|csv|tsv|graphql|proto|tex|svg)|^(?:readme|license|makefile|dockerfile))$/i
const deviceName = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[\d¹²³]) *(?:\.|$)/i

export const WORKSPACE_INTERNAL = Symbol("mistl.workspace.internal")

function matchesPattern(relative, query) {
  const target = relative.toLowerCase()
  const raw = query.trim().toLowerCase()
  if (!raw) return true
  if (!raw.includes("*") && !raw.includes("?")) {
    return target.includes(raw) || basename(target).includes(raw)
  }
  const escaped = raw
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
  const re = new RegExp("^(?:.*/)?" + escaped + "$", "i")
  return re.test(target) || re.test(basename(target))
}

class WorkspaceError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const invalid = () =>
  new WorkspaceError("WORKSPACE_INVALID", "Choose a local project folder you can access.")
const changed = () =>
  new WorkspaceError("WORKSPACE_CHANGED", "This folder changed or moved. Choose it again.")

function safeName(name) {
  return (
    !!name &&
    name.length <= 255 &&
    name.isWellFormed() &&
    !(windows && /~\d+(?:\.|$)/.test(name)) &&
    !name.startsWith(".") &&
    !/[ .]$|[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/.test(name) &&
    !deviceName.test(name) &&
    !privateName.test(name) &&
    !/\.(?:pem|key|p12|pfx|jks|kdbx|crt|cer|env)(?:\.|$)/i.test(name)
  )
}

// Portable slash-separated relative names only. A true result is an inventory
// candidate, never authorization to open a file.
export function isWorkspaceCandidate(relative, directory = false) {
  if (typeof relative !== "string" || relative.length > 4096) return false
  const names = relative.split("/")
  if (!names.every((name) => safeName(name) && !skipFolders.has(name.toLowerCase()))) return false
  return directory || textFile.test(names.at(-1))
}

function samePath(a, b) {
  return a === b || (windows && a.toLowerCase() === b.toLowerCase())
}

function hostPath(input) {
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    !(windows ? /^[a-z]:[\\/]/i : /^\/(?!\/)/).test(input)
  )
    throw invalid()
  const parts = input
    .slice(windows ? 3 : 1)
    .split(windows ? /[\\/]/ : "/")
    .filter(Boolean)
  if (
    !parts.length ||
    parts.length > MAX_ROOT_DEPTH ||
    !parts.every(safeName) ||
    skipFolders.has(parts.at(-1).toLowerCase()) ||
    parts.some((part) =>
      /^(?:node_modules|bower_components|venv|__pycache__|system volume information|\$recycle\.bin)$/i.test(
        part,
      ),
    )
  )
    throw invalid()
  const root = resolve(input)
  const first = parts[0].toLowerCase()
  if (
    samePath(root, homedir()) ||
    samePath(root, tmpdir()) ||
    (parts.length <= 2 && ["users", "home"].includes(first))
  )
    throw invalid()
  if (windows) {
    if (
      /^(?:windows|program files(?: \(x86\))?|programdata|\$recycle\.bin|system volume information)$/i.test(
        first,
      ) ||
      parts.some((part) => /~\d+(?:\.|$)/.test(part))
    )
      throw invalid()
    if (
      parts.some((part) => /^appdata$/i.test(part)) &&
      !root.toLowerCase().startsWith(tmpdir().toLowerCase() + sep)
    )
      throw invalid()
  } else if (
    [
      "etc",
      "bin",
      "sbin",
      "boot",
      "proc",
      "sys",
      "dev",
      "run",
      "usr",
      "system",
      "library",
      "applications",
    ].includes(first) ||
    (first === "root" && homedir() !== "/root")
  )
    throw invalid()
  return root
}

const metadata = (path) => lstat(path, { bigint: true })
const key = (s) => [s.dev, s.ino, s.birthtimeNs].join("/")
const regular = (s) => s.isFile() && s.nlink === 1n && s.ino !== 0n

async function folderId(path) {
  const stat = await metadata(path)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !stat.ino ||
    !samePath(await realpath(path), path)
  )
    throw changed()
  return key(stat)
}

async function identify(root) {
  const hash = createHash("sha256").update(root)
  const volume = parse(root).root
  let path = volume
  // Check every component, including junctions above the chosen directory.
  for (const part of root.slice(volume.length).split(sep)) {
    path = join(path, part)
    const stat = await metadata(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) throw changed()
    hash.update("\0" + key(stat))
  }
  const id = await folderId(root)
  return { id, identity: hash.update("\0" + id).digest("hex") }
}

// Read only ignore policy. Reject links, changing targets, oversized rules and
// unreadable policy rather than accidentally including files from that subtree.
async function loadPolicy(dir, name, signal) {
  signal.throwIfAborted()
  const path = join(dir.path, name)
  const expected = await metadata(path).catch((e) => {
    if (e.code === "ENOENT") return null
    throw e
  })
  if (!expected) return null
  if (!regular(expected) || expected.size > MAX_RULE_BYTES) throw invalid()
  signal.throwIfAborted()
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
  )
  try {
    const current = await handle.stat({ bigint: true })
    if (
      !regular(current) ||
      key(current) !== key(expected) ||
      current.size !== expected.size ||
      (await folderId(dir.path)) !== dir.id
    )
      throw changed()
    signal.throwIfAborted()
    const bytes = Buffer.alloc(Number(current.size) + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const final = await handle.stat({ bigint: true })
    if (BigInt(bytesRead) !== current.size || final.mtimeNs !== current.mtimeNs || !regular(final))
      throw changed()
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead))
    const lines = text.split("\n")
    if (text.includes("\0") || lines.length > 4096 || lines.some((line) => line.length > 1024))
      throw invalid()
    return { prefix: dir.relative.length, rules: ignore({ ignorecase: windows }).add(text) }
  } finally {
    await handle.close()
  }
}

function ignored(scopes, relative) {
  // Deeper rules take precedence within a policy. Neither policy can unhide
  // something protected by the other, or by the built-in path filter.
  return scopes.some((chain) => {
    let blocked = false
    for (const { prefix, rules } of chain) {
      const match = rules.test(relative.slice(prefix))
      if (match.ignored || match.unignored) blocked = match.ignored
    }
    return blocked
  })
}

async function policies(dir, signal) {
  const scopes = []
  for (const [i, name] of ruleFiles.entries()) {
    const local = await loadPolicy(dir, name, signal)
    scopes.push(local ? [...dir.scopes[i], local] : dir.scopes[i])
  }
  return scopes
}

const denied = () => new WorkspaceError("FILE_DENIED", "Choose an available project file.")

// Resolve each component before entering it, including nested ignore policies.
// Keep an identity chain so moving a file to a new parent also invalidates a diff.
async function directory(root, id, relative, signal) {
  if (relative !== "" && !isWorkspaceCandidate(relative, true)) throw denied()
  const parts = relative ? relative.split("/") : []
  if (parts.length > MAX_DEPTH) throw denied()
  let dir = { path: root, relative: "", depth: 0, id, scopes: [[], []] }
  const parents = [{ path: root, id }]
  for (const name of parts) {
    signal.throwIfAborted()
    const scopes = await policies(dir, signal)
    const prefix = dir.relative + name + "/"
    if (ignored(scopes, prefix)) throw denied()
    const path = join(dir.path, name)
    const st = await metadata(path).catch(() => null)
    if (!st || !st.isDirectory() || st.isSymbolicLink() || !st.ino) throw denied()
    const childId = await folderId(path)
    if (!childId.startsWith(id.split("/")[0] + "/")) throw denied()
    parents.push({ path, id: childId })
    dir = { path, relative: prefix, depth: dir.depth + 1, id: childId, scopes }
  }
  return { dir, parents }
}

async function inventory(root, id, signal, start) {
  const result = { files: 0, folders: 0, limited: false }
  const listing = []
  const deadline = performance.now() + MAX_SCAN_MS
  let visited = 0
  let stopped = false
  const pending = [start ?? { path: root, relative: "", depth: 0, id, scopes: [[], []] }]
  while (pending.length && !stopped) {
    signal.throwIfAborted()
    if (performance.now() >= deadline) {
      result.limited = true
      break
    }
    const dir = pending.pop()
    const children = []
    let files = 0
    try {
      if ((await folderId(dir.path)) !== dir.id) throw changed()
      const scopes = await policies(dir, signal)
      signal.throwIfAborted()
      const entries = await opendir(dir.path)
      for await (const item of entries) {
        signal.throwIfAborted()
        if (++visited > MAX_ENTRIES || performance.now() >= deadline) {
          stopped = result.limited = true
          break
        }
        const folder = item.isDirectory()
        const relative = dir.relative + item.name
        if (
          item.isSymbolicLink() ||
          (!folder && !item.isFile()) ||
          !isWorkspaceCandidate(relative, folder) ||
          ignored(scopes, relative + (folder ? "/" : ""))
        )
          continue
        const path = join(dir.path, item.name)
        const stat = await metadata(path).catch(() => null)
        if (!stat) {
          result.limited = true
          continue
        }
        if (stat.isSymbolicLink() || !stat.ino || !id.startsWith(stat.dev + "/")) continue
        if (folder && stat.isDirectory()) {
          if (dir.depth >= MAX_DEPTH) {
            result.limited = true
            continue
          }
          children.push({
            path,
            relative: relative + "/",
            depth: dir.depth + 1,
            id: key(stat),
            scopes,
          })
        } else if (!folder && regular(stat)) files++
        else continue
        if (start) {
          if (listing.length >= 512) {
            stopped = result.limited = true
            break
          }
          listing.push({ name: item.name, path: relative, directory: folder })
        }
      }
      if ((await folderId(dir.path)) !== dir.id) throw changed()
      result.files += files
      result.folders += children.length
      if (!start) pending.push(...children)
    } catch (error) {
      signal.throwIfAborted()
      if (dir.depth === 0 || start) throw error
      result.limited = true
    }
  }
  if (!start) return result
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
  listing.sort(
    (a, b) => Number(b.directory) - Number(a.directory) || byName.compare(a.name, b.name),
  )
  return { entries: listing, limited: result.limited }
}

async function walkTree(root, id, signal, startDir, { maxDepth = MAX_DEPTH } = {}) {
  const entries = []
  const deadline = performance.now() + MAX_SCAN_MS
  let visited = 0
  let limited = false
  const start = startDir ?? { path: root, relative: "", depth: 0, id, scopes: [[], []] }
  const baseDepth = start.depth
  const pending = [start]
  while (pending.length) {
    signal.throwIfAborted()
    if (performance.now() >= deadline) {
      limited = true
      break
    }
    const dir = pending.pop()
    const children = []
    try {
      if ((await folderId(dir.path)) !== dir.id) throw changed()
      const scopes = await policies(dir, signal)
      signal.throwIfAborted()
      const stream = await opendir(dir.path)
      for await (const item of stream) {
        signal.throwIfAborted()
        if (++visited > MAX_ENTRIES || performance.now() >= deadline) {
          limited = true
          break
        }
        const folder = item.isDirectory()
        const relative = dir.relative + item.name
        if (
          item.isSymbolicLink() ||
          (!folder && !item.isFile()) ||
          !isWorkspaceCandidate(relative, folder) ||
          ignored(scopes, relative + (folder ? "/" : ""))
        )
          continue
        const fullPath = join(dir.path, item.name)
        const stat = await metadata(fullPath).catch(() => null)
        if (!stat) {
          limited = true
          continue
        }
        if (stat.isSymbolicLink() || !stat.ino || !id.startsWith(stat.dev + "/")) continue
        if (folder && stat.isDirectory()) {
          entries.push({
            name: item.name,
            path: relative,
            directory: true,
            depth: dir.depth - baseDepth + 1,
          })
          if (dir.depth < MAX_DEPTH && dir.depth - baseDepth + 1 < maxDepth) {
            children.push({
              path: fullPath,
              relative: relative + "/",
              depth: dir.depth + 1,
              id: key(stat),
              scopes,
            })
          }
        } else if (!folder && regular(stat)) {
          entries.push({
            name: item.name,
            path: relative,
            directory: false,
            size: Number(stat.size),
            depth: dir.depth - baseDepth + 1,
          })
        }
      }
      if ((await folderId(dir.path)) !== dir.id) throw changed()
      pending.push(...children)
    } catch (error) {
      signal.throwIfAborted()
      if (dir.depth === baseDepth) throw error
      limited = true
    }
  }
  const byPath = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
  entries.sort(
    (a, b) =>
      a.depth - b.depth ||
      Number(b.directory) - Number(a.directory) ||
      byPath.compare(a.path, b.path),
  )
  return { entries, limited }
}

export async function openWorkspace(absoluteHostPath) {
  const root = hostPath(absoluteHostPath)
  const { id, identity } = await identify(root).catch(() => {
    throw invalid()
  })
  const access = new AbortController()
  let busy = false
  let indexCache = new Map()
  const invalidateCache = () => {
    indexCache.clear()
  }
  function revoke() {
    invalidateCache()
    access.abort(
      new WorkspaceError("WORKSPACE_REVOKED", "Folder access ended. Choose a folder again."),
    )
  }
  async function verify() {
    if ((await identify(root).catch(() => null))?.identity !== identity) {
      revoke()
      throw changed()
    }
  }
  async function inspect({ signal } = {}) {
    const active = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    active.throwIfAborted()
    if (busy) throw new WorkspaceError("WORKSPACE_BUSY", "This folder is already being checked.")
    busy = true
    try {
      await verify()
      const result = await inventory(root, id, active)
      await verify()
      active.throwIfAborted()
      return result
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "WORKSPACE_CHANGED") throw error
      active.throwIfAborted()
      throw invalid()
    } finally {
      busy = false
    }
  }
  async function list(relative = "", { signal } = {}) {
    const active = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    active.throwIfAborted()
    await verify()
    try {
      const { dir } = await directory(root, id, relative, active)
      const entries = await inventory(root, id, active, dir)
      await verify()
      active.throwIfAborted()
      return entries
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "WORKSPACE_CHANGED") throw error
      active.throwIfAborted()
      throw denied()
    }
  }

  async function ensureIndex(relative, depth, signal) {
    const cacheKey = relative + "\0" + depth
    const cached = indexCache.get(cacheKey)
    if (cached && Date.now() - cached.at < 15_000) {
      indexCache.delete(cacheKey)
      indexCache.set(cacheKey, cached)
      await verify()
      return cached.value
    }
    const { dir } = await directory(root, id, relative, signal)
    const walked = await walkTree(root, id, signal, dir, { maxDepth: depth })
    await verify()
    signal.throwIfAborted()
    if (indexCache.has(cacheKey)) indexCache.delete(cacheKey)
    indexCache.set(cacheKey, { at: Date.now(), value: walked })
    while (indexCache.size > 16) {
      const oldestKey = indexCache.keys().next().value
      if (oldestKey === undefined) break
      indexCache.delete(oldestKey)
    }
    return walked
  }

  async function listTree({ path: relative = "", depth = 2, limit = 120, offset = 0, signal } = {}) {
    const active = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    active.throwIfAborted()
    await verify()
    const cleanDepth = Math.min(6, Math.max(1, Number.isSafeInteger(depth) ? depth : 2))
    const cleanLimit = Math.min(250, Math.max(1, Number.isSafeInteger(limit) ? limit : 120))
    const cleanOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0)
    try {
      const { entries, limited } = await ensureIndex(relative, cleanDepth, active)
      const page = entries.slice(cleanOffset, cleanOffset + cleanLimit).map((item) => ({
        name: item.name,
        path: item.path,
        directory: item.directory,
        ...(item.size !== undefined ? { size: item.size } : {}),
      }))
      return {
        entries: page,
        total: entries.length,
        truncated: cleanOffset + page.length < entries.length,
        limited,
      }
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "WORKSPACE_CHANGED") throw error
      active.throwIfAborted()
      throw denied()
    }
  }

  async function searchFiles({
    query = "",
    path: relative = "",
    limit = 80,
    offset = 0,
    signal,
  } = {}) {
    const active = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    active.throwIfAborted()
    await verify()
    const cleanLimit = Math.min(200, Math.max(1, Number.isSafeInteger(limit) ? limit : 80))
    const cleanOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0)
    try {
      const { entries, limited } = await ensureIndex(relative, MAX_DEPTH, active)
      const matched = entries.filter(
        (entry) => !entry.directory && matchesPattern(entry.path, String(query || "")),
      )
      const files = matched.slice(cleanOffset, cleanOffset + cleanLimit).map((entry) => ({
        path: entry.path,
        size: entry.size,
      }))
      return {
        files,
        total: matched.length,
        truncated: cleanOffset + files.length < matched.length,
        limited,
        ...(matched.length === 0
          ? { hint: "No filenames matched. Use search_content to search text inside files." }
          : {}),
      }
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "WORKSPACE_CHANGED") throw error
      active.throwIfAborted()
      throw denied()
    }
  }

  async function searchContent({
    query,
    path: relative = "",
    caseSensitive = false,
    limit = 50,
    maxMatchesPerFile = 5,
    signal,
  } = {}) {
    const active = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    active.throwIfAborted()
    if (typeof query !== "string" || !query.trim() || query.length > 512)
      throw new WorkspaceError("INVALID_QUERY", "Provide a non-empty search query up to 512 chars.")
    await verify()
    const cleanLimit = Math.min(100, Math.max(1, Number.isSafeInteger(limit) ? limit : 50))
    const perFile = Math.min(20, Math.max(1, Number.isSafeInteger(maxMatchesPerFile) ? maxMatchesPerFile : 5))
    const needle = caseSensitive ? query : query.toLowerCase()
    let files = []
    let limited = false
    if (relative) {
      // Allow searching directly inside a single authorized file path as well as a subdirectory.
      const singleFile = await resolveFile(relative, active).catch(() => null)
      if (singleFile) {
        if (Number(singleFile.stat.size) <= 256 * 1024) {
          files = [{ path: relative, size: Number(singleFile.stat.size) }]
        }
      } else {
        const indexed = await ensureIndex(relative, MAX_DEPTH, active)
        limited = indexed.limited
        files = indexed.entries.filter((e) => !e.directory && (e.size ?? 0) <= 256 * 1024)
      }
    } else {
      const indexed = await ensureIndex("", MAX_DEPTH, active)
      limited = indexed.limited
      files = indexed.entries.filter((e) => !e.directory && (e.size ?? 0) <= 256 * 1024)
    }
    const matches = []
    let filesSearched = 0
    let truncated = false
    for (const entry of files) {
      active.throwIfAborted()
      if (matches.length >= cleanLimit) {
        truncated = true
        break
      }
      let content
      try {
        content = await filesApi.readRange(entry.path, {
          startLine: 1,
          endLine: 10_000,
          maxBytes: 128 * 1024,
          signal: active,
        })
      } catch {
        continue
      }
      filesSearched++
      const lines = content.text.split("\n")
      let foundInFile = 0
      for (let i = 0; i < lines.length; i++) {
        const hay = caseSensitive ? lines[i] : lines[i].toLowerCase()
        const col = hay.indexOf(needle)
        if (col < 0) continue
        matches.push({
          path: entry.path,
          line: i + 1,
          column: col + 1,
          snippet: lines[i].trim().slice(0, 220),
        })
        foundInFile++
        if (matches.length >= cleanLimit) {
          truncated = true
          break
        }
        if (foundInFile >= perFile) break
      }
    }
    return {
      matches,
      totalMatches: matches.length,
      filesSearched,
      truncated,
      limited,
    }
  }

  async function resolveFile(relative, signal) {
    signal.throwIfAborted()
    if (!isWorkspaceCandidate(relative)) throw denied()
    await verify()
    try {
      const index = relative.lastIndexOf("/")
      const parent = index < 0 ? "" : relative.slice(0, index)
      const { dir, parents } = await directory(root, id, parent, signal)
      if (ignored(await policies(dir, signal), relative)) throw denied()
      const path = join(dir.path, relative.slice(index + 1))
      const stat = await metadata(path)
      if (!regular(stat) || !id.startsWith(stat.dev + "/") || !samePath(await realpath(path), path))
        throw denied()
      await verify()
      signal.throwIfAborted()
      return { path, stat, parents }
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "WORKSPACE_CHANGED") throw error
      signal.throwIfAborted()
      throw denied()
    }
  }

  async function resolveCreateFile(relative, signal) {
    signal.throwIfAborted()
    if (!isWorkspaceCandidate(relative, false)) throw denied()
    await verify()
    const index = relative.lastIndexOf("/")
    const parent = index < 0 ? "" : relative.slice(0, index)
    const fileName = relative.slice(index + 1)
    const { dir, parents } = await directory(root, id, parent, signal)
    const scopes = await policies(dir, signal)
    if (ignored(scopes, relative)) throw denied()
    const targetPath = join(dir.path, fileName)
    const existing = await metadata(targetPath).catch((err) => {
      if (err.code === "ENOENT") return null
      throw err
    })
    if (existing) throw new WorkspaceError("FILE_EXISTS", "This file already exists.")
    await verify()
    signal.throwIfAborted()
    return { path: targetPath, parents }
  }

  async function resolveCreateDirectory(relative, signal) {
    signal.throwIfAborted()
    if (!relative || !isWorkspaceCandidate(relative, true)) throw denied()
    await verify()
    const parts = relative.split("/")
    if (parts.length > MAX_DEPTH) throw denied()
    let dir = { path: root, relative: "", depth: 0, id, scopes: [[], []] }
    const parents = [{ path: root, id }]
    let splitAt = parts.length
    for (let i = 0; i < parts.length; i++) {
      signal.throwIfAborted()
      const name = parts[i]
      const scopes = await policies(dir, signal)
      const prefix = dir.relative + name + "/"
      if (ignored(scopes, prefix)) throw denied()
      const childPath = join(dir.path, name)
      const st = await metadata(childPath).catch((err) => {
        if (err.code === "ENOENT") return null
        throw err
      })
      if (!st) {
        // Also ensure remaining planned nested segments are not ignored by current scopes.
        let planned = prefix
        for (let j = i + 1; j < parts.length; j++) {
          planned += parts[j] + "/"
          if (ignored(scopes, planned)) throw denied()
        }
        splitAt = i
        break
      }
      if (!st.isDirectory() || st.isSymbolicLink() || !st.ino) throw denied()
      const childId = await folderId(childPath)
      if (!childId.startsWith(id.split("/")[0] + "/")) throw denied()
      parents.push({ path: childPath, id: childId })
      dir = { path: childPath, relative: prefix, depth: dir.depth + 1, id: childId, scopes }
    }
    const toCreate = parts.slice(splitAt)
    if (!toCreate.length) throw new WorkspaceError("DIR_EXISTS", "Directory already exists.")
    await verify()
    signal.throwIfAborted()
    return {
      parentPath: dir.path,
      existingPrefix: parts.slice(0, splitAt).join("/"),
      parents,
      toCreate,
    }
  }

  const filesApi = createFileAccess(resolveFile, access.signal, {
    resolveCreateFile,
    resolveCreateDirectory,
    onMutate: invalidateCache,
  })

  async function buildWorkspaceMap({ maxFiles = 50, maxChars = 1800, signal } = {}) {
    const sig = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    const tree = await listTree({ path: "", depth: 3, limit: Math.max(maxFiles, 120), signal: sig })
    const files = (tree.entries || []).filter((e) => !e.directory)
    const lines = []
    const deadline = performance.now() + 250
    let usedChars = 0

    for (const file of files.slice(0, maxFiles)) {
      if (usedChars >= maxChars) break
      let detail = ""
      if (file.size <= 32 * 1024 && performance.now() < deadline) {
        try {
          const snap = await filesApi.readRange(file.path, {
            startLine: 1,
            endLine: 400,
            maxBytes: 32 * 1024,
            signal: sig,
          })
          const count = snap.totalLines || 0
          const hints = []
          const ext = file.name.toLowerCase()
          if (/\.(?:[cm]?[jt]sx?|mjs)$/.test(ext)) {
            const syms = []
            for (const m of snap.text.matchAll(
              /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]{1,40})/gm,
            )) {
              if (!syms.includes(m[1])) syms.push(m[1])
              if (syms.length >= 6) break
            }
            if (syms.length) hints.push(`symbols: ${syms.join(", ")}`)
          } else if (/\.py$/.test(ext)) {
            const syms = []
            for (const m of snap.text.matchAll(/^(?:def|class)\s+([A-Za-z_][\w]{1,40})/gm)) {
              if (!syms.includes(m[1])) syms.push(m[1])
              if (syms.length >= 6) break
            }
            if (syms.length) hints.push(`defs: ${syms.join(", ")}`)
          } else if (/\.html?$/.test(ext)) {
            const title = snap.text.match(/<title[^>]*>([^<]{1,48})<\/title>/i)?.[1]?.trim()
            if (title) hints.push(`title: ${title}`)
          } else if (ext === "package.json") {
            try {
              const pkg = JSON.parse(snap.text)
              const scripts = pkg?.scripts ? Object.keys(pkg.scripts).slice(0, 6) : []
              if (scripts.length) hints.push(`scripts: ${scripts.join(", ")}`)
              if (pkg?.scripts?.test) hints.push(`test: ${String(pkg.scripts.test).slice(0, 48)}`)
            } catch {
              // ignore invalid json
            }
          } else if (/(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i.test(file.path)) {
            hints.push("test file")
          }
          detail = ` (${count} lines)${hints.length ? ` — ${hints.join("; ")}` : ""}`
        } catch {
          // Skip unreadable or protected files cleanly.
        }
      }
      const line = `${file.path}${detail}`
      if (usedChars + line.length + 1 > maxChars && lines.length > 0) break
      lines.push(line)
      usedChars += line.length + 1
    }

    const more = files.length > lines.length ? `\n... (${files.length - lines.length} more files)` : ""
    return {
      text: lines.join("\n") + more,
      files: files.map((f) => f.path),
      totalFiles: files.length,
    }
  }

  async function readProjectInstructions({ signal, maxChars = 4000 } = {}) {
    const sig = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
      try {
        const snap = await filesApi.readRange(candidate, {
          startLine: 1,
          endLine: 200,
          maxBytes: maxChars * 2,
          signal: sig,
        })
        const text = String(snap?.text || "").trim()
        if (text) {
          return {
            file: candidate,
            text: text.length > maxChars ? text.slice(0, maxChars) + "\n... [truncated]" : text,
          }
        }
      } catch {
        // File missing or ignored — continue to next candidate.
      }
    }
    return null
  }

  async function outlineFile(path, { signal } = {}) {
    const sig = signal ? AbortSignal.any([signal, access.signal]) : access.signal
    const snap = await filesApi.readRange(path, {
      startLine: 1,
      endLine: 1500,
      maxBytes: 256 * 1024,
      signal: sig,
    })
    const text = String(snap?.text || "")
    const lines = text.split("\n")
    const ext = String(path).toLowerCase()
    const symbols = []
    const push = (line, kind, name) => {
      if (symbols.length >= 120) return
      const clean = String(name || "").trim().slice(0, 80)
      if (!clean) return
      symbols.push({ line, kind, name: clean })
    }

    if (ext.endsWith(".json")) {
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of Object.keys(parsed).slice(0, 120)) {
            const idx = lines.findIndex((l) => l.includes(`"${key}"`))
            push(idx >= 0 ? idx + 1 : 1, "key", key)
          }
        }
      } catch {
        // Fall through to regex scan for JSON with comments/trailing commas.
        for (let i = 0; i < lines.length && symbols.length < 120; i++) {
          const m = lines[i].match(/^  "([^"]{1,60})"\s*:/)
          if (m) push(i + 1, "key", m[1])
        }
      }
    } else if (/\.html?$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const line = lines[i]
        const h = line.match(/<(h[1-6])\b[^>]*>([^<]{1,80})<\/\1>/i)
        if (h) push(i + 1, h[1].toLowerCase(), h[2])
        const idm = line.match(/<([a-z][a-z0-9-]*)\b[^>]*\bid=["']([^"']{1,60})["']/i)
        if (idm) push(i + 1, `#${idm[2]}`, `<${idm[1]}>`)
        const fn = line.match(/\b(?:async\s+)?function\s+([A-Za-z_$][\w$]{0,60})\s*\(/)
        if (fn) push(i + 1, "function", fn[1])
      }
    } else if (/\.css$|\.scss$|\.less$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const line = lines[i].trim()
        if (!line || line.startsWith("/*") || line.startsWith("*")) continue
        const sel = line.match(/^([.#@:a-zA-Z0-9_-][^{};]{0,78})\s*\{/)
        if (sel && !sel[1].includes(": ")) push(i + 1, "selector", sel[1].trim())
      }
    } else if (/\.py$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const m = lines[i].match(/^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][\w]{0,60})/)
        if (m) push(i + 1, m[2], m[3])
      }
    } else if (/\.go$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const fn = lines[i].match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]{0,60})\s*\(/)
        if (fn) push(i + 1, "func", fn[1])
        const tp = lines[i].match(/^type\s+([A-Za-z_][\w]{0,60})\s+(?:struct|interface)\b/)
        if (tp) push(i + 1, "type", tp[1])
      }
    } else if (/\.rs$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const m = lines[i].match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|impl)\s+([A-Za-z_][\w]{0,60})/)
        if (m) push(i + 1, m[1], m[2])
      }
    } else if (/\.md$|\.mdx$/.test(ext)) {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const m = lines[i].match(/^(#{1,6})\s+(.{1,80})$/)
        if (m) push(i + 1, `h${m[1].length}`, m[2])
      }
    } else {
      for (let i = 0; i < lines.length && symbols.length < 120; i++) {
        const line = lines[i]
        const m = line.match(
          /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][\w$]{0,60})/,
        )
        if (m) {
          push(i + 1, m[1] ? `export ${m[2]}` : m[2], m[3])
          continue
        }
        const c = line.match(
          /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]{0,60})\s*=/,
        )
        if (c) push(i + 1, "export const", c[1])
      }
    }

    return {
      path: snap.path,
      revision: snap.revision,
      totalLines: snap.totalLines,
      symbols,
      truncated: symbols.length >= 120,
    }
  }

  return Object.freeze({
    name: basename(root),
    identity,
    inspect,
    revoke,
    list,
    listTree,
    searchFiles,
    searchContent,
    buildWorkspaceMap,
    readProjectInstructions,
    outlineFile,
    invalidateCache,
    [WORKSPACE_INTERNAL]: Object.freeze({
      root,
      verify,
      signal: access.signal,
    }),
    ...filesApi,
  })
}
