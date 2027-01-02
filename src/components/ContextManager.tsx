import { useRef, useState } from "react"
import { ArrowLeft, ArrowRight, ChevronDown, RotateCcw } from "lucide-react"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import { Input } from "./ui/input"
import { Slider } from "./ui/slider"
import { Activity } from "./Feedback"
import { notebookModel } from "@/lib/chat"
import { usageLabel, type TurnUsage } from "@/lib/token-usage"
import {
  contextCeiling,
  formatTokens as fmt,
  useContextPrefs,
  useUsage,
  type ContextInfo,
  type Preview,
} from "@/lib/context"

export function ContextButton({
  used,
  size,
  exact,
  phase,
  open,
}: {
  used: number
  size: number
  exact: boolean
  phase: string
  open: () => void
}) {
  const fraction = size ? used / size : 0
  const label = usageLabel(used, size, exact)
  const title =
    phase +
    ", " +
    (exact ? "" : "about ") +
    fmt(used) +
    (size ? " of " + fmt(size) : "") +
    " tokens"
  return (
    <Button
      variant="ghost"
      size="sm"
      className="context-button"
      data-level={fraction >= 1 ? "full" : fraction > 0.85 ? "close" : "ok"}
      onClick={open}
      aria-label={"Manage context, " + title}
      title={"Context window — " + title}
    >
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <circle
          cx="10"
          cy="10"
          r="7.5"
          pathLength="100"
          strokeDasharray="100"
          strokeDashoffset={100 - Math.min(fraction, 1) * 100}
          transform="rotate(-90 10 10)"
        />
      </svg>
      <span>{label}</span>
    </Button>
  )
}

import type { AgentBudgetSnapshot } from "@/lib/workspace-agent"

type Props = {
  model: string
  info?: ContextInfo
  hint?: number
  preview?: Preview
  currentUsage?: ReturnType<typeof useUsage>
  turn?: TurnUsage
  agentBudget?: AgentBudgetSnapshot
  startEditing?: boolean
  gated?: boolean
  resize?: (size: number, token: string) => Promise<boolean>
  close: () => void
}

function Amount({
  id,
  name,
  value,
  set,
  placeholder,
  invalid,
}: {
  id?: string
  name: string
  value: string
  set: (v: string) => void
  placeholder: string
  invalid: boolean
}) {
  return (
    <Input
      id={id}
      aria-label={name}
      className="ctx-value"
      inputMode="numeric"
      autoComplete="off"
      placeholder={placeholder}
      value={value}
      aria-invalid={invalid}
      maxLength={10}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => {
        const next = e.target.value.replace(/[,\s]/g, "")
        if (/^\d*$/.test(next)) set(next)
      }}
    />
  )
}

function cacheSize(bytes: number) {
  const mib = bytes / 2 ** 20
  return mib >= 1024 ? (mib / 1024).toFixed(1) + " GiB" : Math.ceil(mib) + " MiB"
}

type PromptCount = ReturnType<typeof useUsage>

function CountSource({ count, turn }: { count: PromptCount; turn?: TurnUsage }) {
  if (turn) return <small>{turn.exact ? "Measured" : "Estimated"}</small>
  if (count.exact) return <small>Measured</small>
  if (!count.used) return null
  if (!count.check) return <small>{count.checking ? "Counting…" : "Estimated"}</small>
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={count.checking}
      onClick={count.check}
      title="Send the draft and selected history to your Colab tokenizer"
    >
      {count.checking ? "Counting…" : count.failed ? "Retry count" : "Count on Colab"}
    </Button>
  )
}

