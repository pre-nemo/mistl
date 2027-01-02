import picks from "./picks.json"
import { load } from "./chat"

export type Variant = {
  revision?: string
  format: string
  file?: string
  label?: string
  bytes?: number
  bits?: number
}
export type RunPlan = {
  allowUnverified?: boolean
  fp8Activations?: boolean
  conditional?: boolean
  contextSize?: number
  format: string
  file?: string
  revision?: string
  gated?: boolean
  fourBit: boolean
}
export type Model = Omit<(typeof picks.models)[number], "params" | "downloads" | "likes"> & {
  conditional?: boolean
  contextMax?: number
  approximate?: boolean
  variants?: Variant[]
  revision?: string
  gated?: boolean
  bits?: number
  params: number | null
  downloads: number | null
  likes: number | null
}
export const platforms = ["Local", "Colab"] as const
export type Platform = (typeof platforms)[number]
export type Sort = "Picks" | "Popular" | "Trending" | "Newest"
export const snapshot = picks
export const GiB = 2 ** 30
export const unit = (n: number | null) =>
  n === null
    ? "—"
    : new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n)
export const gib = (bytes: number) => (bytes / GiB).toFixed(1) + " GiB"

export type Device = {
  kind: "cuda" | "cpu" | "missing" | "unknown"
  name: string
  free?: number
  total?: number
  ram?: number
  packages?: string[]
  apple?: boolean
  ggufGpu?: boolean
  system?: string
  capability?: number[]
}

export type RuntimeStats = {
  ts?: number
  gpuName?: string | null
  vramUsed?: number | null
  vramTotal?: number | null
  gpuUtil?: number | null
  gpuTemp?: number | null
  gpuPower?: number | null
  gpuPowerLimit?: number | null
  ramUsed?: number | null
  ramTotal?: number | null
  diskUsed?: number | null
  diskTotal?: number | null
  cpuPct?: number | null
  tokensPerSec?: number | null
  ttftMs?: number | null
  generatedTokens?: number | null
  totalReplies?: number | null
  generating?: boolean
  device?: string | null
}

export type Runtime = {
  context?: import("./context").ContextInfo
  variant?: string
  id?: string
  phase: "idle" | "starting" | "tokenizer" | "weights" | "ready" | "failed"
  port?: number
  error?: string
  job?: string
  device?: string
  startedAt?: number
  capabilities?: { supportsTemplateTools?: boolean; toolFormat?: string | null; engine?: string } | null
}

export const sizes: Record<string, string> = {
  "Under 1B": "max:1B",
  "1B – 4B": "min:1B,max:4B",
  "4B – 8B": "min:4B,max:8B",
  "8B – 16B": "min:8B,max:16B",
  "Over 16B": "min:16B",
}
export const emptyFilters = { size: "", family: "", license: "", format: "" }
export type Filters = typeof emptyFilters
export function matches(m: Model, f: Filters) {
  const [low, high] = [0, 1, 4, 8, 16, Infinity].slice(
    Object.keys(sizes).indexOf(f.size),
    Object.keys(sizes).indexOf(f.size) + 2,
  )
  return (
    (!f.size || (!!m.params && m.params >= low * 1e9 && m.params <= high * 1e9)) &&
    (!f.family || m.architecture === f.family) &&
    (!f.license || m.license === f.license) &&
    (!f.format ||
      (f.format === "Quantized"
        ? !!m.format
        : f.format === "Original"
          ? !m.format
          : f.format.toLowerCase() === m.format))
  )
}
export async function api<T>(path: string, data: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/library/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal,
  })
  const result = await res.json()
  if (!res.ok) throw Error(result.error)
  return result
}
export function getPreferred(): Platform {
  const value = load<string>("platform", "Colab")
  return (platforms as readonly string[]).includes(value) ? (value as Platform) : "Colab"
}
