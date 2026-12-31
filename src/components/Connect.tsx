import { Activity, Issue, Notice } from "./Feedback"
import { useEffect, useRef, useState } from "react"
import { ChevronDown } from "lucide-react"
import { discover, load, save, type Connection } from "@/lib/chat"
import { api, gib, type Device, type Platform } from "@/lib/models"
import { isColabActive, type ColabController } from "@/lib/colab"
import type { LocalRunner } from "./library/use-runtime"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu"
import { Panel } from "./Controls"
import {
  ColabCredit,
  ComputeMark,
  Disclosure,
  GoogleSignIn,
  GpuPicker,
  HighRam,
  Meter,
  Targets,
  detectHostOs,
  gpuSelection,
  rememberHostOs,
} from "./ComputeControls"

const presets = {
  Mistl: "http://127.0.0.1:8080/v1",
  Ollama: "http://127.0.0.1:11434/v1",
  "LM Studio": "http://127.0.0.1:1234/v1",
}

export function Connect({
  connection,
  colab,
  localRunner,
  library,
  monitor,
  close,
  change,
}: {
  connection: Connection | null
  colab: ColabController
  localRunner: LocalRunner
  monitor: (platform: Platform) => void
  library: (platform: Platform) => void
  close: () => void
  change: (value: Connection | null) => void
}) {
  const [source, setSource] = useState<Platform>(() =>
    connection?.provider === "local" ? "Local" : "Colab",
  )
  const [device, setDevice] = useState<Device | null>(null)
  const [releaseId, confirmRelease] = useState("")
  const [url, setUrl] = useState(() => load("server", presets.Mistl))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const check = useRef<AbortController | null>(null)

  useEffect(() => () => check.current?.abort(), [])

  useEffect(() => {
    if (source !== "Local" || device) return
    const controller = new AbortController()
    api<Device>("device", { refresh: false }, controller.signal)
      .then((info) => {
        rememberHostOs(info.system)
        setDevice(info)
      })
      .catch(() => {
        if (!controller.signal.aborted) setDevice({ kind: "unknown", name: "Local machine" })
      })
    return () => controller.abort()
  }, [source, device])

  async function connectManual() {
    const controller = new AbortController()
    check.current = controller
    setBusy(true)
    setError("")
    try {
      const parsed = new URL(url.trim())
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
      if (!loopback) throw Error("Enter a localhost server address (127.0.0.1 or localhost).")
      const result = await discover({ url: url.trim(), key: "" }, controller.signal)
      if (controller.signal.aborted) return
      if (connection && result.models.includes(connection.model)) result.model = connection.model
      save("server", result.url)
      change(result)
    } catch (e) {
      if (!controller.signal.aborted)
        setError(
          e instanceof SyntaxError || (e instanceof TypeError && /invalid url/i.test(e.message))
            ? "Check the localhost URL."
            : (e as Error).message,
        )
    } finally {
      setBusy(false)
    }
  }

  const { account, status } = colab
  const { gpu, supportsHigh, highMem } = gpuSelection(colab)
  const user = account?.auth?.user
  const running = isColabActive(status.phase) || status.hasRuntime
  const external = running ? [] : account?.runtimes || []
  const local = source === "Local"
  const localOs = detectHostOs(device?.system)
  return (
    <Panel title="Compute" hideTitle close={close}>
      <div className="compute-dialog">
        <div className="compute-portrait">
          <ComputeMark
            local={local}
            signedIn={!!account?.signedIn}
            user={user}
            os={localOs}
          />
          {local ? (
            <h2>Local</h2>
          ) : !account?.signedIn ? (
            <h2>Google Colab</h2>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  aria-label="Google account options"
                  className="account-name"
                  disabled={colab.pendingAction}
                >
                  <span className="truncate">{user?.name || user?.email || "Google account"}</span>
                  <ChevronDown className="caret" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center">
                {user?.email && (
                  <div className="truncate px-3 py-2 text-xs text-muted-foreground">{user.email}</div>
                )}
                <DropdownMenuItem
                  disabled={colab.accountLoading}
                  onSelect={() => void colab.refreshAccount()}
                >
                  Refresh account
                </DropdownMenuItem>
                <DropdownMenuItem disabled={running} onSelect={() => void colab.signOut()}>
                  {running ? "Release GPU to sign out" : "Sign out"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <div className="compute-caption">
            {local ? (
              "Runs on this computer"
            ) : !account?.signedIn ? (
              "Chat in Mistl with your Colab GPU"
            ) : (
              <>
                <span>{account.tier ? "Colab " + account.tier : "Google Colab"}</span>
                <ColabCredit colab={colab} />
              </>
            )}
          </div>
        </div>
        <Targets
          source={source}
          choose={(p) => {
            setSource(p)
            setError("")
            confirmRelease("")
          }}
          disabled={busy}
        />
        <div key={source} className="compute-content">
          {!local ? (
            !account?.signedIn ? (
              <GoogleSignIn colab={colab} />
            ) : (
              <>
                <div className="compute-group">
                  <GpuPicker colab={colab} />
                  {supportsHigh && (
                    <Disclosure title="Options" summary={highMem ? "High-RAM" : "Standard RAM"}>
                      <HighRam colab={colab} />
                    </Disclosure>
                  )}
                  {running && (
                    <Button className="compute-line" variant="ghost" onClick={() => monitor("Colab")}>
                      Runtime{" "}
                      <span className="truncate">
                        {status.accelerator} <span className="compute-muted">{status.phase}</span>
                      </span>
                    </Button>
                  )}
                  {external.length > 0 && (
                    <Disclosure title="Other sessions" summary={external.length}>
                      {external.map((rt, i) => {
                        const key = rt.endpoint || rt.runtimeName || String(i)
                        return (
                          <div className="compute-pair" key={key}>
                            <span className="min-w-0">
                              {rt.accelerator || "Colab"}
                              {rt.highMem ? " High-RAM" : ""}
                              <small className="truncate">{rt.endpoint || rt.runtimeName}</small>
                            </span>
                            {releaseId === key && (
                              <Button variant="ghost" size="sm" onClick={() => confirmRelease("")}>
                                Keep
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant={releaseId === key ? "destructive" : "ghost"}
                              disabled={colab.pendingAction}
                              onClick={() => {
                                if (releaseId !== key) return confirmRelease(key)
                                setError("")
                                void colab
                                  .releaseExternal(rt)
                                  .then(() => confirmRelease(""))
                                  .catch((e) => setError(e.message))
                              }}
                            >
                              {releaseId === key ? "Confirm" : "Release"}
                            </Button>
                          </div>
                        )
                      })}
                    </Disclosure>
                  )}
                </div>
                {(error || colab.authError) && (
                  <Issue context={error ? "session" : "account"} message={error || colab.authError} />
                )}
                <Button
                  className="compute-primary"
                  disabled={!gpu || colab.pendingAction}
                  aria-label="Choose model for Colab"
                  onClick={() => library("Colab")}
                >
                  Choose model
                </Button>
              </>
            )
          ) : (
            <>
              <div className="local-hardware" aria-busy={!device}>
                <div className="compute-pair">
                  {!device ? (
                    <Activity label="Checking hardware" />
                  ) : device.kind === "unknown" ? (
                    <Notice
                      status
                      title="Hardware details unavailable"
                      action={
                        <Button size="sm" variant="ghost" onClick={() => setDevice(null)}>
                          Try again
                        </Button>
                      }
                    />
                  ) : (
                    <span>{device.kind === "cpu" ? "CPU" : device.name}</span>
                  )}
                  {device?.free != null && (
                    <span className="compute-muted">{gib(device.free)} free</span>
                  )}
                </div>
                {device?.free != null && !!device.total && (
                  <>
                    <Meter ratio={1 - device.free / device.total} />
                    <small>
                      {gib(device.total)} {device.kind === "cuda" ? "GPU memory" : "system memory"}
                    </small>
                  </>
                )}
                {localRunner.running && (
                  <Button className="compute-line" variant="ghost" onClick={() => monitor("Local")}>
                    Runtime<span className="truncate">{localRunner.runtime.id?.split("/").pop()}</span>
                  </Button>
                )}
              </div>
              <Button className="compute-primary" disabled={busy} onClick={() => library("Local")}>
                Choose local model
              </Button>
              <Disclosure title="Ollama / LM Studio">
                <form
                  noValidate
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void connectManual()
                  }}
                >
                  <div className="segments providers" role="group" aria-label="Local server">
                    {Object.entries(presets).map(([name, value]) => (
                      <Button
                        key={name}
                        type="button"
                        size="sm"
                        disabled={busy}
                        variant="ghost"
                        aria-pressed={value === url}
                        onClick={() => {
                          setUrl(value)
                          setError("")
                        }}
                      >
                        {name}
                      </Button>
                    ))}
                  </div>
                  <Input
                    type="url"
                    required
                    disabled={busy}
                    aria-label="Local server URL"
                    placeholder="http://127.0.0.1:11434/v1"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value)
                      setError("")
                    }}
                  />
                  {error && <Issue message={error} context="server" />}
                  <Button variant="outline" disabled={busy || !url.trim()}>
                    {busy ? <Activity label="Connecting" /> : "Connect local server"}
                  </Button>
                </form>
              </Disclosure>
            </>
          )}
        </div>
        {connection && !connection.managedJob && connection.provider !== "colab" && (
          <Button variant="ghost" onClick={() => change(null)}>
            Disconnect chat
          </Button>
        )}
      </div>
    </Panel>
  )
}