function UsageOverview({
  turn,
  busy,
  count,
  target,
  limit,
  budgetOnly,
  agentBudget,
  adjust,
  close,
}: {
  turn?: TurnUsage
  busy: boolean
  count: PromptCount
  target: number
  limit: number
  budgetOnly: boolean
  agentBudget?: AgentBudgetSnapshot
  adjust: () => void
  close: () => void
}) {
  const [next, setNext] = useState(false)
  const shown = next && !busy ? undefined : turn
  const input = shown?.input ?? count.used
  const output = shown?.output ?? 0
  const capacity = shown?.size ?? target
  const used = input + output
  const exact = shown?.exact ?? (count.exact || input === 0)
  const free = Math.max(0, capacity - used)
  const maxReply = shown?.limit ?? limit
  const reached = shown?.outputExact && output === maxReply
  const windowFull = !budgetOnly && exact && !!capacity && used >= capacity
  const constrained = capacity > 0 && capacity - input < maxReply
  const promptFull = capacity > 0 && input >= capacity
  const available = constrained ? Math.max(0, capacity - input) : maxReply
  const ratio = (n: number) => "scaleX(" + (capacity ? Math.min(1, n / capacity) : 0) + ")"
  const number = (n: number, measured: boolean) => (!measured && n ? "≈" : "") + fmt(n)
  const phase = shown ? (busy ? "Current reply" : "Last reply") : "Next message"
  const replyLabel = windowFull
    ? "Context window full"
    : reached
      ? "Reply limit reached"
      : shown
        ? "Reply limit"
        : "Reply space"
  const replyAmount = shown
    ? number(output, shown.outputExact) + " / " + fmt(maxReply)
    : capacity
      ? number(available, !constrained || exact) + " tokens"
      : "Up to " + fmt(maxReply)
  let hint = "Reasoning and the answer share this limit."
  if (windowFull) hint = "Increase the window or include fewer turns."
  else if (promptFull) hint = "This message may be too long to fit."
  else if (constrained && !reached) {
    hint = shown
      ? "The window leaves " +
        number(available, shown.inputExact) +
        " tokens for reasoning and the answer."
      : "The window leaves less than your " + fmt(maxReply) + "-token reply limit."
  }
  return (
    <>
      <section className="ctx-usage" aria-label="Token usage">
        <div className="ctx-line ctx-phase">
          <span>{phase}</span>
          <CountSource count={count} turn={shown} />
        </div>
        <div className="ctx-total">
          {capacity ? (
            <>
              <strong>
                {usageLabel(used, capacity, exact)} <span>used</span>
              </strong>
              <span>
                {number(used, exact)} of {fmt(capacity)} tokens
              </span>
            </>
          ) : (
            <>
              <strong>
                {number(used, exact)} <span>tokens</span>
              </strong>
              <span>Size unknown</span>
            </>
          )}
        </div>
        {capacity > 0 && (
          <div aria-hidden="true" className="ctx-bar" data-full={used >= capacity}>
            <i style={{ transform: ratio(input) }} />
            {shown && <i style={{ transform: ratio(used) }} />}
          </div>
        )}
        <dl data-long={Math.max(input, output, free) >= 1000000}>
          <div>
            <dt>Chat input</dt>
            <dd>{number(input, shown?.inputExact ?? count.exact)}</dd>
          </div>
          {shown && (
            <div>
              <dt>Reply</dt>
              <dd>{number(output, shown.outputExact)}</dd>
            </div>
          )}
          <div>
            <dt>Remaining</dt>
            <dd>{capacity ? number(free, exact) : "—"}</dd>
          </div>
        </dl>
        {budgetOnly && !!capacity && (
          <p className="ctx-note">
            This is your planning budget. The server sets the actual limit.
          </p>
        )}
      </section>
      <section className="ctx-reply">
        <div className="ctx-line">
          <strong data-reached={windowFull || !!reached}>{replyLabel}</strong>
          <span>{replyAmount}</span>
        </div>
        <p className="ctx-note">{hint}</p>
      </section>
      {agentBudget && agentBudget.cumulative.totalTokens > 0 && (
        <section className="ctx-reply" aria-label="Last agent task token usage">
          <div className="ctx-line">
            <strong>Last agent run</strong>
            <span>
              {agentBudget.cumulative.exact ? "" : "≈"}
              {fmt(agentBudget.cumulative.totalTokens)} tokens
            </span>
          </div>
          <p className="ctx-note">
            Cumulative total across {agentBudget.cumulative.requests} model{" "}
            {agentBudget.cumulative.requests === 1 ? "request" : "requests"}
            {agentBudget.cumulative.cachedTokens ? `, ${fmt(agentBudget.cumulative.cachedTokens)} cached` : ""}
            {" "}({fmt(agentBudget.currentOccupancy)} current window; not resent in your next message).
          </p>
        </section>
      )}
      <div className="ctx-footer">
        {turn && !busy && (
          <Button variant="ghost" onClick={() => setNext(!next)}>
            {next ? (
              <>
                <ArrowLeft /> Last reply
              </>
            ) : (
              <>
                Next message <ArrowRight />
              </>
            )}
          </Button>
        )}
        {busy ? (
          <Button variant="outline" onClick={close}>
            Done
          </Button>
        ) : (
          <Button variant="outline" onClick={adjust}>
            Adjust limits
          </Button>
        )}
      </div>
    </>
  )
}

