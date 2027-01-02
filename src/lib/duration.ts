// Honest, tabular-friendly duration formatting for model thinking and task execution.

export function formatDuration(ms: number, { live = false }: { live?: boolean } = {}): string {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return live ? "" : "<1s"
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) {
    if (!live && seconds === 0) return `${totalMinutes}m`
    return `${totalMinutes}m ${seconds}s`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`
}

export function describeDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return "less than a second"
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds} ${totalSeconds === 1 ? "second" : "seconds"}`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) {
    const m = `${totalMinutes} ${totalMinutes === 1 ? "minute" : "minutes"}`
    return seconds === 0 ? m : `${m} ${seconds} ${seconds === 1 ? "second" : "seconds"}`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const h = `${hours} ${hours === 1 ? "hour" : "hours"}`
  return minutes === 0 ? h : `${h} ${minutes} ${minutes === 1 ? "minute" : "minutes"}`
}
