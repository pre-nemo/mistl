import { Activity, Issue, Notice } from "./Feedback"
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown, Monitor } from "lucide-react"
import { DropdownMenu as Menu, Switch } from "radix-ui"
import type { ColabController, ColabGpuSpec, ColabStatus } from "@/lib/colab"
import { GiB, type Platform } from "@/lib/models"
import { Button } from "./ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu"
export {
  ComputeMark,
  cachedHostOs,
  detectHostOs,
  rememberHostOs,
  type HostOs,
} from "./ComputeMark"

export function ColabMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="3.4"
      className={className}
    >
      <path d="M13 5a7 7 0 1 0 0 10M16 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0" />
    </svg>
  )
}

export function GoogleMark() {
  return (
    <svg viewBox="0 0 18 18" className="size-4" aria-hidden>
      <path
        fill="currentColor"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z"
      />
      <path
        fill="currentColor"
        opacity=".82"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.33-1.58-5.04-3.7H.96v2.33A9 9 0 0 0 9 18Z"
      />
      <path
        fill="currentColor"
        opacity=".66"
        d="M3.96 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.28-1.72V4.95H.96a9 9 0 0 0 0 8.1l3-2.33Z"
      />
      <path
        fill="currentColor"
        opacity=".9"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3 2.33C4.67 5.16 6.66 3.58 9 3.58Z"
      />
    </svg>
  )
}

export function Targets({
  source,
  choose,
  disabled,
}: {
  source: Platform
  choose: (p: Platform) => void
  disabled?: boolean
}) {
  return (
    <div className="targets" data-source={source} role="group" aria-label="Run on">
      {(["Colab", "Local"] as const).map((p) => (
        <Button
          key={p}
          disabled={disabled}
          variant="ghost"
          aria-pressed={source === p}
          onClick={() => choose(p)}
        >
          {p === "Colab" ? <ColabMark /> : <Monitor />}
          {p === "Colab" ? "Google Colab" : "Local"}
        </Button>
      ))}
    </div>
  )
}

export function Disclosure({
  title,
  summary,
  children,
}: {
  title: string
  summary?: ReactNode
  children: ReactNode
}) {
  const [open, toggle] = useState(false)
  const region = useId()
  const fold = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) fold.current?.scrollIntoView({ block: "nearest" })
  }, [open])
  return (
    <div className="fold" data-open={open} ref={fold}>
      <Button
        type="button"
        variant="ghost"
        aria-controls={open ? region : undefined}
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        {title}
        <span className="fold-summary truncate">{!open && summary}</span>
        <ChevronDown className="caret" />
      </Button>
      {open && (
        <div className="fold-body" id={region}>
          {children}
        </div>
      )}
    </div>
  )
}

export function Meter({ ratio }: { ratio: number }) {
  return (
    <div className="usage-track" aria-hidden>
      <i style={{ transform: "scaleX(" + Math.max(0, Math.min(1, ratio)) + ")" }} />
    </div>
  )
}

export function GoogleSignIn({
  colab,
  compact = false,
}: {
  colab: ColabController
  compact?: boolean
}) {
  const { accountLoading, accountError, account, authPending, authError, authUrl } = colab
  if (!account?.signedIn && accountLoading && !authPending)
    return (
      <div className="account-wait">
        <Activity label="Checking Google account" />
      </div>
    )
  return (
    <div className="google-signin">
      {authPending ? (
        <Activity label="Waiting for Google" />
      ) : authError?.includes("cancelled") ? (
        <Notice status title="Sign-in cancelled" />
      ) : authError || accountError ? (
        <Issue message={authError || accountError} context="account" />
      ) : (
        compact && <p>Use your Colab GPU to chat in Mistl.</p>
      )}
      {authPending ? (
        <div className="flex gap-2">
          {authUrl ? (
            <Button asChild variant="outline" className="grow">
              <a href={authUrl} target="_blank" rel="noreferrer">
                Open Google
              </a>
            </Button>
          ) : (
            <Button disabled className="grow">
              Opening Google…
            </Button>
          )}
          <Button variant="ghost" onClick={colab.cancelSignIn}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button onClick={colab.signIn} className="compute-primary">
          <GoogleMark />
          Sign in with Google
        </Button>
      )}
      {accountError && !authPending && (
        <Button variant="ghost" onClick={() => void colab.refreshAccount()}>
          Check again
        </Button>
      )}
    </div>
  )
}

