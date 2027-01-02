import { Activity, Notice, Issue, RuntimeSignal } from "../Feedback"
import {
  weightLabel,
  WeightPicker,
  useWeights,
  useInspection,
  compatibility,
  installCommand,
} from "./Weights"
import { engine, fileProblem, footprint, fitOnColab } from "@/lib/engines.mjs"
import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, Check, ChevronDown, ChevronLeft, Copy, RotateCw } from "lucide-react"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { IconButton } from "../Controls"
import {
  Disclosure,
  GoogleSignIn,
  GpuPicker,
  HighRam,
  IdleRelease,
  LaunchProgress,
  RuntimeLogs,
  Targets,
  gpuSelection,
  rememberHostOs,
} from "../ComputeControls"
import { api, type Model, type Device, type Platform, unit } from "@/lib/models"
import {
  ColabFileError,
  googleSignInRequired,
  isColabActive,
  isColabStarting,
  type ColabController,
} from "@/lib/colab"
import type { LocalRunner } from "./use-runtime"
import { ModelMark } from "./ModelMark"
import { Capacity } from "./Capacity"
import { LibraryContext } from "../ContextManager"
import { useContextPrefs } from "@/lib/context"

export function ActiveRun({ runner, colab, monitor }: Pick<Props, "runner" | "colab" | "monitor">) {
  const cloud = isColabActive(colab.status.phase) || colab.status.hasRuntime
  const session = cloud ? colab.status : runner.runtime
  const failed = session.phase === "failed" || session.phase === "disconnected"
  const ready = session.phase === "ready" || session.phase === "generating"
  const phaseLabel = {
    idle: "Idle",
    starting: "Starting",
    allocating: "Requesting GPU",
    connecting: "Connecting",
    setup: "Preparing",
    tokenizer: "Preparing chat",
    weights: "Loading",
    downloading: "Downloading",
    loading: "Loading",
    ready: "Ready",
    generating: "Replying",
    reconnecting: "Reconnecting",
    disconnected: "Offline",
    failed: "Needs attention",
  }[session.phase]
  return (
    <Button
      className="active-run"
      variant="ghost"
      onClick={() => monitor(cloud ? "Colab" : "Local")}
    >
      {ready || failed ? (
        <RuntimeSignal offline={failed} />
      ) : (
        <Activity compact label="Preparing runtime" />
      )}
      <span className="truncate grow text-left">{session.id?.split("/").pop()}</span>
      <small>
        {cloud ? "Colab " + colab.status.accelerator : "Local"}{" "}
        <span className="run-phase">{phaseLabel}</span>
      </small>
    </Button>
  )
}

function Setup({
  message,
  retry,
  command,
}: {
  message: string
  retry: () => void
  command: string
}) {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  return (
    <div className="setup-local">
      <h3>{message}</h3>
      <p className="hint">Run this once in the Mistl folder, then check again.</p>
      <div>
        <code>{command}</code>
        <IconButton
          label={copied ? "Copied" : "Copy command"}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(command)
              setCopyError(false)
              setCopied(true)
            } catch {
              setCopied(false)
              setCopyError(true)
            }
          }}
        >
          {copied ? <Check /> : <Copy />}
        </IconButton>
      </div>
      {copyError && <Notice title="Select the command to copy it manually." />}
      <Button variant="outline" onClick={retry}>
        <RotateCw />
        Check again
      </Button>
    </div>
  )
}

type Props = {
  visible: boolean
  model: Model
  platform: Platform
  choose: (p: Platform) => void
  runner: LocalRunner
  colab: ColabController
  busy: boolean
  back: () => void
  alternatives: () => void
  monitor: (platform: Platform) => void
}

