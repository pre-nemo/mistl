// Accurate context and token budget tracker for autonomous agent tasks.
// Distinguishes current context occupancy, peak occupancy, remaining window, per-reply limit,
// cumulative task token usage, cached prompt tokens, retry overhead, and estimated vs measured counts.
// Deduplicates unchanged workspace file excerpts and supports user-approved compaction.

export function textWeight(text) {
  if (typeof text !== "string" || !text) return 0
  let weight = text.length * 27
  for (const match of text.matchAll(/[^\x00-\x7f]/g))
    weight += match[0].charCodeAt(0) < 0x2e80 ? 28 : 73
  return weight
}

export function estimateTextTokens(text) {
  return Math.ceil(textWeight(text) / 100)
}

export function estimateMessagesTokens(messages) {
  let total = 3
  for (const msg of messages) {
    total +=
      4 +
      estimateTextTokens(
        typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || ""),
      )
  }
  return total
}

function validInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2 ** 24
}

export function createContextBudget({
  contextLimit = 8192,
  replyLimit = 2048,
} = {}) {
  const limit = Number.isSafeInteger(contextLimit) && contextLimit >= 512 ? contextLimit : 8192
  const perReply = Math.min(
    Number.isSafeInteger(replyLimit) && replyLimit >= 128 ? replyLimit : 2048,
    Math.max(256, Math.floor(limit * 0.5)),
  )

  const breakdown = {
    system: 0,
    history: 0,
    tools: 0,
    workspaceExcerpts: 0,
    toolResults: 0,
    retryOverhead: 0,
    reasoning: 0,
    answer: 0,
    cachedTokens: 0,
  }
  const cumulative = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    reasoningTokensEstimated: 0,
    retryOverheadTokens: 0,
    totalTokens: 0,
    requests: 0,
    exact: true,
    measuredRequests: 0,
  }
  const requestLog = []
  let currentOccupancy = 0
  let peakOccupancy = 0
  let occupancyExact = false
  let compactions = 0

  // Deduplication cache: path -> Array<{ revision, step, startLine, endLine }>
  const seenReads = new Map()

  function checkReadCache(path, startLine, endLine, revision) {
    const entries = seenReads.get(path)
    if (!entries?.length) return null
    const reqStart = startLine || 1
    const reqEnd = endLine || Number.POSITIVE_INFINITY
    for (const prev of entries) {
      if (prev.revision !== revision) continue
      const prevStart = prev.startLine || 1
      const prevEnd = prev.endLine || Number.POSITIVE_INFINITY
      if (reqStart >= prevStart && reqEnd <= prevEnd) {
        return prev
      }
    }
    return null
  }

  function recordReadCache(path, startLine, endLine, revision, step) {
    const entries = (seenReads.get(path) || []).filter((e) => e.revision === revision)
    entries.push({
      path,
      revision,
      step,
      startLine: startLine || 1,
      endLine: endLine || null,
    })
    if (entries.length > 16) entries.shift()
    seenReads.set(path, entries)
  }

  function invalidateReadCache(path) {
    if (!path) {
      seenReads.clear()
      return
    }
    seenReads.delete(path)
  }

  function measurePrompt(
    messages,
    { systemIndex = 0, historyEndIndex = 1, extraToolSchemas = null } = {},
  ) {
    let system = 0
    let history = 0
    let tools = Array.isArray(extraToolSchemas) && extraToolSchemas.length
      ? estimateTextTokens(JSON.stringify(extraToolSchemas))
      : 0
    let workspaceExcerpts = 0
    let toolResults = 0
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      const content = typeof msg.content === "string" ? msg.content : msg.content ? JSON.stringify(msg.content) : ""
      const toolCallsText = Array.isArray(msg.tool_calls) && msg.tool_calls.length ? JSON.stringify(msg.tool_calls) : ""
      const tokens = 4 + estimateTextTokens(content) + estimateTextTokens(toolCallsText)
      if (i === systemIndex && msg.role === "system") {
        system += tokens
      } else if (i <= historyEndIndex) {
        history += tokens
      } else {
        tools += tokens
        if (
          msg.name === "read_file" ||
          content.includes('<tool_result name="read_file"') ||
          content.includes('"text":')
        ) {
          workspaceExcerpts += tokens
        } else {
          toolResults += tokens
        }
      }
    }
    breakdown.system = system
    breakdown.history = history
    breakdown.tools = tools
    breakdown.workspaceExcerpts = workspaceExcerpts
    breakdown.toolResults = toolResults
    currentOccupancy = 3 + system + history + tools
    if (currentOccupancy > peakOccupancy) peakOccupancy = currentOccupancy
    occupancyExact = false
    return {
      projectedPromptTokens: currentOccupancy,
      remainingContext: Math.max(0, limit - currentOccupancy),
      fits: currentOccupancy + Math.min(256, perReply) < limit,
    }
  }

  function recordTurn({
    promptEstimate,
    answerText = "",
    reasoningText = "",
    usage = null,
    cachedTokens = 0,
    finishReason = null,
    isRetry = false,
    ttftMs = null,
    durationMs = 0,
  }) {
    cumulative.requests++
    const estReasoning = estimateTextTokens(reasoningText)
    const estAnswer = estimateTextTokens(answerText)
    breakdown.reasoning += estReasoning
    breakdown.answer += estAnswer
    cumulative.reasoningTokensEstimated += estReasoning

    const hasPrompt = validInt(usage?.prompt_tokens) && usage.prompt_tokens > 0
    const hasCompletion = validInt(usage?.completion_tokens) && usage.completion_tokens > 0
    const prompt = hasPrompt ? usage.prompt_tokens : promptEstimate
    const completion = hasCompletion ? usage.completion_tokens : estAnswer + estReasoning
    const cached = validInt(cachedTokens)
      ? cachedTokens
      : validInt(usage?.cached_tokens)
        ? usage.cached_tokens
        : 0

    cumulative.promptTokens += prompt
    cumulative.completionTokens += completion
    cumulative.cachedTokens += cached
    breakdown.cachedTokens = cumulative.cachedTokens
    if (isRetry) {
      cumulative.retryOverheadTokens += prompt + completion
      breakdown.retryOverhead = cumulative.retryOverheadTokens
    }
    cumulative.totalTokens = cumulative.promptTokens + cumulative.completionTokens
    if (hasPrompt && hasCompletion) {
      cumulative.measuredRequests++
    } else {
      cumulative.exact = false
    }

    // Current occupancy includes prompt + answer + reasoning of the just-finished turn.
    // Note: reasoning is NOT re-sent in subsequent prompts (never double-counted).
    currentOccupancy = prompt + completion
    if (currentOccupancy > peakOccupancy) peakOccupancy = currentOccupancy
    occupancyExact = hasPrompt && hasCompletion

    requestLog.push({
      turn: cumulative.requests,
      promptTokens: prompt,
      completionTokens: completion,
      cachedTokens: cached,
      reasoningTokensEstimated: estReasoning,
      answerTokensEstimated: estAnswer,
      isRetry: Boolean(isRetry),
      finishReason: finishReason || null,
      exact: hasPrompt && hasCompletion,
      ttftMs: ttftMs ?? null,
      durationMs: Math.max(0, Math.round(durationMs || 0)),
    })
    if (requestLog.length > 40) requestLog.shift()
  }

  // User-approved compaction of older tool turns while preserving system prompt,
  // user goal, recent turns, and exact file/change references.
  function compactMessages(messages, modifiedFiles = [], { goalIndex = 1 } = {}) {
    if (messages.length <= 6) return { compacted: false, messages, removedTurns: 0, historyEndIndex: goalIndex }
    const headEnd = Math.min(messages.length, Math.max(2, goalIndex + 1))
    let tailStart = Math.max(headEnd, messages.length - 4)
    while (tailStart > headEnd) {
      const firstTail = messages[tailStart]
      const prevTail = messages[tailStart - 1]
      const prevHasToolCalls =
        prevTail?.role === "assistant" && Array.isArray(prevTail.tool_calls) && prevTail.tool_calls.length > 0
      if (firstTail?.role === "tool" || prevHasToolCalls) tailStart--
      else break
    }
    if (tailStart - headEnd < 2) {
      return { compacted: false, messages, removedTurns: 0, historyEndIndex: goalIndex }
    }
    const head = messages.slice(0, headEnd)
    const middle = messages.slice(headEnd, tailStart)
    const tail = messages.slice(tailStart)
    const references = new Set()
    for (const msg of middle) {
      const text = String(msg.content || "")
      for (const m of text.matchAll(/(?:tool_result name="([^"]+)"|"path"\s*:\s*"([^"]+)")/g)) {
        if (m[1]) references.add("tool:" + m[1])
        if (m[2]) references.add("file:" + m[2])
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const fn = call?.function?.name
          if (fn) references.add("tool:" + fn)
        }
      }
    }
    const summaryLines = [
      "[User-approved context compaction — earlier raw tool outputs were omitted to free context space.]",
      `Compacted messages: ${middle.length}.`,
      references.size ? `Referenced items: ${[...references].slice(0, 24).join(", ")}.` : "",
      modifiedFiles.length ? `Verified modified files so far: ${modifiedFiles.join(", ")}.` : "",
      "If you need exact lines from an earlier file, call read_file again.",
    ].filter(Boolean)
    const summaryText = summaryLines.join("\n")
    const headLastRole = head[head.length - 1]?.role
    const tailFirstRole = tail[0]?.role
    const bridge = []
    if (headLastRole === "user" && tailFirstRole !== "assistant") {
      bridge.push({ role: "assistant", content: summaryText })
    } else if (headLastRole === "user" && tailFirstRole === "assistant") {
      bridge.push({ role: "assistant", content: summaryText })
      bridge.push({ role: "user", content: "Continue using the compacted summary above." })
    } else if (headLastRole !== "user" && tailFirstRole === "user") {
      bridge.push({ role: "user", content: summaryText })
      bridge.push({ role: "assistant", content: "Understood. Continuing with the compacted summary." })
    } else {
      bridge.push({ role: "user", content: summaryText })
    }
    const next = [...head, ...bridge, ...tail]
    seenReads.clear()
    compactions++
    return { compacted: true, messages: next, removedTurns: middle.length, historyEndIndex: goalIndex }
  }

  function snapshot() {
    return {
      contextLimit: limit,
      replyLimit: perReply,
      currentOccupancy,
      peakOccupancy,
      remainingContext: Math.max(0, limit - currentOccupancy),
      occupancyExact,
      breakdown: { ...breakdown },
      cumulative: { ...cumulative },
      requests: requestLog.map((r) => ({ ...r })),
      compactions,
    }
  }

  return {
    checkReadCache,
    recordReadCache,
    invalidateReadCache,
    measurePrompt,
    recordTurn,
    compactMessages,
    snapshot,
  }
}
