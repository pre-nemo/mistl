import { useRef, useState } from "react"
import { ChevronDown, RotateCcw } from "lucide-react"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import { Input } from "./ui/input"
import { Slider } from "./ui/slider"
import { Disclosure } from "./ComputeControls"
import { Activity } from "./Feedback"
import { notebookModel } from "@/lib/chat"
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
  open,
}: {
  used: number
  size: number
  exact: boolean
  open: () => void
}) {
  const fraction = size ? used / size : 0
  const label = size ? Math.min(100, Math.floor(fraction * 100)) + "%" : "Context"
  const title = (exact ? "" : "About ") + fmt(used) + (size ? " of " + fmt(size) : "") + " tokens"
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

type Props = {
  model: string
  info?: ContextInfo
  hint?: number
  preview?: Preview
  currentUsage?: ReturnType<typeof useUsage>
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

export function ContextManager({
  model,
  info,
  hint,
  preview,
  currentUsage,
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
          <DialogTitle>Context window</DialogTitle>
          <p className="truncate" title={model}>
            {model.split("/").pop()}
          </p>
        </div>
        {preview && (
          <section className="ctx-usage" aria-label="Token usage">
            <div className="ctx-line">
              <span>{count.exact ? "Prompt tokens" : "Estimated tokens"}</span>
              {count.check ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={count.checking}
                  onClick={count.check}
                  title="Send the draft and selected history to your Colab tokenizer"
                >
                  {count.checking ? "Counting…" : count.failed ? "Retry count" : "Count on Colab"}
                </Button>
              ) : count.exact ? (
                <small>Tokenizer</small>
              ) : null}
            </div>
            <div aria-hidden="true" className="ctx-bar" data-full={overflow}>
              <i
                style={{
                  transform: "scaleX(" + (target ? Math.min(1, count.used / target) : 0) + ")",
                }}
              />
              <i
                style={{
                  transform:
                    "scaleX(" + (target ? Math.min(1, (count.used + reserved) / target) : 0) + ")",
                }}
              />
            </div>
            <dl>
              <div>
                <dt>Input</dt>
                <dd>{fmt(count.used)}</dd>
              </div>
              <div>
                <dt>Reply space</dt>
                <dd>{target ? fmt(reserved) : "—"}</dd>
              </div>
              <div>
                <dt>Free</dt>
                <dd>{target ? fmt(free - reserved) : "—"}</dd>
              </div>
            </dl>
          </section>
        )}
        <section className="ctx-size">
          <div className="ctx-line">
            <label htmlFor="ctx-window">Window size</label>
            <div className="ctx-tools">
              <Button variant="ghost" size="sm" aria-pressed={!size} onClick={() => setSize("")}>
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
            <p className="ctx-note">Your server controls the window. This budget is an estimate.</p>
          )}
        </section>
        <div className="ctx-options">
          <Disclosure
            title="History & replies"
            summary={turns === "1" ? "Latest turn" : turns ? "Last " + turns : "All turns"}
          >
            <div className="ctx-line">
              <div>
                Recent turns<small>Includes your next message</small>
              </div>
              <Amount
                name="Recent turns"
                value={turns}
                set={setTurns}
                placeholder="All"
                invalid={invalidTurns}
              />
            </div>
            <div className="ctx-line">
              <div>
                Reply limit<small>Blank uses Settings</small>
              </div>
              <Amount
                name="Reply limit in tokens"
                value={reply}
                set={setReply}
                placeholder={preview ? fmt(preview.defaultReply) : "Default"}
                invalid={invalidReply}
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
              <RotateCcw />
              Reset limits
            </Button>
          </Disclosure>
        </div>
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
                  {canFit ? "No room for a reply." : "Shorten your message or include fewer turns."}
                </p>
              ) : (
                <p className="ctx-note">{fmt(reserved)} tokens left for the reply.</p>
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
            <p className="ctx-note">Reloads on the same device. Larger windows need more memory.</p>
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
          <Button
            disabled={
              active || invalid || invalidTurns || invalidReply || !!(needToken && !password.trim())
            }
            onClick={() => void apply()}
          >
            {pending ? (
              <Activity label="Reloading" />
            ) : preview?.busy ? (
              "Waiting for reply"
            ) : reload ? (
              "Reload model"
            ) : (
              "Save for this model"
            )}
          </Button>
        </div>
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
