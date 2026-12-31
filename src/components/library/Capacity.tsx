import { useId, useState } from "react"
import { ChevronDown } from "lucide-react"
import { GiB, gib } from "@/lib/models"
import type { footprint } from "@/lib/engines.mjs"

type Props = {
  usage: ReturnType<typeof footprint>
  local: boolean
  gpu?: string
  engine: string
  warning?: string
}

function size(bytes: number) {
  return bytes >= GiB ? gib(bytes) : Math.ceil(bytes / 2 ** 20) + " MiB"
}

export function Capacity({ usage, local, gpu, engine, warning }: Props) {
  const { available, required, ratio, weights, cache, window, fixed } = usage
  const [open, toggle] = useState(false)
  const id = useId()
  // Keep one scale when the estimate exceeds the device. A vertical notch
  // shows the hardware boundary without clipping the size of the overrun.
  const scale = Math.max(available || 0, required)
  const tone = ratio > 1 ? "large" : ratio > 0.85 || !ratio ? "close" : "fits"
  const status = !ratio
    ? "Memory unknown"
    : tone === "large"
      ? "Over budget"
      : tone === "close"
        ? "Tight fit"
        : local || !gpu || warning
          ? "Fits memory"
          : "Fits " + gpu
  return (
    <section className="capacity" data-fit={tone} aria-label="Compatibility">
      <button
        type="button"
        className="fit-summary"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => toggle(!open)}
      >
        <span className="compute-pair">
          <span>{status}</span>
          <span>
            {ratio && available
              ? "~" + (required / GiB).toFixed(1) + " / " + gib(available)
              : "Details"}
            <ChevronDown className="caret" aria-hidden />
          </span>
        </span>
        {!!ratio && (
          <span className="usage-track fit-meter" aria-hidden>
            <i style={{ transform: "scaleX(" + required / scale + ")" }} />
            <i style={{ transform: "scaleX(" + (weights + cache) / scale + ")" }} />
            <i style={{ transform: "scaleX(" + weights / scale + ")" }} />
            {ratio > 1 && <b style={{ transform: "translateX(" + 100 / ratio + "%)" }} />}
          </span>
        )}
      </button>
      {warning && <p className="fit-note">{warning}</p>}
      <div className="fit-expand" id={id} aria-hidden={!open}>
        <div>
          <dl>
            <div>
              <dt>Engine</dt>
              <dd>{engine}</dd>
            </div>
            {weights > 0 && (
              <div className="fit-weights">
                <dt>Weights</dt>
                <dd>~{size(weights)}</dd>
              </div>
            )}
            {cache > 0 && (
              <div className="fit-cache">
                <dt>Cache at {window.toLocaleString("en-US")} tokens</dt>
                <dd>~{size(cache)}</dd>
              </div>
            )}
            {weights > 0 && (
              <div className="fit-reserve">
                <dt>Runtime reserve</dt>
                <dd>~{size(required - weights - cache)}</dd>
              </div>
            )}
          </dl>
          {!fixed && cache > 0 && <p className="fit-note">Cache grows with the conversation.</p>}
        </div>
      </div>
    </section>
  )
}
