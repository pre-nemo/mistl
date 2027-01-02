import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { createPortfolio } from "./registry.mjs"

const scenarios = new Set(["demo", "malformed", "interrupted", "unknown", "repeat"])
const terminal = new Set(["completed", "cancelled", "failed"])
const call = (tool, args = {}) => JSON.stringify({ tool, arguments: args })

// Respond to the previous tool's actual result, without an inference request.
function simulate({ scenario, result }) {
  if (scenario === "interrupted") throw Error("Interrupted response.")
  if (scenario === "malformed") return '{"tool":'
  if (scenario === "unknown") return call("unavailable")
  if (scenario === "repeat" || !result) return call("list_files")
  if (result.name === "list_files")
    return call("read_file", { path: result.value.find((name) => name.endsWith(".html")) })
  if (result.name === "read_file")
    return call("edit_file", {
      path: result.value.path,
      before: result.value.text,
      after: "<h1>Selected work</h1>",
    })
  return JSON.stringify({ done: result.value.updated === true })
}

// One runtime per session. Only the scenario and the one-time approval decision
// come from the UI. Adapter and budget overrides are server-side test seams.
export function createRuntime({
  adapter = simulate,
  latencyMs = 450,
  durationMs = 600_000,
  approvalMs = 120_000,
  maxCalls = 20,
} = {}) {
  if (
    !Number.isSafeInteger(latencyMs) ||
    latencyMs < 0 ||
    latencyMs > 5000 ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 600_000 ||
    !Number.isSafeInteger(approvalMs) ||
    approvalMs < 1 ||
    approvalMs > 120_000 ||
    !Number.isSafeInteger(maxCalls) ||
    maxCalls < 1 ||
    maxCalls > 20
  )
    throw Error("Invalid simulation limits.")
  let current = null
  let disposed = false

  function snapshot() {
    if (!current) return null
    const { id, phase, events, pending, summary } = current
    return {
      id,
      phase,
      events: events.map((event) => ({ ...event })),
      ...(pending && { proposal: { ...pending.proposal } }),
      ...(summary && { summary }),
    }
  }

  function record(task, label, kind = "success") {
    task.events.push({ seq: ++task.seq, at: Date.now(), label, kind })
    if (task.events.length > 48) task.events.shift()
  }

  function finish(task, phase, summary) {
    if (terminal.has(task.phase)) return
    clearTimeout(task.timeout)
    clearTimeout(task.expiry)
    task.phase = phase
    task.summary = summary
    task.pending = null
    task.controller.abort()
  }

  function check(task) {
    task.controller.signal.throwIfAborted()
    if (Date.now() >= task.deadline) {
      finish(task, "paused", "Time limit reached. Start a new preview to try again.")
      return false
    }
    return true
  }

  async function advance(task, approved, approvalId) {
    const { signal } = task.controller
    try {
      let operation = approved
      let result
      while (check(task)) {
        if (!operation) {
          await delay(latencyMs, undefined, { signal })
          if (!check(task)) return
          const response = await adapter({
            signal,
            result,
            scenario: task.scenario,
            retry: task.invalid,
          })
          if (!check(task)) return
          operation = task.prepare(response)
          if (operation?.done) {
            finish(
              task,
              "completed",
              task.applied
                ? "The sample heading now says “Selected work”."
                : "Preview complete. No changes made.",
            )
            return
          }
          if (++task.attempts > maxCalls) {
            finish(task, "paused", "Step limit reached. Start a new preview to try again.")
            return
          }
          if (!operation) {
            if (++task.invalid > 2) {
              finish(
                task,
                "failed",
                "The sample returned an invalid action after two retries. No changes were made.",
              )
              return
            }
            record(task, "Invalid action blocked. Retry " + task.invalid + " of 2", "retry")
            continue
          }
          task.invalid = 0
          const repetitions = task.seen.get(operation.fingerprint) ?? 0
          if (repetitions >= 2) {
            finish(task, "failed", "Stopped a repeated action. Try a new preview.")
            return
          }
          task.seen.set(operation.fingerprint, repetitions + 1)
          if (operation.proposal) {
            task.pending = operation
            task.phase = "awaiting"
            task.expiresAt = Date.now() + approvalMs
            task.expiry = setTimeout(() => expire(task), approvalMs)
            task.expiry.unref()
            record(task, "Prepared a heading change")
            return
          }
        }

        task.phase = "executing"
        await delay(Math.round(latencyMs / 2), undefined, { signal })
        if (!check(task)) return
        result = operation.execute(signal, approvalId)
        if (operation.proposal) task.applied = true
        record(task, operation.label)
        operation = undefined
        approvalId = undefined
        task.phase = "evaluating"
      }
    } catch {
      // Do not surface raw model output, tool payloads or implementation errors.
      if (!signal.aborted) finish(task, "failed", "The preview was interrupted. Try again.")
    }
  }

  function expire(task) {
    if (task.phase === "awaiting")
      finish(task, "cancelled", "Approval expired. The sample is unchanged.")
  }

  function start(scenario = "demo") {
    if (disposed) throw Error("This preview is closed.")
    if (!scenarios.has(scenario)) throw Error("Unknown preview.")
    if (current && !terminal.has(current.phase)) throw Error("Stop the current preview first.")
    const task = {
      id: randomUUID(),
      phase: "planning",
      scenario,
      events: [],
      seq: 0,
      prepare: createPortfolio(),
      controller: new AbortController(),
      seen: new Map(),
      attempts: 0,
      invalid: 0,
      deadline: Date.now() + durationMs,
    }
    current = task
    task.timeout = setTimeout(
      () => finish(task, "paused", "Time limit reached. Start a new preview to try again."),
      durationMs,
    )
    task.timeout.unref()
    record(task, "Opened the Portfolio sample")
    void advance(task)
    return snapshot()
  }

  function decide(proposalId, allow) {
    const task = current
    if (task?.phase !== "awaiting" || task.pending.id !== proposalId || typeof allow !== "boolean")
      throw Error("This approval is no longer available.")
    if (!check(task)) return snapshot()
    if (Date.now() >= task.expiresAt) {
      expire(task)
    } else if (!allow) {
      finish(task, "cancelled", "Change declined. The sample is unchanged.")
    } else {
      const approved = task.pending
      clearTimeout(task.expiry)
      task.pending = null
      void advance(task, approved, proposalId)
    }
    return snapshot()
  }

  function cancel() {
    if (current)
      finish(
        current,
        "cancelled",
        current.applied
          ? "Stopped after updating the sample."
          : "Preview stopped. No changes made.",
      )
    return snapshot()
  }

  function dispose() {
    disposed = true
    cancel()
    current = null
  }

  return { start, snapshot, decide, cancel, dispose }
}