export function RunPanel({
  visible,
  model: base,
  platform,
  choose,
  runner,
  colab,
  busy,
  back,
  alternatives,
  monitor,
}: Props) {
  const weights = useWeights(base, visible)
  const { model: details } = weights
  const [device, setDevice] = useState<Device | null>(null)
  const [showSpecs, toggleSpecs] = useState(false)
  const [revision, recheck] = useState(0)
  // A file change or GPU suggestion must never opt the user into quantization.
  const [precision, setFourBit] = useState(false)
  const [hfToken, setHfToken] = useState("")
  const [launchError, setLaunchError] = useState("")
  const [fileError, setFileError] = useState<{ key: string; error: ColabFileError }>()
  const [checkingLaunch, setCheckingLaunch] = useState<AbortController | null>(null)

  const local = platform === "Local"
  const signedIn = !!colab.account?.signedIn
  const inspection = useInspection(
    details,
    weights.variant,
    visible &&
      (local || signedIn) &&
      !weights.loading &&
      !weights.failed &&
      (local || weights.variant.format !== "mlx"),
  )
  const checked = inspection.facts
  const m = { ...details, ...checked }
  const variant =
    checked?.format !== undefined
      ? {
          ...weights.variant,
          format: checked.format,
          bytes: checked.bytes ?? weights.variant.bytes,
        }
      : weights.variant
  const variants = weights.variants.map((v) => (v === weights.variant ? variant : v))
  const { format, file } = variant
  const fileKey = JSON.stringify([m.id, variant.revision || m.revision, format, file])
  const result = !local && fileError?.key === fileKey ? fileError.error : undefined
  const unverified = !local && (checked?.unverified || result?.check === "unverified")
  const [publisher, name] = m.id.split("/")
  const { gpu: activeGpu, highMem, supportsHigh, eligibleGpus } = gpuSelection(colab)
  useEffect(() => {
    setLaunchError("")
  }, [activeGpu?.id, highMem])

  const effective =
    local && format === "gguf" && device?.kind === "cuda" && !device.ggufGpu
      ? { ...device, kind: "cpu" as const, free: device.ram }
      : device
  const canConvert = !format && (!local || device?.kind === "cuda")
  const fourBit = canConvert && precision === true
  const { prefs } = useContextPrefs(m.id)
  const plan = {
    allowUnverified: unverified || undefined,
    format,
    file,
    gated: m.gated,
    fp8Activations: checked?.fp8Activations,
    conditional: m.conditional,
    revision: variant.revision || m.revision,
    fourBit,
    contextSize: prefs.size,
  }
  const facts = { ...m, bytes: variant.bytes }
  const fit = fitOnColab(plan, facts, activeGpu)
  const fileIssue =
    checked?.problem ||
    (!local && checked?.colabIssue) ||
    (result?.check === "unsupported" && result.message)
  const issue = fileIssue || compatibility(plan, local, device, activeGpu?.id)
  const install = installCommand(plan, device)
  const usage = local
    ? footprint(plan, facts, effective?.free, effective?.kind === "cpu")
    : fit.usage

  const { runtime, pending, running } = runner
  const alternative =
    issue || usage.ratio > 1
      ? variants
          .filter(
            (v) =>
              v !== variant &&
              !fileProblem(v.file) &&
              v.bytes &&
              !compatibility(
                { ...plan, format: v.format, file: v.file, fourBit: false, fp8Activations: false },
                local,
                device,
                activeGpu?.id,
              ) &&
              footprint(
                { ...plan, format: v.format, fourBit: false },
                { ...m, bytes: v.bytes },
                usage.available,
                usage.cpu,
              ).ratio <= 0.95,
          )
          .sort((a, b) => b.bytes! - a.bytes!)[0]
      : undefined

  function selectFile(index: number) {
    weights.select(index)
    setFileError(undefined)
    setFourBit(false)
    setLaunchError("")
  }

  const currentVariantKey =
    file || (fourBit ? "4-bit" : format + (format.startsWith("exl") ? plan.revision || "" : ""))

  const localHere = runtime.id === m.id && (runtime.variant || "") === currentVariantKey
  const localReady = localHere && runtime.phase === "ready"
  const localStarting = localHere && running && !localReady

  const colabStarting = isColabStarting(colab.status.phase)
  const colabActive = isColabActive(colab.status.phase)
  const colabHere =
    colab.status.id === m.id &&
    (!colab.status.revision || colab.status.revision === plan.revision) &&
    (colab.status.variant || "") === currentVariantKey &&
    colab.status.accelerator === activeGpu?.id &&
    !!colab.status.highMem === highMem
  const colabReadyHere =
    colabHere && (colab.status.phase === "ready" || colab.status.phase === "generating")
  const colabStartingHere = colab.status.id === m.id && colabStarting

  useEffect(() => {
    if (!visible || !local || running || m.unsupported) return
    const controller = new AbortController()
    api<Device>("device", { refresh: revision > 0 }, controller.signal)
      .then((info) => {
        rememberHostOs(info.system)
        setDevice(info)
      })
      .catch(() => {
        if (!controller.signal.aborted) setDevice({ kind: "unknown", name: "Unknown" })
      })
    return () => controller.abort()
  }, [visible, local, running, m.unsupported, revision])

  useEffect(() => {
    if (!visible) checkingLaunch?.abort()
    return () => checkingLaunch?.abort()
  }, [checkingLaunch, visible])

  async function runOnColab() {
    if (!activeGpu || inspection.pending || inspection.failed || fit.problem || checkingLaunch)
      return
    const request = new AbortController()
    setCheckingLaunch(request)
    setLaunchError("")
    try {
      await colab.startModel(
        m.id,
        plan,
        activeGpu.id,
        highMem,
        m.gated ? hfToken.trim() : "",
        request.signal,
      )
      if (!request.signal.aborted) setHfToken("")
    } catch (e) {
      if (request.signal.aborted) return
      if (e instanceof ColabFileError) {
        setFileError({ key: fileKey, error: e })
        return
      }
      setLaunchError((e as Error).message)
      // Refresh estimates only when the deep check found a different memory requirement.
      if (format === "gguf" && !m.gated && /not enough GPU memory/i.test((e as Error).message))
        inspection.retry()
    } finally {
      setCheckingLaunch(null)
    }
  }

  const betterGpu =
    !local && !fileIssue && (usage.ratio > 1 || !!issue)
      ? eligibleGpus
          .filter(
            (g) =>
              g.id !== activeGpu?.id &&
              g.vramGiB &&
              g.vramGiB * 2 ** 30 >= usage.required &&
              !fitOnColab(plan, facts, g).problem,
          )
          .sort((a, b) => a.vramGiB! - b.vramGiB!)[0]
      : undefined
  const starting = local ? localStarting : colabStartingHere
  const ready = local ? localReady : colabReadyHere
  const label = fourBit ? "4-bit" : "16-bit"
  // The account prompt handles sign-in and disappears after authentication.
  const failure = local
    ? localHere && runtime.error
    : launchError || (colabHere && !googleSignInRequired(colab.status.error) && colab.status.error)
  const actions = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (failure) actions.current?.scrollIntoView({ block: "nearest" })
  }, [failure])
  const changing = !local && colabActive && !colabReadyHere
  const canReuse = colab.status.accelerator === activeGpu?.id && !!colab.status.highMem === highMem
  const locked = busy || colab.pendingAction || colab.status.phase === "generating"
  const summary = canConvert ? label : ""
  const ramSummary = !local && highMem ? "High-RAM" : ""
  const suggestions = (
    <>
      {betterGpu && (
        <Button variant="outline" onClick={() => colab.setSelectedGpu(betterGpu.id)}>
          Use {betterGpu.label} with the same weights
        </Button>
      )}
      {alternative && (
        <Button variant="ghost" onClick={() => selectFile(variants.indexOf(alternative))}>
          Review {weightLabel(alternative)}
        </Button>
      )}
      {!betterGpu && (!alternative || fileIssue) && (
        <Button variant="outline" onClick={alternatives}>
          Find other versions
        </Button>
      )}
    </>
  )
  return (
    <section className="run-panel" aria-label="Run model">
      <Button className="back-to-results" variant="ghost" size="sm" onClick={back}>
        <ChevronLeft />
        Models
      </Button>
      <div className="model-portrait">
        <div className="compute-art">
          <ModelMark id={m.id} large />
        </div>
        <div className="min-w-0">
          <h2>{name || m.id}</h2>
          <div className="publisher-line">
            <a
              target="_blank"
              rel="noreferrer"
              href={"https://huggingface.co/" + m.id}
              aria-label={"View " + m.id + " on Hugging Face"}
            >
              <span className="truncate">{publisher}</span>
              <ArrowUpRight />
            </a>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Model details"
              className="specs-trigger"
              aria-expanded={showSpecs}
              onClick={() => toggleSpecs(!showSpecs)}
            >
              {m.params != null ? (m.approximate ? "~" : "") + unit(m.params) : "Details"}{" "}
              <ChevronDown className="caret" />
            </Button>
          </div>
        </div>
      </div>
      {showSpecs && (
        <div className="model-info">
          <dl className="model-specs">
            {Object.entries({
              Parameters: m.params?.toLocaleString("en"),
              File: variant.file,
              Architecture: m.architecture,
              Engine: !m.unsupported && engine(format),
              License: m.license,
              Downloads: unit(m.downloads),
              Likes: unit(m.likes),
            }).map(
              ([k, v]) =>
                v &&
                v !== "unknown" &&
                v !== "—" && (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ),
            )}
          </dl>
          <a href={"https://huggingface.co/" + m.id} target="_blank" rel="noreferrer">
            View model card <ArrowUpRight />
          </a>
        </div>
      )}
      {checkingLaunch ? (
        <div className="run-actions">
          <Activity label="Checking model files" />
          <p className="hint">No GPU requested yet</p>
          <Button variant="outline" onClick={() => checkingLaunch.abort()}>
            Cancel
          </Button>
        </div>
      ) : starting ? (
        <div className="launch-view">
          {local ? (
            <div className="empty">
              <Activity
                label={
                  runtime.phase === "starting"
                    ? "Starting local model"
                    : runtime.phase === "tokenizer"
                      ? "Preparing chat"
                      : "Loading model"
                }
              />
            </div>
          ) : (
            <>
              <LaunchProgress status={colab.status} />
              <Button variant="ghost" className="compute-line" onClick={() => monitor("Colab")}>
                View runtime<span>Colab {colab.status.accelerator}</span>
              </Button>
              <RuntimeLogs status={colab.status} />
              {colab.statusError && (
                <Notice
                  status
                  title="Lost contact with Mistl."
                  hint="Reconnecting automatically…"
                />
              )}
              {colab.actionError && <Issue context="session" message={colab.actionError} />}
            </>
          )}
          <Button
            variant="outline"
            className="compute-primary"
            disabled={local ? pending : colab.pendingAction}
            onClick={local ? runner.stop : colab.cancelLaunch}
          >
            {(local ? pending : colab.pendingAction) ? (
              <Activity label="Cancelling" />
            ) : (
              "Cancel launch"
            )}
          </Button>
        </div>
      ) : weights.loading ? (
        <div className="empty">
          <Activity label="Checking model files" />
        </div>
      ) : weights.failed ? (
        <div className="unsupported">
          {variant.revision && variants.length > 1 && (
            <WeightPicker
              variant={variant}
              variants={variants}
              select={selectFile}
              disabled={false}
            />
          )}
          <Issue message="Check files" context="files" retry={weights.retry} />
        </div>
      ) : m.unsupported ? (
        <div className="unsupported">
          <p>{m.unsupported}</p>
          <Button onClick={alternatives}>Find other versions</Button>
          <Button asChild variant="outline">
            <a target="_blank" rel="noreferrer" href={"https://huggingface.co/" + m.id}>
              View model card
              <ArrowUpRight />
            </a>
          </Button>
        </div>
      ) : (
        <>
          <Targets
            source={platform}
            choose={(p) => {
              if (p !== platform) {
                choose(p)
                setLaunchError("")
                setFourBit(false)
              }
            }}
          />
          {!local && !signedIn ? (
            <GoogleSignIn compact colab={colab} />
          ) : (
            <>
              <div className="compute-group">
                {!local ? (
                  <GpuPicker colab={colab} showAccount />
                ) : (
                  <div className="compute-pair device-line">
                    Device
                    <span className="truncate">
                      {effective?.kind === "cpu"
                        ? "CPU"
                        : effective?.name || (running ? "Local" : "Detecting…")}
                    </span>
                  </div>
                )}
                {(!!format || variants.length > 1) && (
                  <WeightPicker
                    variant={variant}
                    variants={variants}
                    select={selectFile}
                    disabled={colabStarting || localStarting}
                  />
                )}
                {!local && !issue && <IdleRelease colab={colab} live={colabReadyHere} />}
                {!issue && (canConvert || (!local && supportsHigh) || !ready) && (
                  <Disclosure
                    title="Options"
                    summary={
                      <>
                        {summary}
                        {ramSummary ? (
                          <span className="ram-summary">{ramSummary}</span>
                        ) : !summary && !local && supportsHigh ? (
                          "Standard RAM"
                        ) : !summary ? (
                          "Context"
                        ) : null}
                      </>
                    }
                  >
                    {canConvert && (
                      <div className="precision">
                        <div className="option-label">
                          Precision
                          <span>{precision ? "May reduce quality" : "Default"}</span>
                        </div>
                        <div
                          className="segments"
                          role="group"
                          aria-label="Precision"
                          data-index={precision ? 1 : 0}
                        >
                          {(["16-bit", "4-bit"] as const).map((opt, i) => (
                            <Button
                              key={opt}
                              size="sm"
                              variant="ghost"
                              aria-pressed={precision === (i === 1)}
                              onClick={() => {
                                setFourBit(i === 1)
                                setLaunchError("")
                              }}
                            >
                              {opt}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}
                    {!local && <HighRam colab={colab} />}
                    {!ready && <LibraryContext model={m.id} maximum={m.contextMax} />}
                  </Disclosure>
                )}
              </div>
              {m.gated && !ready && !issue && !usage.tooLarge && (
                <div className="approval">
                  <a href={"https://huggingface.co/" + m.id} target="_blank" rel="noreferrer">
                    Request model access
                    <ArrowUpRight />
                  </a>
                  {local ? (
                    <span>Then run hf auth login</span>
                  ) : (
                    <label>
                      <span>Hugging Face read token (not saved)</span>
                      <Input
                        type="password"
                        autoComplete="off"
                        placeholder="hf_…"
                        value={hfToken}
                        disabled={colabStarting}
                        onChange={(e) => setHfToken(e.target.value)}
                      />
                    </label>
                  )}
                </div>
              )}
              {ready ? (
                <div className="run-actions">
                  <Button
                    className="compute-primary"
                    disabled={busy}
                    onClick={local ? runner.chat : colab.openChat}
                  >
                    Open chat
                  </Button>
                  <Button variant="ghost" onClick={() => monitor(platform)}>
                    View runtime
                  </Button>
                </div>
              ) : inspection.pending ? (
                <div className="fit-check">
                  <Activity label="Checking compatibility" />
                </div>
              ) : inspection.failed && !local ? (
                <div className="unsupported">
                  <Notice title="Couldn’t check the model" hint="No GPU was requested." />
                  <Button variant="outline" onClick={inspection.retry}>
                    Check again
                  </Button>
                </div>
              ) : issue ? (
                <div className="unsupported">
                  <Notice status title={issue} hint={!local ? "No GPU requested." : undefined} />
                  {local && device?.kind === "unknown" && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        setDevice(null)
                        recheck((n) => n + 1)
                      }}
                    >
                      Check again
                    </Button>
                  )}
                  {(!local || !!fileIssue || !!fileProblem(file) || format === "mlx") &&
                    suggestions}
                  {local && format !== "mlx" && !fileIssue && !fileProblem(file) && (
                    <Button variant="outline" onClick={() => choose("Colab")}>
                      Switch to Colab
                    </Button>
                  )}
                </div>
              ) : local && !running && install ? (
                <Setup
                  command={install}
                  message={
                    device?.kind === "missing"
                      ? device.name
                      : "Set up " + engine(fourBit ? "bitsandbytes" : format)
                  }
                  retry={() => {
                    setDevice(null)
                    recheck((n) => n + 1)
                  }}
                />
              ) : (local && running) ||
                (!local && (colabStarting || colab.status.phase === "reconnecting")) ? (
                <div className="run-actions">
                  <p className="hint">
                    {local
                      ? "Stop the current model to switch."
                      : "A model is already starting on Colab."}
                  </p>
                  <Button variant="outline" onClick={() => monitor(platform)}>
                    View runtime
                  </Button>
                </div>
              ) : (
                <>
                  {(local || activeGpu) && (
                    <Capacity
                      usage={usage}
                      local={local}
                      engine={engine(format)}
                      warning={
                        local && inspection.failed
                          ? "Couldn’t verify the files online. Local loading may still work."
                          : local && checked?.warning && format === "gguf"
                            ? "Chat support is checked on load."
                            : result?.message || (launchError ? undefined : checked?.warning)
                      }
                      gpu={activeGpu?.label}
                    />
                  )}
                  <div className="run-actions" ref={actions}>
                    {(usage.ratio > 1 || unverified) && suggestions}
                    {changing && !usage.tooLarge && (
                      <p className="hint">
                        {canReuse
                          ? "Replaces the current model on this GPU."
                          : "Releases the current GPU before switching."}
                      </p>
                    )}
                    {failure && <Issue message={failure} context="launch" />}
                    {failure && !local && colabHere && <RuntimeLogs status={colab.status} />}
                    {local ? (
                      <>
                        <Button
                          className="compute-primary"
                          disabled={pending || busy || !device || usage.tooLarge}
                          onClick={() => runner.start(m.id, plan)}
                        >
                          {pending || !device ? (
                            <Activity
                              label={pending && device ? "Starting" : "Checking hardware"}
                            />
                          ) : usage.tooLarge ? (
                            "Not enough memory"
                          ) : (
                            "Run locally"
                          )}
                        </Button>
                        {usage.tooLarge && (
                          <Button variant="ghost" onClick={() => choose("Colab")}>
                            Try Google Colab
                          </Button>
                        )}
                      </>
                    ) : usage.tooLarge ? (
                      <p className="hint">Exceeds {activeGpu?.label} memory. No GPU requested.</p>
                    ) : (
                      <Button
                        variant={usage.ratio > 1 || unverified ? "outline" : "default"}
                        className="compute-primary"
                        disabled={locked || !activeGpu || !!(m.gated && !hfToken.trim())}
                        onClick={runOnColab}
                      >
                        {colab.pendingAction ? (
                          <Activity label="Checking files" />
                        ) : !activeGpu ? (
                          "GPU unavailable"
                        ) : usage.ratio > 1 || unverified ? (
                          "Run on " + activeGpu.label + " anyway"
                        ) : changing ? (
                          canReuse ? (
                            "Switch model"
                          ) : (
                            "Switch to " + activeGpu.label
                          )
                        ) : failure ? (
                          "Try again on " + activeGpu.label
                        ) : (
                          "Run on Colab " + activeGpu.label
                        )}
                      </Button>
                    )}
                    {busy && <p className="hint">Wait for the current reply to finish.</p>}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}