function available(spec: ColabGpuSpec) {
  return (
    spec.eligible !== false &&
    (spec.standardEligible !== false || (spec.highMemSupported && spec.highMemEligible !== false))
  )
}

export function gpuSelection(colab: ColabController) {
  const specs = colab.account?.gpus || []
  const gpu = specs.find((s) => s.id === colab.selectedGpu && available(s)) || specs.find(available)
  const supportsHigh = !!gpu?.highMemSupported && gpu.highMemEligible !== false
  const highOnly = supportsHigh && gpu?.standardEligible === false
  return {
    gpu,
    eligibleGpus: specs.filter(available),
    supportsHigh,
    highOnly,
    highMem: highOnly || (supportsHigh && colab.highMem),
  }
}

export function ColabCredit({ colab }: { colab: ColabController }) {
  const { status, account } = colab
  const balance = (status.hasRuntime ? status.ccu?.balance : null) ?? account?.ccu?.balance
  if (balance == null) return null
  return (
    <span className="credit" title="Remaining compute units">
      <svg
        aria-hidden
        width="14"
        height="14"
        viewBox="0 0 16 16"
        stroke="currentColor"
        fill="none"
        strokeWidth="1.35"
      >
        <ellipse cx="8" cy="4" rx="5.5" ry="2.25" />
        <path d="M2.5 4v7.75c0 3 11 3 11 0V4M2.5 8c0 3 11 3 11 0" />
      </svg>
      {balance.toLocaleString("en", { maximumFractionDigits: 2 })} CU
    </span>
  )
}

