import { memo, useId, useLayoutEffect, useState, useRef } from "react"
import { ChevronDown } from "lucide-react"
import { Button } from "./ui/button"
import { ElapsedDuration } from "./ElapsedDuration"
import { describeDuration, formatDuration } from "@/lib/duration"

export function ReplyStatus({ label }: { label: string }) {
  const [previous, setPrevious] = useState(label)
  return (
    <span className="reply-status" role="status" aria-atomic="true">
      {previous !== label && (
        <span aria-hidden="true" onAnimationEnd={() => setPrevious(label)}>
          {previous}
        </span>
      )}
      <span key={label}>{label}</span>
    </span>
  )
}

export const Reasoning = memo(function Reasoning({
  text,
  activity,
  live = false,
  thinkingMs,
  thinkingStartedAt,
}: {
  text: string
  activity?: string
  live?: boolean
  thinkingMs?: number
  thinkingStartedAt?: number
}) {
  const region = useId()
  const [open, setOpen] = useState(live)
  const [closing, setClosing] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    if (open && !live) panel.current?.closest(".reasoning")?.scrollIntoView({ block: "nearest" })
  }, [open, live])
  useLayoutEffect(() => {
    const el = panel.current
    if (el && activity && following.current) el.scrollTop = el.scrollHeight
  }, [open, text, activity])

  const finishedDuration = !activity && typeof thinkingMs === "number" ? formatDuration(thinkingMs) : ""
  const finishedSpoken =
    finishedDuration && typeof thinkingMs === "number"
      ? `Thought for ${describeDuration(thinkingMs)}`
      : undefined

  return (
    <div className="reasoning">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? region : undefined}
        aria-label={
          finishedSpoken
            ? `${open ? "Hide" : "Show"} reasoning (${finishedSpoken})`
            : open
              ? "Hide reasoning"
              : "Show reasoning"
        }
        onClick={() => {
          following.current = true
          setClosing(
            open &&
              !document.documentElement.hasAttribute("data-reduce") &&
              !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          )
          setOpen(!open)
        }}
      >
        {activity ? (
          <>
            <ReplyStatus label={activity} />
            <ElapsedDuration
              baseMs={thinkingMs}
              anchorAt={thinkingStartedAt}
              running={thinkingMs == null && thinkingStartedAt != null}
              prefix="Thought for"
              className="reasoning-duration"
            />
          </>
        ) : finishedDuration ? (
          <span className="reasoning-label">Thought for {finishedDuration}</span>
        ) : (
          "Reasoning"
        )}
        <ChevronDown className="caret" aria-hidden />
      </Button>
      <div
        className="reasoning-reveal"
        data-open={open}
        inert={!open}
        onTransitionEnd={(event) => {
          if (event.propertyName === "grid-template-rows") {
            setClosing(false)
            if (open && !live)
              event.currentTarget.parentElement?.scrollIntoView({ block: "nearest" })
          }
        }}
      >
        {(open || closing) && (
          <div className="reasoning-body">
            <div
              id={region}
              ref={panel}
              tabIndex={0}
              role="region"
              aria-label="Model reasoning"
              aria-live="off"
              onScroll={({ currentTarget: el }) => {
                following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
              }}
            >
              {text}
            </div>
          </div>
        )}
      </div>
    </div>
  )
})
