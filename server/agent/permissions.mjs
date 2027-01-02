// Permission and approval policy engine for autonomous agent sessions.
// Approvals are cryptographically bound to exact session, task, workspace identity,
// tool, file revision, diff hash, and permission generation.
// Workspace access never implicitly authorizes terminal, web, or remote transfer.
import { randomUUID } from "node:crypto"

export const WORKSPACE_MODES = Object.freeze(["read_only", "ask", "workspace_write"])
export const TERMINAL_MODES = Object.freeze(["off", "ask", "allow_safe"])
export const WEB_MODES = Object.freeze(["off", "ask", "allow"])
export const DECISION_KINDS = Object.freeze([
  "allow_once",
  "allow_task",
  "remember_scope",
  "deny",
  "cancel_task",
])

export function createPermissionManager(initial = {}) {
  let generation = 1
  const policy = {
    workspaceMode: WORKSPACE_MODES.includes(initial.workspaceMode) ? initial.workspaceMode : "ask",
    terminalMode: TERMINAL_MODES.includes(initial.terminalMode) ? initial.terminalMode : "off",
    webMode: WEB_MODES.includes(initial.webMode) ? initial.webMode : "off",
    remoteConsentDestinations: new Set(
      Array.isArray(initial.remoteConsentDestinations) ? initial.remoteConsentDestinations : [],
    ),
  }

  // Task-scoped grants (cleared on task end or revocation).
  const taskGrants = new Map() // taskId -> Set<scopeKey>
  // Active single-use proposals awaiting decision.
  const pending = new Map() // proposalId -> bound record

  function snapshot() {
    return {
      generation,
      workspaceMode: policy.workspaceMode,
      terminalMode: policy.terminalMode,
      webMode: policy.webMode,
      remoteConsentDestinations: [...policy.remoteConsentDestinations],
    }
  }

  function update(patch = {}) {
    const allowed = {workspaceMode:WORKSPACE_MODES,terminalMode:TERMINAL_MODES,webMode:WEB_MODES}
    const keys = Object.keys(allowed).filter(k => patch[k] !== undefined && policy[k] !== patch[k])
    if (keys.some(k => !allowed[k].includes(patch[k]))) throw Error("INVALID_POLICY")
    if (keys.length) {
      generation++
      pending.clear()
      taskGrants.clear()
      for (const key of keys) policy[key] = patch[key]
    }
    return snapshot()
  }

  function hasRemoteConsent(destination, taskId) {
    if (!destination || destination === "local") return true
    if (policy.remoteConsentDestinations.has(destination)) return true
    return taskGrants.get(taskId)?.has(`remote:${destination}`) ?? false
  }

  function grantTaskScope(taskId, scope) {
    if (!taskId || !scope) return
    let set = taskGrants.get(taskId)
    if (!set) {
      set = new Set()
      taskGrants.set(taskId, set)
    }
    set.add(scope)
  }

  function clearTask(taskId) {
    taskGrants.delete(taskId)
    for (const [id, rec] of pending) {
      if (rec.taskId === taskId) pending.delete(id)
    }
  }

  function revokeAll() {
    generation++
    policy.remoteConsentDestinations.clear()
    taskGrants.clear()
    pending.clear()
    return snapshot()
  }

  /**
   * Evaluate whether a tool operation is allowed, blocked, or requires approval.
   * Returns { decision: "allow" | "ask" | "deny", reason?, scope? }
   */
  function evaluate({ tool, permissionClass, taskId, risk = "normal" }) {
    const grants = taskGrants.get(taskId)

    if (permissionClass === "read") {
      return { decision: "allow" }
    }

    if (permissionClass === "write") {
      if (policy.workspaceMode === "read_only") {
        return {
          decision: "deny",
          reason: "Workspace permission is Read only. File changes are blocked.",
        }
      }
      if (policy.workspaceMode === "workspace_write" || grants?.has("write")) {
        return { decision: "allow" }
      }
      return { decision: "ask", scope: "write" }
    }

    if (permissionClass === "terminal") {
      if (policy.terminalMode === "off") {
        return {
          decision: "deny",
          reason: "Terminal execution is disabled for this workspace.",
        }
      }
      // High-risk commands (destructive, package install, elevated, external network) ALWAYS require explicit approval.
      if (risk === "high") {
        return { decision: "ask", scope: "terminal_once", allowTaskOption: false }
      }
      if (policy.terminalMode === "allow_safe" || grants?.has("terminal_safe")) {
        return { decision: "allow" }
      }
      return { decision: "ask", scope: "terminal_safe", allowTaskOption: true }
    }

    if (permissionClass === "web") {
      if (policy.webMode === "off") {
        return {
          decision: "deny",
          reason: "Web search is disabled for this workspace.",
        }
      }
      if (policy.webMode === "allow" || grants?.has("web")) {
        return { decision: "allow" }
      }
      return { decision: "ask", scope: "web", allowTaskOption: true }
    }

    return { decision: "deny", reason: `Unknown permission class for ${tool}.` }
  }

  function createProposal({
    sessionId,
    taskId,
    workspaceIdentity,
    kind,
    tool,
    scope,
    allowTaskOption = true,
    allowRememberOption = true,
    binding,
    preview,
    ttlMs = null,
  }) {
    const id = randomUUID()
    const record = {
      id,
      sessionId,
      taskId,
      workspaceIdentity,
      generation,
      kind, // "file_change" | "terminal_command" | "web_request" | "remote_consent"
      tool,
      scope,
      allowTaskOption,
      allowRememberOption,
      binding: Object.freeze({ ...binding }),
      preview,
      createdAt: Date.now(),
      expiresAt: typeof ttlMs === "number" && ttlMs > 0 ? Date.now() + ttlMs : null,
      used: false,
    }
    pending.set(id, record)
    return {
      id: record.id,
      kind: record.kind,
      tool: record.tool,
      scope: record.scope,
      allowTaskOption: record.allowTaskOption,
      allowRememberOption: record.allowRememberOption,
      expiresAt: record.expiresAt,
      preview: record.preview,
    }
  }

  function consumeDecision({
    proposalId,
    sessionId,
    taskId,
    workspaceIdentity,
    decision,
    expectedBinding = null,
    now = Date.now(),
  }) {
    if (!DECISION_KINDS.includes(decision)) {
      throw Object.assign(new Error("INVALID_DECISION"), { code: "INVALID_DECISION" })
    }
    const record = pending.get(proposalId)
    if (!record) throw Object.assign(new Error("APPROVAL_STALE"), { code: "APPROVAL_STALE" })
    // Delete immediately before any async work so replays are impossible.
    pending.delete(proposalId)
    if (
      record.used ||
      record.sessionId !== sessionId ||
      record.taskId !== taskId ||
      record.workspaceIdentity !== workspaceIdentity ||
      record.generation !== generation ||
      (record.expiresAt != null && now >= record.expiresAt)
    ) {
      throw Object.assign(new Error("APPROVAL_STALE"), { code: "APPROVAL_STALE" })
    }
    if (expectedBinding) {
      for (const [key, val] of Object.entries(expectedBinding)) {
        if (record.binding[key] !== val) {
          throw Object.assign(new Error("APPROVAL_STALE"), { code: "APPROVAL_STALE" })
        }
      }
    }
    record.used = true

    if (decision === "deny" || decision === "cancel_task") {
      return { approved: false, decision, record }
    }

    if (decision === "allow_task" && record.allowTaskOption) {
      if (record.kind === "remote_consent" && record.binding.destination) {
        grantTaskScope(taskId, `remote:${record.binding.destination}`)
      } else if (record.scope && record.scope !== "terminal_once") {
        grantTaskScope(taskId, record.scope)
      }
    } else if (decision === "remember_scope" && record.allowRememberOption) {
      if (record.kind === "remote_consent" && record.binding.destination) {
        policy.remoteConsentDestinations.add(record.binding.destination)
      } else if (record.scope === "write") {
        policy.workspaceMode = "workspace_write"
      } else if (record.scope === "web") {
        policy.webMode = "allow"
      } else if (record.scope === "terminal_safe") {
        policy.terminalMode = "allow_safe"
      }
    }

    return { approved: true, decision, record }
  }

  function invalidateProposal(proposalId) {
    pending.delete(proposalId)
  }

  return {
    snapshot,
    update,
    hasRemoteConsent,
    clearTask,
    revokeAll,
    evaluate,
    createProposal,
    consumeDecision,
    invalidateProposal,
  }
}