export function ContextManager({
  model,
  info,
  hint,
  preview,
  currentUsage,
  turn,
  agentBudget,
  startEditing,
  gated,
  resize,
  close,
}: Props) {
  const opener = useRef(document.activeElement)
  const { prefs, store } = useContextPrefs(model)
  const managed = !!preview?.connection.managedJob
  const external = !!preview && !managed && !notebookModel && info?.fixed !== false
  const fixed = !!info?.fixed && !!resize
  const auto = notebookModel && info?.fixed ? info.capacity : info?.auto
  const maximum = (notebookModel && info?.fixed ? info.capacity : info?.maximum) || hint
  const cap = maximum || contextCeiling
  const min = Math.min(128, cap)
  const initial =
    fixed && info.capacity !== auto
      ? info.capacity
      : fixed && prefs.size !== info.capacity
        ? 0
        : Math.min(prefs.size, cap)
  const [size, setSize] = useState(String(initial || ""))
  const [reply, setReply] = useState(String(prefs.reply || ""))
  const [turns, setTurns] = useState(String(prefs.turns || ""))
  const [password, setPassword] = useState("")
  const [pending, setPending] = useState(false)
  const [failure, fail] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const [editing, setEditing] = useState(
    !!startEditing ||
      !preview ||
      !!(
        currentUsage?.exact &&
        !turn &&
        (initial || auto) &&
        currentUsage.used >= (initial || auto || 0)
      ),
  )
  const unchanged = currentUsage && Number(turns) === prefs.turns
  const revised = useUsage(unchanged ? undefined : preview, Number(turns))
  const count = unchanged ? currentUsage : revised
  const target = size ? Number(size) : auto || 0
  const reload = fixed && target !== info.capacity
  const active = !!preview?.busy || pending
  const invalid = !!size && (target < min || target > cap)
  const invalidReply = !!reply && (Number(reply) < 1 || Number(reply) > cap)
  const invalidTurns = !!turns && (Number(turns) < 1 || Number(turns) > contextCeiling)
  const limit = Number(reply) || preview?.defaultReply || 2048
  const free = Math.max(0, target - count.used)
  const reserved = Math.min(free, limit)
  const overflow = !!target && count.used >= target
  const suggested = Math.min(cap, Math.ceil((count.used + limit) / 128) * 128)
  const canFit = !!maximum && suggested > target && suggested > count.used && !external
  const needToken = gated && reload
  const oldRuntime = managed && !info
  function changeView(edit: boolean) {
    if (!edit) {
      setSize(String(initial || ""))
      setReply(String(prefs.reply || ""))
      setTurns(String(prefs.turns || ""))
      setPassword("")
      fail(false)
    }
    setEditing(edit)
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
  }
  // Equal travel per doubling makes 4K as easy to select as 128K.
  const scaleMax = maximum || Math.max(131072, Math.min(cap, initial))
  const steps = Math.max(1, Math.round(Math.log2(scaleMax / min) * 8))
  const position =
    target >= scaleMax ? steps : Math.max(0, Math.round(Math.log2((target || min) / min) * 8))
  async function apply() {
    if (active || invalid || invalidReply || invalidTurns || (needToken && !password.trim())) return
    if (reload) {
      setPending(true)
      const success = await resize!(Number(size), password.trim()).catch(() => false)
      setPending(false)
      if (!success) {
        fail(true)
        return
      }
    }
    store({ size: Number(size), reply: Number(reply), turns: Number(turns) })
    close()
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !pending) close()
      }}
    >
      <DialogContent
        className="context-manager"
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.target as HTMLElement).focus()
        }}
        onCloseAutoFocus={(e) => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) {
            e.preventDefault()
            opener.current.focus({ preventScroll: true })
          }
        }}
      >
        <div className="ctx-heading">
          <DialogTitle ref={heading} tabIndex={-1}>
            {editing && preview ? "Adjust limits" : "Context window"}
          </DialogTitle>
          <p className="truncate" title={model}>
            {model.split("/").pop()}
          </p>
        </div>
        {preview && (!editing || preview.busy) ? (
          <UsageOverview
            turn={turn}
            agentBudget={agentBudget}
            busy={preview.busy}
            count={count}
            target={target}
            limit={limit}
            budgetOnly={external}
            adjust={() => changeView(true)}
            close={close}
          />
        ) : (
          <>
            <section className="ctx-size" inert={pending}>
              {preview && count.used > 0 && (
                <div className="ctx-line ctx-phase ctx-preview">
                  <span>
                    Chat input{!count.exact ? " ≈" : " "}
                    {fmt(count.used)} tokens
                  </span>
                  <CountSource count={count} />
                </div>
              )}
              <div className="ctx-line">
                <label htmlFor="ctx-window">Window size</label>
                <div className="ctx-tools">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-pressed={!size}
                    onClick={() => setSize("")}
                  >
                    Auto
                  </Button>
                  <Amount
                    id="ctx-window"
                    name="Context tokens"
                    value={size}
                    set={setSize}
                    invalid={invalid}
                    placeholder={auto ? fmt(auto) : "Auto"}
                  />
                </div>
              </div>
              <Slider
                aria-label="Window size"
                aria-valuetext={target ? fmt(target) + " tokens" : "Automatic"}
                min={0}
                max={steps}
                value={[position]}
                step={1}
                onValueChange={([tick]) =>
                  setSize(
                    String(
                      tick === steps
                        ? scaleMax
                        : Math.min(scaleMax, Math.round((min * 2 ** (tick / 8)) / 16) * 16),
                    ),
                  )
                }
              />
              <div className="ctx-scale">
                <button onClick={() => setSize(String(min))}>{fmt(min)}</button>
                {info?.cacheBytesPerToken && !invalid && target > 0 ? (
                  <span title="Estimated key and value cache at this window size">
                    ~{cacheSize(info.cacheBytesPerToken * target)} cache
                  </span>
                ) : null}
                <button onClick={() => setSize(String(scaleMax))}>
                  {maximum ? "Max " : ""}
                  {fmt(scaleMax)}
                </button>
              </div>
              {!maximum && (
                <p className="ctx-note">
                  {external
                    ? "Server limit unknown. Set a budget for estimates."
                    : preview
                      ? "Model limit unknown. Check the model card."
                      : "Mistl checks the model limit when it loads."}
                </p>
              )}
              {external && maximum && (
                <p className="ctx-note">
                  Your server controls the window. This budget is an estimate.
                </p>
              )}
            </section>
            <section className="ctx-options" inert={pending}>
              <div className="ctx-line">
                <label htmlFor="ctx-reply">
                  Reply limit<small>Includes reasoning</small>
                </label>
                <Amount
                  id="ctx-reply"
                  name="Reply limit in tokens"
                  value={reply}
                  set={setReply}
                  placeholder={preview ? fmt(preview.defaultReply) : "Default"}
                  invalid={invalidReply}
                />
              </div>
              <div className="ctx-line">
                <label htmlFor="ctx-history">
                  Chat history<small>Turns including your next message</small>
                </label>
                <Amount
                  id="ctx-history"
                  name="Recent turns"
                  value={turns}
                  set={setTurns}
                  placeholder="All"
                  invalid={invalidTurns}
                />
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setTurns("")
                  setReply("")
                }}
              >
                <RotateCcw /> Reset reply and history
              </Button>
            </section>
            <div className="ctx-actions">
              {invalid || invalidReply || invalidTurns ? (
                <p role="alert">
                  {invalid
                    ? `Enter ${fmt(min)} to ${fmt(cap)} tokens.`
                    : invalidTurns
                      ? "Enter at least one turn or leave it blank."
                      : `Set a reply limit between 1 and ${fmt(cap)}.`}
                </p>
              ) : preview && target > 0 && reserved < limit ? (
                <div className="ctx-fit">
                  {overflow ? (
                    <p role="alert">
                      {!count.exact
                        ? "This message may be too long to fit."
                        : canFit
                          ? "No room for a reply."
                          : "Shorten your message or include fewer turns."}
                    </p>
                  ) : (
                    <p className="ctx-note">
                      {!count.exact && "≈"}
                      {fmt(reserved)} tokens left for the reply.
                    </p>
                  )}
                  {canFit && (
                    <Button variant="ghost" size="sm" onClick={() => setSize(String(suggested))}>
                      Use {fmt(suggested)}
                    </Button>
                  )}
                </div>
              ) : null}
              {oldRuntime ? (
                <p className="ctx-note">
                  Relaunch this model from the library to enable context controls.
                </p>
              ) : reload ? (
                <p className="ctx-note">
                  Reloads on the same device. Larger windows need more memory.
                </p>
              ) : !preview && size ? (
                <p className="ctx-note">Larger windows need more memory.</p>
              ) : null}
              {needToken && (
                <Input
                  aria-label="Hugging Face read token"
                  type="password"
                  autoComplete="off"
                  placeholder="Hugging Face read token"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
              {failure && <p role="alert">Couldn’t reload. Check Runtime and try again.</p>}
              <div className="ctx-footer">
                {preview && !startEditing && (
                  <Button variant="ghost" disabled={pending} onClick={() => changeView(false)}>
                    Cancel
                  </Button>
                )}
                <Button
                  disabled={
                    active ||
                    invalid ||
                    invalidTurns ||
                    invalidReply ||
                    !!(needToken && !password.trim())
                  }
                  onClick={() => void apply()}
                >
                  {pending ? (
                    <Activity label="Reloading" />
                  ) : reload ? (
                    "Reload model"
                  ) : (
                    "Save for this model"
                  )}
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function LibraryContext({ model, maximum }: { model: string; maximum?: number }) {
  const [open, toggle] = useState(false)
  const { prefs } = useContextPrefs(model)
  return (
    <div>
      <Button variant="ghost" className="compute-line" onClick={() => toggle(true)}>
        Context window{" "}
        <span className="compute-muted">{prefs.size ? fmt(prefs.size) : "Auto"}</span>
        <ChevronDown className="caret -rotate-90" />
      </Button>
      {open && <ContextManager model={model} hint={maximum} close={() => toggle(false)} />}
    </div>
  )
}
