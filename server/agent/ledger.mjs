// Authoritative per-task execution ledger & false-completion guard.
// The trusted backend ledger — never model prose — is the single source of truth
// for what was read, proposed, approved, applied, verified on disk, failed, or reverted.
import { createHash, randomUUID } from "node:crypto"

export const TASK_OUTCOMES = Object.freeze([
  "completed",
  "partial",
  "awaiting_approval",
  "unable_to_complete",
  "cancelled",
  "reverted",
])

export const CHANGE_STATES = Object.freeze([
  "proposed",
  "approved",
  "applied",
  "verified",
  "rejected",
  "failed",
  "reverted",
  "conflict",
])

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bhf_[A-Za-z0-9]{10,}\b/g,
  /\bgh[pors]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?[^\s"',;]{8,}["']?/gi,
]

export function sanitizeDiagnosticText(text, maxLen = 600) {
  if (typeof text !== "string") return ""
  let out = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
  for (const rx of SECRET_PATTERNS) {
    out = out.replace(rx, "[redacted]")
  }
  if (out.length > maxLen) {
    out = out.slice(0, maxLen) + "… [truncated]"
  }
  return out
}

export function sanitizeArgs(args) {
  if (!args || typeof args !== "object") return {}
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    if (k === "content" || k === "after" || k === "before") {
      const s = typeof v === "string" ? v : ""
      out[k] = `[${s.length} chars, ${s ? s.split("\n").length : 0} lines]`
    } else if (k === "edits" && Array.isArray(v)) {
      out[k] = `[${v.length} edit${v.length === 1 ? "" : "s"}]`
    } else if (typeof v === "string") {
      out[k] = sanitizeDiagnosticText(v, 200)
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v
    }
  }
  return out
}

export function computeIdempotencyKey(action, workspaceIdentity, keyData) {
  return createHash("sha256")
    .update(JSON.stringify([action, workspaceIdentity || "", keyData]))
    .digest("hex")
    .slice(0, 32)
}

