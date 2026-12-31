import { useEffect, useState } from "react"
import { Check, ChevronDown } from "lucide-react"
import { Button } from "../ui/button"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../ui/dropdown-menu"
import { api, gib, type Model, type Variant, type Device, type RunPlan } from "@/lib/models"
import { colabProblem, engine, fileProblem } from "@/lib/engines.mjs"

export function useWeights(base: Model, visible: boolean) {
  // Compact search results don't carry the file manifest. Fetch it only for the selected model.
  const needsFiles =
    !base.variants &&
    (!!base.format || !!base.gated || !!base.unsupported) &&
    base.format !== "quantized"
  const [details, set] = useState<Model>()
  const [failed, fail] = useState(false)
  const [revision, retry] = useState(0)
  const [index, setIndex] = useState(0)
  useEffect(() => {
    if (!visible || !needsFiles || details) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const data = await api<{ models: Model[] }>("search", { query: base.id }, controller.signal)
        const found = data.models[0]
        if (!found || found.id !== base.id) throw Error()
        if (!controller.signal.aborted) set(found)
      } catch {
        if (!controller.signal.aborted) fail(true)
      }
    }, 120)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [base.id, needsFiles, details, revision, visible])
  const model = details || base
  const variants: Variant[] = model.variants?.length
    ? model.variants
    : [{ format: model.format, bits: model.bits }]
  const variant = variants[index] || variants[0]
  const branch = variant.revision && !variant.bytes ? variant.revision : undefined
  useEffect(() => {
    if (!visible || !branch) return
    const controller = new AbortController()
    api<{ models: Model[] }>("search", { query: model.id, revision: branch }, controller.signal)
      .then(({ models: [data] }) => {
        const selected = data?.variants?.find((v) => v.format === variant.format)
        if (!selected?.bytes || data.revision !== branch) throw Error()
        if (!controller.signal.aborted)
          set({
            ...model,
            architecture: data.architecture,
            variants: variants.map((v) => (v === variant ? { ...v, bytes: selected.bytes } : v)),
          })
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(true)
      })
    return () => controller.abort()
  }, [branch, model, variant, revision, variants, visible])
  return {
    model,
    variants,
    variant,
    select: (next: number) => {
      fail(false)
      setIndex(next)
      if (next === index) retry((n) => n + 1)
    },
    loading: ((needsFiles && !details) || !!branch) && !failed,
    failed,
    retry: () => {
      fail(false)
      retry((n) => n + 1)
    },
  }
}

type Inspection = {
  unverified?: boolean
  colabIssue?: string
  fp8Activations?: boolean
  revision?: string
  params?: number
  gated?: boolean
  format?: string
  approximate?: boolean
  bytes?: number
  contextMax?: number
  cacheBytesPerToken?: number
  conditional?: boolean
  architecture?: string
  problem?: string
  warning?: string
}

// A result belongs to one exact set of weights. GPU and window changes only
// recompute the fit locally. A late response can never unlock another file.
export function useInspection(model: Model, variant: Variant, enabled: boolean) {
  const [attempt, retry] = useState(0)
  const [result, set] = useState<{ key: string; facts?: Inspection }>()
  const { format, file } = variant
  const revision = variant.revision || model.revision
  const id = model.id
  const key = JSON.stringify([id, revision, format, file, attempt])
  const checking = enabled && !model.unsupported && !fileProblem(file) && !!engine(format)
  useEffect(() => {
    if (!checking) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const facts = await api<Inspection>(
          "inspect",
          { id, plan: { format, file, revision } },
          controller.signal,
        )
        if (!controller.signal.aborted) set({ key, facts })
      } catch {
        if (!controller.signal.aborted) set({ key })
      }
    }, 160)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [checking, id, key, revision, format, file])
  const current = checking && result?.key === key ? result : null
  return {
    facts: current?.facts,
    pending: checking && !current,
    failed: !!current && !current.facts,
    retry: () => retry((n) => n + 1),
  }
}

