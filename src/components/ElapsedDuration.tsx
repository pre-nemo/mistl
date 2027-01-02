import { memo, useEffect, useState } from "react"
import { describeDuration, formatDuration } from "@/lib/duration"

export const ElapsedDuration = memo(function ElapsedDuration({
  baseMs,
  anchorAt,
  running = false,
  waiting = false,
  prefix = "Thought for",
  className = "",
}: {
  baseMs?: number
  anchorAt?: number
  running?: boolean
  waiting?: boolean
  prefix?: string
  className?: string
}) {
  const [now, setNow] = useState(() => Date.now())
  const [resumedAt, setResumedAt] = useState(() => Date.now())

  useEffect(() => {
    setResumedAt(Date.now())
    setNow(Date.now())
  }, [baseMs, running])

  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [running])

  const elapsedMs = running
    ? typeof baseMs === "number"
      ? baseMs + Math.max(0, now - resumedAt)
      : typeof anchorAt === "number"
        ? Math.max(0, now - anchorAt)
        : 0
    : typeof baseMs === "number"
      ? baseMs
      : undefined

  if (elapsedMs === undefined) return null
  const text = formatDuration(elapsedMs, { live: running })
  if (!text) return null
  const spoken = `${prefix} ${describeDuration(elapsedMs)}`

  return (
    <span
      className={className ? `elapsed-duration ${className}` : "elapsed-duration"}
      data-live={running || undefined}
      data-waiting={waiting || undefined}
      title={spoken}
      aria-label={spoken}
    >
      {text}
    </span>
  )
})