export function createExecutionLedger({ taskId, workspaceIdentity }) {
  const entries = []
  const byId = new Map()
  const completedWriteKeys = new Map() // idempotencyKey -> opId

  function startOperation({
    opId = randomUUID(),
    action,
    validatedArgs = {},
    filePath = null,
    fileRevision = null,
    authState = "auto_allowed", // "auto_allowed" | "awaiting" | "approved" | "denied" | "policy_blocked"
    retryState = null,
    idempotencyKey = null,
  }) {
    const entry = {
      taskId,
      opId,
      action,
      filePath,
      validatedArgs: sanitizeArgs(validatedArgs),
      workspaceIdentity,
      fileRevision,
      authState,
      execState: "started", // "started" | "applied" | "failed" | "skipped_duplicate" | "denied" | "reverted"
      verifyState: "not_applicable", // "not_applicable" | "pending" | "verified" | "mismatch"
      resultSummary: "",
      failureCategory: null,
      failureReason: "",
      retryState,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: 0,
      tokenUsage: null,
      undoAvailable: false,
      idempotencyKey,
    }
    entries.push(entry)
    byId.set(opId, entry)
    if (entries.length > 200) {
      const removed = entries.shift()
      if (removed) byId.delete(removed.opId)
    }
    return entry
  }

  function finishOperation(opId, patch = {}) {
    const entry = byId.get(opId)
    if (!entry) return null
    Object.assign(entry, patch)
    entry.finishedAt = Date.now()
    entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt)
    if (typeof entry.resultSummary === "string") {
      entry.resultSummary = sanitizeDiagnosticText(entry.resultSummary, 300)
    }
    if (typeof entry.failureReason === "string") {
      entry.failureReason = sanitizeDiagnosticText(entry.failureReason, 300)
    }
    if (
      entry.idempotencyKey &&
      entry.execState === "applied" &&
      entry.verifyState === "verified"
    ) {
      completedWriteKeys.set(entry.idempotencyKey, entry.opId)
    }
    return entry
  }

  function markReverted(filePath) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (e.filePath === filePath && e.execState === "applied") {
        e.execState = "reverted"
        e.undoAvailable = false
        if (e.idempotencyKey) completedWriteKeys.delete(e.idempotencyKey)
      }
    }
  }

  function hasCompletedWrite(idempotencyKey) {
    return Boolean(idempotencyKey && completedWriteKeys.has(idempotencyKey))
  }

  function summary() {
    const filesRead = new Set()
    const filesProposed = new Set()
    const filesVerified = new Set()
    const filesFailed = new Set()
    const filesRejected = new Set()
    const filesReverted = new Set()
    let commandsRun = 0
    let commandsPassed = 0
    let commandsFailed = 0
    let lastCommandPassed = null
    let sourcesRetrieved = 0
    let invalidAttempts = 0
    let recoveryAttempts = 0

    for (const e of entries) {
      if (e.action === "read_file" && e.execState === "applied" && e.filePath) {
        filesRead.add(e.filePath)
      }
      if (["edit_file", "replace_lines", "create_file", "create_directory"].includes(e.action)) {
        if (e.filePath) filesProposed.add(e.filePath)
        if (e.execState === "applied" && e.verifyState === "verified" && e.filePath) {
          filesVerified.add(e.filePath)
          filesFailed.delete(e.filePath)
        } else if (e.execState === "reverted" && e.filePath) {
          filesReverted.add(e.filePath)
          filesVerified.delete(e.filePath)
        } else if (e.authState === "denied" && e.filePath) {
          filesRejected.add(e.filePath)
        } else if (e.execState === "failed" && e.filePath) {
          filesFailed.add(e.filePath)
        }
      }
      if (e.action === "run_command" && e.execState === "applied") {
        commandsRun++
        if (e.verifyState === "verified") {
          commandsPassed++
          lastCommandPassed = true
        } else {
          commandsFailed++
          lastCommandPassed = false
        }
      }
      if ((e.action === "web_search" || e.action === "fetch_page") && e.execState === "applied") {
        sourcesRetrieved++
      }
      if (e.action === "invalid_tool_call") {
        invalidAttempts++
      }
      if (e.retryState && e.retryState.attempt > 0) {
        recoveryAttempts++
      }
    }

    return {
      filesRead: [...filesRead],
      filesProposed: [...filesProposed],
      filesVerified: [...filesVerified],
      filesFailed: [...filesFailed],
      filesRejected: [...filesRejected],
      filesReverted: [...filesReverted],
      commandsRun,
      commandsPassed,
      commandsFailed,
      lastCommandPassed,
      sourcesRetrieved,
      invalidAttempts,
      recoveryAttempts,
      totalOperations: entries.length,
    }
  }

  function snapshot() {
    return entries.map((e) => ({ ...e }))
  }

  return {
    startOperation,
    finishOperation,
    markReverted,
    hasCompletedWrite,
    summary,
    snapshot,
  }
}

// Detect whether the user's goal asked for a workspace modification (vs pure Q&A/explanation).
const STRONG_MODIFY_GOAL_RE =
  /\b(update|edit|change|modify|fix|add|create|build|refactor|redesign|style|beautify|implement|remove|delete|rename|write|replace|dark mode|responsive)\b/i
const MODIFY_GOAL_RE =
  /\b(make|improve|update|edit|change|modify|fix|add|create|build|refactor|redesign|style|beautify|implement|remove|delete|rename|write|replace|dark mode|responsive)\b/i
const READ_ONLY_GOAL_RE =
  /^\s*(what|which|where|how|why|explain|describe|summarize|list|show|find|search|inspect|read|check|tell me)\b/i

// Strip negated / hypothetical clauses before checking whether the model claims it applied changes.
function stripNegatedAndHypothetical(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?\n])\s+/)
    .filter(
      (sentence) =>
        !/\b(did not|didn't|have not|haven't|has not|hasn't|could not|couldn't|unable to|cannot|can't|failed to|no files? (?:were|was|have been)|unchanged|not modified|not updated|not applied|declined|blocked|would need to|you can|here(?:'s| is) how you can|belum\s+(?:diubah|diedit|diperbarui|dibuat|disimpan|diterapkan)|tidak\s+(?:diubah|diedit|berubah|berhasil)|gagal\s+(?:mengubah|mengedit|memperbarui|membuat|menyimpan))\b/i.test(
          sentence,
        ),
    )
    .join(" ")
}

