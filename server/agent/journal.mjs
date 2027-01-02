// In-memory operation journal for a workspace session.
// Snapshots and undo callbacks stay strictly outside the workspace directory.
// Supports per-operation, per-file, and whole-task reverse-order undo with
// external-modification conflict protection.
import { randomUUID } from "node:crypto"

const MAX_ENTRIES = 60
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024

export function createJournal() {
  const entries = [] // oldest -> newest
  let totalBytes = 0

  function byteCost(entry) {
    return (
      Buffer.byteLength(entry.original || "", "utf8") +
      Buffer.byteLength(entry.updated || "", "utf8")
    )
  }

  function evictIfNeeded() {
    while (entries.length > MAX_ENTRIES || totalBytes > MAX_SNAPSHOT_BYTES) {
      const oldest = entries.shift()
      if (!oldest) break
      totalBytes -= oldest._bytes
    }
  }

  function record({
    taskId,
    kind,
    path,
    original = "",
    updated = "",
    added = 0,
    removed = 0,
    summary = "",
    createdPaths = [],
    verified = false,
    undo,
  }) {
    const id = randomUUID()
    const entry = {
      id,
      taskId: taskId || null,
      kind, // "edit_file" | "create_file" | "create_directory"
      path,
      original,
      updated,
      added,
      removed,
      summary,
      createdPaths,
      verified: Boolean(verified),
      status: "applied", // "applied" | "reverted" | "conflict"
      conflictReason: "",
      appliedAt: Date.now(),
      revertedAt: null,
      _undo: undo,
      _bytes: 0,
    }
    entry._bytes = byteCost(entry)
    entries.push(entry)
    totalBytes += entry._bytes
    evictIfNeeded()
    return publicView(entry)
  }

  function publicView(entry) {
    return {
      id: entry.id,
      taskId: entry.taskId,
      kind: entry.kind,
      path: entry.path,
      original: entry.original,
      updated: entry.updated,
      added: entry.added,
      removed: entry.removed,
      summary: entry.summary,
      createdPaths: entry.createdPaths,
      verified: entry.verified,
      status: entry.status,
      conflictReason: entry.conflictReason,
      appliedAt: entry.appliedAt,
      revertedAt: entry.revertedAt,
      canUndo: entry.status === "applied" && typeof entry._undo === "function",
    }
  }

  function list({ taskId } = {}) {
    return entries
      .filter((e) => !taskId || e.taskId === taskId)
      .slice()
      .reverse()
      .map(publicView)
  }

  async function undoOne(entry, signal, expectedRevision = null) {
    if (entry.status !== "applied" || typeof entry._undo !== "function") {
      return { id: entry.id, path: entry.path, status: entry.status, ok: false }
    }
    try {
      const nextRevision = await entry._undo({
        signal,
        ...(expectedRevision ? { expectedRevision } : {}),
      })
      entry.status = "reverted"
      entry.revertedAt = Date.now()
      entry._undo = null
      return {
        id: entry.id,
        path: entry.path,
        status: "reverted",
        nextRevision: nextRevision || null,
        ok: true,
      }
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "WORKSPACE_REVOKED") throw err
      entry.status = "conflict"
      entry.conflictReason =
        err?.code === "FILE_CHANGED"
          ? "The file was changed externally and was kept untouched."
          : "Could not restore this change safely."
      return {
        id: entry.id,
        path: entry.path,
        status: "conflict",
        reason: entry.conflictReason,
        ok: false,
      }
    }
  }

  async function undoOperation(opId, { signal } = {}) {
    const idx = entries.findIndex((e) => e.id === opId)
    if (idx < 0) throw Object.assign(new Error("STALE"), { code: "STALE" })
    const target = entries[idx]
    if (target.status !== "applied") throw Object.assign(new Error("STALE"), { code: "STALE" })
    // Ensure no newer still-applied mutation exists on the exact same path.
    const newer = entries
      .slice(idx + 1)
      .find((e) => e.path === target.path && e.status === "applied")
    if (newer) {
      return {
        id: target.id,
        path: target.path,
        status: "conflict",
        reason: "Undo newer edits to this file first.",
        ok: false,
      }
    }
    return undoOne(target, signal)
  }

  async function undoFile(path, { signal } = {}) {
    const applied = entries.filter((e) => e.path === path && e.status === "applied").reverse()
    if (!applied.length) throw Object.assign(new Error("STALE"), { code: "STALE" })
    const results = []
    let chainedRev = null
    for (const entry of applied) {
      const outcome = await undoOne(entry, signal, chainedRev)
      results.push(outcome)
      if (!outcome.ok) break
      chainedRev = outcome.nextRevision || null
    }
    return {
      path,
      reverted: results.filter((r) => r.ok),
      conflicts: results.filter((r) => !r.ok),
    }
  }

  async function undoTask(taskId, { signal } = {}) {
    const applied = entries.filter((e) => e.taskId === taskId && e.status === "applied").reverse()
    if (!applied.length) throw Object.assign(new Error("STALE"), { code: "STALE" })
    const reverted = []
    const conflicts = []
    const chainedByPath = new Map()
    for (const entry of applied) {
      const expectedRev = chainedByPath.get(entry.path) || null
      const outcome = await undoOne(entry, signal, expectedRev)
      if (outcome.ok) {
        reverted.push(outcome)
        if (outcome.nextRevision) chainedByPath.set(entry.path, outcome.nextRevision)
        else chainedByPath.delete(entry.path)
      } else {
        conflicts.push(outcome)
        chainedByPath.delete(entry.path)
      }
    }
    return { taskId, reverted, conflicts }
  }

  function clear() {
    entries.length = 0
    totalBytes = 0
  }

  return {
    record,
    list,
    undoOperation,
    undoFile,
    undoTask,
    clear,
  }
}
