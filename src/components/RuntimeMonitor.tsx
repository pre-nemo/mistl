import { Activity, Notice, Issue, RuntimeSignal } from "./Feedback"
import { useEffect, useState, useRef } from "react"
import { X } from "lucide-react"
import { Dialog } from "radix-ui"
import { GiB, api, gib, type Device, type Platform } from "@/lib/models"
import { googleSignInRequired, isColabStarting, type ColabController } from "@/lib/colab"
import type { LocalRunner } from "./library/use-runtime"
import { ModelMark } from "./library/ModelMark"
import {
  ComputeMark,
  Disclosure,
  GoogleSignIn,
  IdleRelease,
  LaunchProgress,
  Meter,
  RuntimeLogs,
  cachedHostOs,
  rememberHostOs,
  type HostOs,
} from "./ComputeControls"
import { Button } from "./ui/button"

function formatElapsed(startedAt: number | null | undefined, now: number) {
  if (!startedAt) return "00:00"
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n: number) => String(n).padStart(2, "0")
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function Elapsed({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const elapsed = formatElapsed(start, now)
  return (
    <time aria-label={"Runtime duration " + elapsed} title="Runtime duration">
      {elapsed}
    </time>
  )
}

function ModelIdentity({ id }: { id: string }) {
  const split = id.lastIndexOf("/")
  return (
    <div className="runtime-model">
      <ModelMark id={id} />
      <div>
        <strong>{id.slice(split + 1)}</strong>
        {split > 0 && <span>{id.slice(0, split)}</span>}
      </div>
    </div>
  )
}

function Resource({
  label,
  used,
  total,
}: {
  label: string
  used?: number | null
  total?: number | null
}) {
  if (used == null || !total) return null
  const ratio = used / total
  return (
    <div className="resource" data-high={ratio >= 0.9}>
      <div className="compute-pair">
        {label}
        <span>
          {(used / GiB).toFixed(1)} <em>/ {gib(total)}</em>
        </span>
      </div>
      <Meter ratio={ratio} />
    </div>
  )
}

// Each tick is 2% of measured utilization. Keep the reading in text as well.
function LoadGauge({ value, gpu }: { value: number; gpu: boolean }) {
  const device = gpu ? "GPU" : "CPU"
  const percent = Math.round(Math.min(100, Math.max(0, value)))
  return (
    <div
      className="load-gauge"
      role="meter"
      aria-label={device + " usage"}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <svg
        viewBox="0 0 100 100"
        aria-hidden
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      >
        {Array.from({ length: 50 }, (_, i) => (
          <path
            key={i}
            transform={"rotate(" + i * 7.2 + " 50 50)"}
            d="M50 4v7"
            opacity={i < Math.round(percent / 2) ? 1 : 0.15}
          />
        ))}
      </svg>
      <strong>{percent}%</strong>
      <small>{device}</small>
    </div>
  )
}

export function RuntimeMonitor({
  open,
  onClose,
  colab,
  localRunner,
  provider,
  busy,
  onSwitchModel,
  chatVisible,
  connected,
}: {
  open: boolean
  onClose: () => void
  colab: ColabController
  localRunner: LocalRunner
  provider: Platform
  busy: boolean
  onSwitchModel: (p: Platform) => void
  chatVisible: boolean
  connected: boolean
}) {
  const [wide, setWide] = useState(() => matchMedia("(min-width: 1200px)").matches)
  const [confirm, setConfirm] = useState(false)
  const [localOs, setLocalOs] = useState<HostOs | null>(cachedHostOs)
  const trigger = useRef<HTMLElement | null>(null)
  const dock = wide && chatVisible
  const cloud = provider === "Colab"
  const { status } = colab
  const session = cloud ? status : localRunner.runtime
  const phase = session.phase
  const failed = phase === "disconnected" || phase === "failed"
  const starting = cloud ? isColabStarting(status.phase) : localRunner.running && phase !== "ready"
  const ready = phase === "ready" || phase === "generating"
  const stats = cloud ? status.stats : localRunner.stats
  const pending = cloud ? colab.pendingAction : localRunner.pending
  const ccu = cloud ? status.ccu || colab.account?.ccu : null
  const tier = cloud ? status.tier || colab.account?.tier : null
  const failure = cloud ? colab.actionError || colab.statusError || status.error : localRunner.error
  const authRequired = cloud && !!failure && googleSignInRequired(failure)
  const error = authRequired ? "" : failure
  const device =
    stats?.gpuName ||
    (cloud ? status.gpuName || status.accelerator : localRunner.runtime.device?.toUpperCase()) ||
    (cloud ? "Colab GPU" : "Local model")
  const active = phase === "generating" || (connected && busy) || stats?.generating
  const reconnecting = cloud && (phase === "reconnecting" || !!colab.statusError)
  const offline = failed || (!cloud && !!failure)
  const stale = offline || reconnecting
  const util = stale ? null : (stats?.gpuUtil ?? stats?.cpuPct)
  const stateLabel = offline
    ? cloud && status.autoReleased
      ? "Released"
      : cloud && status.hasRuntime
        ? "Check GPU"
        : "Offline"
    : reconnecting
      ? "Reconnecting"
      : starting
        ? "Starting"
        : active
          ? "Generating"
          : ready
            ? "Ready"
            : "Connecting"
  const retry =
    cloud &&
    failed &&
    status.canResume &&
    !status.hasRuntime &&
    colab.account?.signedIn &&
    status.lastLaunch
  const release = cloud ? "Release GPU" : "Stop model"
  const details = {
    "System memory": cloud && status.highMem ? "High-RAM" : null,
    "GPU temperature": stats?.gpuTemp != null ? stats.gpuTemp + " °C" : null,
    "GPU power":
      stats?.gpuPower != null
        ? stats.gpuPower + (stats.gpuPowerLimit ? " / " + stats.gpuPowerLimit : "") + " W"
        : null,
    "CPU usage": stats?.cpuPct != null ? stats.cpuPct + "%" : null,
    "First token": stats?.ttftMs != null ? Math.round(stats.ttftMs) + " ms" : null,
    "Tokens generated": stats?.generatedTokens?.toLocaleString(),
    Replies: stats?.totalReplies,
    Sessions: ccu?.activeAssignments,
    Weights: session.variant || null,
  }

  useEffect(() => {
    const query = matchMedia("(min-width: 1200px)")
    const changed = () => setWide(query.matches)
    query.addEventListener("change", changed)
    return () => query.removeEventListener("change", changed)
  }, [])
  useEffect(() => {
    setConfirm(false)
  }, [open, provider, session.job, failed])
  useEffect(() => {
    if (!open || cloud || localOs) return
    const controller = new AbortController()
    api<Device>("device", { refresh: false }, controller.signal)
      .then((info) => {
        if (!controller.signal.aborted) setLocalOs(rememberHostOs(info.system))
      })
      .catch(() => {})
    return () => controller.abort()
  }, [open, cloud, localOs])
  const end = () => {
    if (cloud) void (starting ? colab.cancelLaunch() : colab.releaseRuntime())
    else localRunner.stop()
  }
  return (
    <Dialog.Root
      modal={!dock}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="runtime-shade" />
        <Dialog.Content
          aria-describedby={undefined}
          className="runtime-monitor"
          data-docked={dock}
          onInteractOutside={(e) => {
            if (dock) e.preventDefault()
          }}
          onOpenAutoFocus={(e) => {
            trigger.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null
            if (dock) e.preventDefault()
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (
              !dock ||
              document.activeElement === document.body ||
              document.activeElement?.closest(".runtime-monitor")
            )
              trigger.current?.focus({ preventScroll: true })
          }}
        >
          <div className="runtime-head">
            <Dialog.Title>Runtime</Dialog.Title>
            <Dialog.Close asChild>
              <Button size="icon" variant="ghost" className="icon" aria-label="Close runtime">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <div className="runtime-scroll" key={provider + session.job}>
            <section className="runtime-identity">
              <div className="runtime-overview">
                <div className="min-w-0">
                  <p>{cloud ? "Google Colab" + (tier ? " " + tier : "") : "This computer"}</p>
                  <h3 data-long={device.length > 15}>{device}</h3>
                  <div className="runtime-state">
                    <span
                      role="status"
                      data-state={offline ? "offline" : ready && !stale ? "live" : "waiting"}
                    >
                      <RuntimeSignal offline={offline} />
                      {stateLabel}
                    </span>
                    {session.startedAt != null && !stale && <Elapsed start={session.startedAt} />}
                  </div>
                </div>
                {util != null ? (
                  <LoadGauge value={util} gpu={stats?.gpuUtil != null} />
                ) : (
                  <ComputeMark
                    local={!cloud}
                    signedIn={!!colab.account?.signedIn}
                    user={colab.account?.auth?.user}
                    os={localOs}
                  />
                )}
              </div>
              {session.id && <ModelIdentity id={session.id} />}
            </section>
            {cloud && colab.statusError ? (
              <Notice status title="Reconnecting to Mistl" hint="Your GPU may still be running." />
            ) : cloud && status.autoReleased && !error ? (
              <Notice status title={status.detail} />
            ) : authRequired && !colab.account?.signedIn ? (
              <GoogleSignIn colab={colab} />
            ) : (
              error &&
              !confirm && (
                <Issue
                  message={error}
                  context={failed && cloud ? "launch" : "session"}
                  retry={cloud ? undefined : localRunner.retry}
                />
              )
            )}
            {ready && !stats && !error && !stale && !(cloud && status.monitorUnavailable) && (
              <div className="metrics-wait">
                <Activity label="Reading usage" />
              </div>
            )}
            {starting && cloud && !stale && <LaunchProgress status={status} />}
            {ccu && (
              <dl className="runtime-cost" aria-label="Colab compute units">
                <div>
                  <dt>{stale ? "Last balance" : "Colab balance"}</dt>
                  <dd>
                    {ccu.balance.toLocaleString("en", { maximumFractionDigits: 2 })} <span>CU</span>
                  </dd>
                </div>
                {ccu.burnRateHourly != null && (
                  <div>
                    <dt>{stale ? "Last hourly rate" : "Account usage"}</dt>
                    <dd>
                      {ccu.burnRateHourly.toLocaleString("en", { maximumFractionDigits: 3 })}{" "}
                      <span>CU/h</span>
                    </dd>
                  </div>
                )}
              </dl>
            )}
            {!stale && stats && (
              <div className="resources">
                <Resource label="GPU memory" used={stats.vramUsed} total={stats.vramTotal} />
                <Resource label="System RAM" used={stats.ramUsed} total={stats.ramTotal} />
                <Resource label="Disk" used={stats.diskUsed} total={stats.diskTotal} />
                {stats.tokensPerSec != null && (
                  <div className="compute-pair">
                    Reply speed<span>{Number(stats.tokensPerSec.toFixed(1))} tok/s</span>
                  </div>
                )}
              </div>
            )}
            <div className="compute-group">
              {cloud && ready && !stale && <IdleRelease colab={colab} live />}
              {Object.values(details).some((v) => v != null) && (
                <Disclosure title="Technical details">
                  <dl className="model-specs">
                    {Object.entries(details).map(
                      ([k, v]) =>
                        v != null && (
                          <div key={k}>
                            <dt>{k}</dt>
                            <dd>{v}</dd>
                          </div>
                        ),
                    )}
                  </dl>
                </Disclosure>
              )}
              {cloud && <RuntimeLogs status={status} />}
            </div>
          </div>
          <div className="runtime-actions">
            {confirm ? (
              <div className="mon-confirm">
                {error && <Issue message={error} context="session" />}
                <p>{cloud ? "End Colab runtime and stop GPU billing?" : "Stop the local model?"}</p>
                <div>
                  <Button variant="ghost" disabled={pending} onClick={() => setConfirm(false)}>
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={pending || busy || phase === "generating"}
                    onClick={end}
                  >
                    {pending ? <Activity label={cloud ? "Releasing" : "Stopping"} /> : release}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {retry && (
                  <Button
                    className="compute-primary"
                    disabled={pending || busy}
                    onClick={colab.restart}
                  >
                    {pending ? <Activity label="Starting" /> : "Run again on " + retry.accelerator}
                  </Button>
                )}
                {ready && (!connected || !chatVisible) && (
                  <Button
                    className="compute-primary"
                    disabled={busy}
                    onClick={cloud ? colab.openChat : localRunner.chat}
                  >
                    Open chat
                  </Button>
                )}
                <div>
                  {!starting && (
                    <Button
                      variant="outline"
                      disabled={busy || pending}
                      onClick={() => onSwitchModel(provider)}
                    >
                      {failed ? "Choose model" : "Switch model"}
                    </Button>
                  )}
                  {(!failed || status.hasRuntime || !cloud) && (
                    <Button
                      variant="ghost"
                      className="end-runtime"
                      disabled={busy || pending || phase === "generating"}
                      onClick={() => (starting ? end() : setConfirm(true))}
                    >
                      {pending ? (
                        <Activity label="Cancelling" />
                      ) : starting ? (
                        "Cancel launch"
                      ) : (
                        release
                      )}
                    </Button>
                  )}
                  {failed && !status.hasRuntime && cloud && (
                    <Button variant="ghost" disabled={pending} onClick={end}>
                      Dismiss
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