function fileSize(bytes: number) {
  return bytes < 2 ** 30 ? Math.ceil(bytes / 2 ** 20) + " MiB" : gib(bytes)
}
export function weightLabel(v: Variant) {
  if (v.label) return v.label
  if (!v.format) return "Original"
  if (v.format === "bitsandbytes") return v.bits ? v.bits + "-bit" : "BNB"
  if (v.format === "compressed-tensors") return "Compressed"
  return v.format.toUpperCase()
}
export function WeightPicker({
  variant,
  variants,
  select,
  disabled,
}: {
  variant: Variant
  variants: Variant[]
  disabled: boolean
  select: (i: number) => void
}) {
  const many = variants.length > 1
  const value = (
    <>
      {weightLabel(variant)}
      {variant.bytes ? <span>{fileSize(variant.bytes)}</span> : null}
    </>
  )
  return (
    <div className="weight-options">
      <div className="weight-line">
        <span>Weights</span>
        {many ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button disabled={disabled} aria-label="Choose model file" variant="ghost" size="sm">
                {value}
                <ChevronDown className="caret" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="weight-menu">
              {variants.map((v, i) => (
                <DropdownMenuItem
                  key={v.file || v.label || v.format}
                  disabled={!!fileProblem(v.file)}
                  onSelect={() => select(i)}
                >
                  <div className="min-w-0 grow">
                    <div className="weight-title">
                      {weightLabel(v)}
                      {v === variant && <Check />}
                      <span>{v.bytes ? fileSize(v.bytes) : ""}</span>
                    </div>
                    {v.file && <small>{fileProblem(v.file) || v.file}</small>}
                  </div>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <strong>{value}</strong>
        )}
      </div>
    </div>
  )
}

export function compatibility(
  plan: RunPlan,
  local: boolean,
  device: Device | null,
  colabGpu?: string,
) {
  const { format, fourBit } = plan
  if (!local) return colabProblem(plan, colabGpu)
  if (!engine(format)) return "This format needs another runtime."
  if (fileProblem(plan.file)) return fileProblem(plan.file)
  if (format === "mlx" && device && !device.apple)
    return "This model needs a Mac with Apple silicon. Try a GGUF version instead."
  if (!device || device.kind === "missing") return ""
  if (device.kind === "unknown") return "Couldn’t detect your hardware."
  if (engine(format) === "vLLM" && device.system !== "linux")
    return "This version needs Linux and an NVIDIA GPU."
  if ((fourBit || (format && format !== "gguf" && format !== "mlx")) && device.kind !== "cuda")
    return "This model needs an NVIDIA GPU."
  const major = device.capability?.[0]
  if (
    major &&
    plan.fp8Activations &&
    (major < 8 || (major === 8 && (device.capability?.[1] ?? 9) < 9))
  )
    return "This FP8 model needs native FP8 support."
  if (major && major < 8 && format === "exl3") return "This model needs a newer NVIDIA GPU."
  return ""
}

export function installCommand(plan: RunPlan, device: Device | null) {
  if (!device) return ""
  const base = "python -m pip install "
  if (device.kind === "missing") return base + "-r server/requirements.txt"
  if (!device.packages) return ""
  const has = (...names: string[]) => names.every((n) => device.packages?.includes(n))
  const { format, fourBit } = plan
  if (format === "gguf") {
    if (has("llama_cpp", "huggingface_hub")) return ""
    return "python server/setup_gguf.py"
  }
  if (format === "mlx") return has("mlx_lm") ? "" : base + "mlx-lm"
  if (engine(format) === "vLLM") return has("vllm") ? "" : base + "vllm"
  let packages = has("torch", "safetensors", "transformers") ? "" : "-r server/requirements.txt "
  if (format === "exl3" && !has("exllamav3"))
    packages += "ninja exllamav3==1.7.5" + (device.system === "win32" ? " triton-windows" : "")
  if (format === "exl2" && !has("exllamav2")) packages += "ninja exllamav2==0.3.2"
  if ((fourBit || format === "bitsandbytes") && !has("bitsandbytes", "accelerate"))
    packages += "accelerate bitsandbytes"
  return packages ? base + packages.trim() : ""
}