const CLAIMED_WRITE_RE =
  /\b(?:i(?:'ve| have)?\s+(?:successfully\s+)?(?:updated|modified|edited|changed|fixed|created|added|refactored|redesigned|improved|implemented|applied|saved|written|styled|replaced)|(?:changes|edits|updates|modifications)\s+(?:have been|were)\s+(?:applied|saved|made|written)|has been\s+(?:successfully\s+)?(?:updated|modified|edited|fixed|created|saved|refactored|redesigned|styled)|(?:sudah|telah)\s+(?:saya\s+)?(?:ubah|edit|perbarui|buat|simpan|terapkan)|file\s+[^\n.]{1,80}\s+(?:sudah|telah)\s+(?:diubah|diedit|diperbarui|dibuat|disimpan))\b/i

const CLAIMED_VERIFIED_TEST_RE =
  /\b(?:all\s+tests?\s+(?:passed|are passing)|tests?\s+(?:passed|succeeded|run cleanly)|build\s+(?:passed|succeeded)|verified\s+(?:in\s+(?:a\s+)?browser|that\s+(?:everything|all tests?)\s+(?:works?|pass)))\b/i

const CLAIMED_COMMAND_EXEC_RE =
  /\b(?:the\s+command\s+[^\n.]{1,80}\s+(?:has been|was)\s+(?:run|executed)|i(?:'ve| have)?\s+(?:run|executed)\s+(?:the\s+)?(?:command|tests?|script|build|`[^`]+`)|ran\s+(?:the\s+)?(?:command|`[^`]+`|node\s+\S+|npm\s+\S+|pytest|cargo|go\s+test)|executed\s+[^\n.]{1,60}\s+in\s+(?:the\s+)?terminal|output\s+of\s+running\s+|command\s+(?:succeeded|completed\s+with\s+exit\s+code\s+0))\b/i

const FABRICATED_TEST_OUTPUT_RE =
  /\b(?:Tests?\s+passed\s*:\s*\d+|Tests?\s+failed\s*:\s*0|all\s+\d+\s+tests?\s+pass(?:ed)?|Test\s+\d+\s*:\s*PASS|TESTS_OK|exit\s+code\s*[:=]?\s*0)\b/i

const FABRICATED_TOOL_FENCE_RE = /^`{3}\s*(?:tool_output|tool_result)\b/im

const COMMAND_RESULT_FRAMING_RE =
  /\b(?:result\s+is|output|ran|has been run|executed)\b/i

const COMMAND_GOAL_RE =
  /\b(?:run|execute|test|terminal|command|node\s+\S+|npm\s+test|pytest|cargo\s+test|go\s+test)\b/i

/**
 * Authoritatively evaluate whether the agent's proposed final response is truthful
 * against the backend execution ledger. Prevents false task completion.
 */
export function evaluateCompletionTruth({
  goal = "",
  modelText = "",
  ledgerSummary,
  permissionMode = "ask",
}) {
  const positiveText = stripNegatedAndHypothetical(modelText)
  const claimedWrite = CLAIMED_WRITE_RE.test(positiveText)
  const claimedTestsPassed = CLAIMED_VERIFIED_TEST_RE.test(positiveText)
  const rawModelText = String(modelText || "")
  const claimedCommandExec =
    CLAIMED_COMMAND_EXEC_RE.test(positiveText) ||
    FABRICATED_TOOL_FENCE_RE.test(rawModelText) ||
    (FABRICATED_TEST_OUTPUT_RE.test(rawModelText) &&
      (COMMAND_RESULT_FRAMING_RE.test(positiveText) ||
        (COMMAND_GOAL_RE.test(goal) && positiveText.trim().length > 0)))
  const verifiedFiles = ledgerSummary.filesVerified || []
  const failedFiles = ledgerSummary.filesFailed || []
  const rejectedFiles = ledgerSummary.filesRejected || []
  const hadWriteFailures = failedFiles.length > 0 || ledgerSummary.invalidAttempts > 0
  const looksLikeEditGoal =
    permissionMode !== "read_only" &&
    (STRONG_MODIFY_GOAL_RE.test(goal) || (MODIFY_GOAL_RE.test(goal) && !READ_ONLY_GOAL_RE.test(goal)))

  const contradictions = []
  if (claimedWrite && verifiedFiles.length === 0) {
    contradictions.push("claimed_write_without_verified_change")
  }
  if (claimedTestsPassed && (ledgerSummary.commandsPassed || 0) === 0) {
    contradictions.push("claimed_tests_passed_without_execution")
  }
  if (claimedCommandExec && (ledgerSummary.commandsRun || 0) === 0) {
    contradictions.push("claimed_command_without_execution")
  }

  // Case 1: Model claimed it modified files, OR failed edits occurred with zero verified writes.
  if (contradictions.includes("claimed_write_without_verified_change")) {
    const reason =
      rejectedFiles.length > 0
        ? "The proposed changes were declined, so your files were not changed."
        : failedFiles.length > 0 || ledgerSummary.invalidAttempts > 0
          ? "The model couldn't apply a valid change to your files. Your files haven't been changed."
          : "No file changes were actually applied to your workspace. Your files haven't been changed."
    return {
      truthful: false,
      outcome: "unable_to_complete",
      contradictions,
      consumerSummary: reason,
    }
  }

  // Case 2: No files changed despite failed write attempts on an edit request.
  // If the model honestly acknowledged it stopped/failed (no false write claim),
  // preserve its truthful explanation while accurately reporting outcome = "unable_to_complete".
  if (
    verifiedFiles.length === 0 &&
    (failedFiles.length > 0 || (looksLikeEditGoal && ledgerSummary.invalidAttempts >= 2))
  ) {
    const honestAck =
      /\b(stopped|couldn't|could not|unable|failed|modified externally|changed externally|not changed|unchanged|declined|blocked|cannot)\b/i.test(
        modelText,
      )
    const fallback =
      rejectedFiles.length > 0
        ? "No changes were applied because the proposed edit was declined."
        : "I couldn't complete the requested changes. Your files haven't been changed."
    return {
      truthful: honestAck,
      outcome: "unable_to_complete",
      contradictions: honestAck ? [] : ["no_verified_changes_after_failures"],
      consumerSummary: honestAck && modelText.trim() ? modelText.trim() : fallback,
    }
  }

  // Case 3: User declined all proposed writes (no verified writes, explicit rejection).
  if (verifiedFiles.length === 0 && rejectedFiles.length > 0) {
    return {
      truthful: true,
      outcome: "unable_to_complete",
      contradictions: [],
      consumerSummary: "No files were changed because the proposed update was declined.",
    }
  }

  // Case 4: Partial completion — some verified writes succeeded, but other writes or final commands failed.
  const hasUnresolvedCommandFailure =
    (ledgerSummary.commandsFailed || 0) > 0 && ledgerSummary.lastCommandPassed !== true
  if (
    verifiedFiles.length > 0 &&
    (failedFiles.length > 0 || rejectedFiles.length > 0 || hasUnresolvedCommandFailure)
  ) {
    const parts = [
      `Updated ${verifiedFiles.join(", ")} (verified on disk).`,
      failedFiles.length ? `Could not update ${failedFiles.join(", ")}.` : "",
      rejectedFiles.length ? `Skipped declined changes to ${rejectedFiles.join(", ")}.` : "",
      hasUnresolvedCommandFailure
        ? "Some checks failed — review the terminal output for details."
        : "",
    ].filter(Boolean)
    return {
      truthful: contradictions.length === 0,
      outcome: "partial",
      contradictions,
      consumerSummary:
        contradictions.length > 0
          ? parts.join(" ")
          : modelText.trim() || parts.join(" "),
    }
  }

  // Case 5: Model falsely claimed a terminal command ran or tests/browser verification passed without executing them.
  if (
    contradictions.includes("claimed_command_without_execution") ||
    contradictions.includes("claimed_tests_passed_without_execution")
  ) {
    const verification = contradictions.includes("claimed_command_without_execution")
      ? "No terminal command was actually executed."
      : ledgerSummary.commandsRun
        ? "No passing check was recorded."
        : "Automated tests were not run."
    const note = verifiedFiles.length
      ? "Verified changes to " + verifiedFiles.join(", ") + ". " + verification
      : verification
    return {
      truthful: false,
      outcome: verifiedFiles.length > 0 ? "partial" : "unable_to_complete",
      contradictions,
      consumerSummary: note,
    }
  }

  // Case 6: Genuine verified completion.
  return {
    truthful: true,
    outcome: "completed",
    contradictions: [],
    consumerSummary: modelText.trim(),
  }
}
