// Integer weights let estimates stay independent of stream chunk boundaries.
// One unit is a hundredth of an estimated token. Never use estimates for limits.
export function textWeight(text: string) {
  let weight = text.length * 27
  for (const match of text.matchAll(/[^\x00-\x7f]/g))
    weight += match[0].charCodeAt(0) < 0x2e80 ? 28 : 73
  return weight
}

function validCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2 ** 24
}

// One meter per request, separate from history and from the next-turn prompt.
// Counts from the provider are cumulative. Reasoning details, when reported,
// are already part of completion_tokens and must never be added to that count.
export function createTokenMeter(input: number, inputExact: boolean, size: number, limit: number) {
  let answer = 0
  let reasoning = 0
  let reported: number | undefined
  let measuredWeight = 0
  return {
    answer(text: string, replace = false) {
      answer = (replace ? 0 : answer) + textWeight(text)
    },
    reason(text: string) {
      reasoning += textWeight(text)
    },
    report(data: unknown) {
      if (!data || typeof data !== "object") return
      const usage = data as Record<string, unknown>
      const prompt = usage.prompt_tokens
      if (validCount(prompt) && prompt > 0) {
        input = prompt
        inputExact = true
      }
      const generated = usage.completion_tokens
      const weight = answer + reasoning
      // Some servers emit zero placeholders until the final usage event.
      if (!validCount(generated) || (weight && !generated) || generated < (reported ?? 0)) return
      reported = generated
      measuredWeight = weight
    },
    read() {
      const weight = answer + reasoning
      const unmeasured = Math.max(0, weight - measuredWeight)
      const output = (reported ?? 0) + Math.ceil(unmeasured / 100)
      const outputExact = reported !== undefined && weight === measuredWeight
      return {
        input,
        output,
        used: input + output,
        size,
        limit,
        exact: inputExact && outputExact,
        inputExact,
        outputExact,
      }
    },
  }
}

export type TurnUsage = ReturnType<ReturnType<typeof createTokenMeter>["read"]>

export function usageLabel(used: number, size: number, exact: boolean) {
  if (!size) return "Context"
  if (!used) return "0%"
  const percent = (used / size) * 100
  if (percent < 0.1) return "<0.1%"
  const value = percent >= 100 ? "100" : String(Math.min(99.9, Math.round(percent * 10) / 10))
  return (exact ? "" : "≈") + value + "%"
}