export function GpuPicker({
  colab,
  showAccount = false,
}: {
  colab: ColabController
  showAccount?: boolean
}) {
  const { gpu } = gpuSelection(colab)
  const gpus = colab.account?.gpus || []
  const unverified = colab.account?.specsVerified === false
  const max = Math.max(1, ...gpus.map((g) => g.vramGiB ?? 0))
  return (
    <div className="gpu-field">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            className="compute-line"
            title={unverified ? "Availability checked when you run" : undefined}
            disabled={colab.pendingAction || !gpus.length}
          >
            GPU <span className="gpu-value">{gpu?.fullName || gpu?.label || "Unavailable"}</span>
            {gpu?.vramGiB && <span className="compute-muted">{gpu.vramGiB} GB</span>}
            <ChevronDown className="caret" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="gpu-menu" align="end" aria-label="Colab GPU">
          {showAccount && (
            <Menu.Label className="gpu-menu-head">
              <span>Google Colab{colab.account?.tier ? " " + colab.account.tier : ""}</span>
              <ColabCredit colab={colab} />
            </Menu.Label>
          )}
          <Menu.RadioGroup value={gpu?.id || ""} onValueChange={colab.setSelectedGpu}>
            {gpus.map((g) => (
              <Menu.RadioItem
                data-slot="dropdown-menu-item"
                key={g.id}
                value={g.id}
                textValue={g.label}
                disabled={!available(g)}
              >
                <span>{g.label}</span>
                {g.vramGiB != null ? <Meter ratio={g.vramGiB / max} /> : <span />}
                <span>{!available(g) ? "Unavailable" : g.vramGiB ? g.vramGiB + " GB" : "—"}</span>
                <Menu.ItemIndicator>
                  <Check />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
          {unverified && (
            <div className="gpu-availability">
              <span>Availability checked on Run</span>
              <Menu.Item
                data-slot="dropdown-menu-item"
                disabled={colab.accountLoading}
                onSelect={(e) => {
                  e.preventDefault()
                  void colab.refreshAccount()
                }}
              >
                {colab.accountLoading ? <Activity label="Checking" /> : "Refresh"}
              </Menu.Item>
            </div>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {colab.accountError ? (
        <Issue
          message={colab.accountError}
          context="account"
          retry={() => void colab.refreshAccount()}
        />
      ) : (
        !gpu && (
          <Notice
            title="No GPUs available"
            hint="Check again later or run locally."
            action={
              <Button
                size="sm"
                variant="outline"
                disabled={colab.accountLoading}
                onClick={() => void colab.refreshAccount()}
              >
                {colab.accountLoading ? <Activity label="Checking" /> : "Refresh"}
              </Button>
            }
          />
        )
      )}
    </div>
  )
}

export function IdleRelease({ colab, live = false }: { colab: ColabController; live?: boolean }) {
  const minutes = live ? (colab.status.idleMinutes ?? 0) : colab.idleMinutes
  const deadline = live ? colab.status.releaseAt : null
  const left = deadline ? Math.max(1, Math.ceil((deadline - Date.now()) / 60_000)) : null
  return (
    <div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            className="compute-line"
            disabled={colab.pendingAction || (live && colab.status.phase !== "ready")}
          >
            Auto-release
            <span className="compute-muted tabular-nums">
              {!minutes ? "Off" : left ? `In ${left} min` : `${minutes} min idle`}
            </span>
            <ChevronDown className="caret" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="idle-menu"
          aria-label="Release GPU after inactivity"
        >
          <Menu.Label className="gpu-menu-head">Release GPU when idle</Menu.Label>
          <Menu.RadioGroup
            value={String(minutes)}
            onValueChange={(v) => void colab.changeIdle(Number(v), live)}
          >
            {[5, 10, 30, 0].map((value) => (
              <Menu.RadioItem data-slot="dropdown-menu-item" key={value} value={String(value)}>
                {value ? value + " minutes" : "Keep running"}
                <Menu.ItemIndicator>
                  <Check />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export function HighRam({ colab }: { colab: ColabController }) {
  const { highOnly, highMem, supportsHigh } = gpuSelection(colab)
  if (!supportsHigh) return null
  return (
    <div className="compute-pair ram-choice">
      <div>
        High-RAM<small>{highOnly ? "Required for this GPU" : "Extra system memory"}</small>
      </div>
      <Switch.Root
        data-slot="switch"
        aria-label="High-RAM"
        checked={highMem}
        disabled={highOnly || colab.pendingAction}
        onCheckedChange={colab.setHighMem}
      >
        <Switch.Thumb />
      </Switch.Root>
    </div>
  )
}

export function RuntimeLogs({ status }: { status: ColabStatus }) {
  const logs = Array.isArray(status.logs) ? status.logs : []
  if (!logs.length && !status.download?.file && !status.detail) return null
  return (
    <Disclosure title="Runtime logs">
      <pre className="runtime-logs" tabIndex={0}>
        {[
          status.download?.file || status.detail,
          ...logs
            .slice()
            .reverse()
            .map((l) => l.line),
        ]
          .filter(Boolean)
          .join("\n")}
      </pre>
    </Disclosure>
  )
}

const phases = {
  allocating: "Requesting a GPU",
  connecting: "Connecting to Colab",
  setup: "Getting things ready",
  downloading: "Downloading model",
  loading: "Loading into memory",
}
function bytes(value: number) {
  return value >= GiB ? (value / GiB).toFixed(2) + " GiB" : (value / 2 ** 20).toFixed(1) + " MiB"
}
export function LaunchProgress({ status }: { status: ColabStatus }) {
  const { phase, download } = status
  const dl = phase === "downloading" ? download : null
  const ratio =
    dl && dl.totalBytes && dl.totalBytes > 0
      ? Math.max(0, Math.min(1, dl.downloadedBytes / dl.totalBytes))
      : null
  const step = phase === "setup" ? 2 : phase === "downloading" ? 3 : phase === "loading" ? 4 : 1
  return (
    <div className="colab-progress" role="group" aria-label="Starting model">
      <div className="compute-pair" role="status" aria-atomic="true">
        <span key={phase} className="stage-name">
          {phase in phases ? phases[phase as keyof typeof phases] : "Preparing model"}
        </span>
        <span className="compute-muted">Step {step} of 4</span>
      </div>
      <div className="stage-rail" aria-hidden>
        {[1, 2, 3, 4].map((n) => (
          <i key={n} data-stage={n === step ? "active" : n < step ? "done" : "next"}>
            <span />
          </i>
        ))}
      </div>
      {dl && (
        <div
          className="transfer"
          role="progressbar"
          aria-label="Current file"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={ratio == null ? undefined : Math.floor(ratio * 100)}
        >
          <div className="compute-pair">
            <strong>
              {ratio === null ? bytes(dl.downloadedBytes) : Math.floor(ratio * 100) + "%"}
            </strong>
            {!!dl.speedBps && dl.speedBps > 0 && <span>{bytes(dl.speedBps)}/s</span>}
          </div>
          {ratio !== null && dl.totalBytes != null && (
            <>
              {/* Each file has its own scale. Never animate backward from a previous file. */}
              <Meter key={dl.file} ratio={ratio} />
              <small>
                {dl.file && "Current file "}
                {bytes(dl.downloadedBytes)} of {bytes(dl.totalBytes)}
              </small>
            </>
          )}
        </div>
      )}
    </div>
  )
}
