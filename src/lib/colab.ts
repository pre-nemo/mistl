import { useCallback, useEffect, useRef, useState } from "react"
import { load, save, type Connection } from "./chat"
import type { RunPlan, RuntimeStats } from "./models"

export type ColabUser = {
  email: string
  name: string
  picture: string
}

export type ColabAuthStatus = {
  signedIn: boolean
  pending: boolean
  error: string
  user: ColabUser | null
}

export type ColabGpuSpec = {
  id: string
  label: string
  fullName: string
  vramGiB: number | null
  highMemSupported: boolean
  eligible: boolean | null
  standardEligible: boolean | null
  highMemEligible: boolean | null
}

export type ColabCcu = {
  balance: number
  burnRateHourly: number | null
  activeAssignments: number | null
}

export type ColabExternalRuntime = {
  runtimeName: string | null
  endpoint: string
  accelerator: string
  highMem: boolean
  proxyUrl: string
  expireTime: string
}

export type ColabAccount = {
  signedIn: boolean
  auth: ColabAuthStatus
  specsVerified?: boolean
  apiMode?: "public" | "tunnel"
  tier?: "Free" | "Pro" | "Pro+" | null
  ccu?: ColabCcu | null
  gpus?: ColabGpuSpec[]
  runtimes?: ColabExternalRuntime[]
}

export type ColabDownloadProgress = {
  file: string
  downloadedBytes: number
  totalBytes: number | null
  speedBps: number | null
}

export type ColabPhase =
  | "idle"
  | "allocating"
  | "connecting"
  | "setup"
  | "downloading"
  | "loading"
  | "ready"
  | "generating"
  | "reconnecting"
  | "disconnected"
  | "failed"

export type ColabStatus = {
  context?: import("./context").ContextInfo
  gated?: boolean
  phase: ColabPhase
  job: string | null
  id: string | null
  variant: string | null
  accelerator: string | null
  highMem: boolean
  gpuName: string | null
  detail: string
  error: string
  startedAt: number | null
  readyAt: number | null
  revision?: string | null
  idleMinutes?: number
  releaseAt?: number | null
  monitorUnavailable?: boolean
  autoReleased?: boolean
  download: ColabDownloadProgress | null
  stats: RuntimeStats | null
  ccu: ColabCcu | null
  tier: "Free" | "Pro" | "Pro+" | null
  logs: { ts: number; line: string }[]
  hasRuntime: boolean
  canResume: boolean
  lastLaunch: { id: string; accelerator: string; highMem: boolean } | null
  capabilities?: { supportsTemplateTools?: boolean; toolFormat?: string | null; engine?: string } | null
}

export const emptyColabStatus: ColabStatus = {
  phase: "idle",
  job: null,
  id: null,
  variant: null,
  accelerator: null,
  highMem: false,
  gpuName: null,
  detail: "",
  error: "",
  startedAt: null,
  readyAt: null,
  download: null,
  stats: null,
  ccu: null,
  tier: null,
  logs: [],
  hasRuntime: false,
  canResume: false,
  lastLaunch: null,
}

export class ColabFileError extends Error {
  constructor(
    message: string,
    readonly check: "unsupported" | "unverified",
  ) {
    super(message)
  }
}

export async function colabApi<T>(
  path: string,
  data: unknown = {},
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch("/api/colab/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal,
  })
  const result = await res.json().catch(() => null)
  if (!res.ok && (result?.fileCheck === "unsupported" || result?.fileCheck === "unverified"))
    throw new ColabFileError(result.error, result.fileCheck)
  if (!res.ok || !result || typeof result !== "object")
    throw Error(result?.error || "Colab request failed.")
  return result
}

export function isColabStarting(phase: ColabPhase) {
  return (
    phase === "allocating" ||
    phase === "connecting" ||
    phase === "setup" ||
    phase === "downloading" ||
    phase === "loading"
  )
}

export function isColabActive(phase: ColabPhase) {
  return (
    isColabStarting(phase) ||
    phase === "ready" ||
    phase === "generating" ||
    phase === "reconnecting"
  )
}

function connectionFor(status: ColabStatus): Connection {
  return {
    url: "colab",
    key: "",
    model: status.id!,
    models: [status.id!],
    managedJob: status.job || undefined,
    provider: "colab",
    accelerator: status.accelerator || undefined,
    gpuName: status.gpuName || undefined,
  }
}

export function googleSignInRequired(message: string) {
  return /Google session expired|Sign in to Google Colab first/i.test(message)
}

export function useColab(
  onConnect: (conn: Connection | null, openChat?: boolean) => void,
  current: Connection | null,
) {
  const [account, setAccount] = useState<ColabAccount | null>(null)
  const [accountLoading, setAccountLoading] = useState(true)
  const [accountError, setAccountError] = useState("")
  const [status, setStatus] = useState<ColabStatus>(emptyColabStatus)
  const [pendingAction, setPendingAction] = useState(false)
  const [authPending, setAuthPending] = useState(false)
  const [authError, setAuthError] = useState("")
  const [selectedGpu, setSelectedGpuState] = useState<string>(() => load("colabGpu", "T4"))
  const [highMem, setHighMemState] = useState<boolean>(() => load("colabHighMem", false))
  const [idleMinutes, setIdleMinutes] = useState(() => {
    const minutes = load<number>("colabIdle", 10)
    return [0, 5, 10, 30].includes(minutes) ? minutes : 10
  })
  const lastEdit = useRef(0)
  const autoOpenJob = useRef<string | null>(null)
  const [authUrl, setAuthUrl] = useState("")
  const [statusError, setStatusError] = useState("")
  const [actionError, setActionError] = useState("")
  const statusVersion = useRef(0)
  const accountVersion = useRef(0)
  const restoredOnce = useRef(false)
  const authVersion = useRef(0)

  // An expired Google session can surface in the initial request or later
  // when the worker allocates a GPU. Keep the selected model in either case.
  const needsSignIn = useCallback((message: string) => {
    if (!googleSignInRequired(message)) return false
    accountVersion.current++
    setAccount(null)
    setAccountLoading(false)
    setAccountError("")
    setAuthError(message)
    return true
  }, [])

  useEffect(() => {
    if (status.error) needsSignIn(status.error)
  }, [status.error, needsSignIn])
  useEffect(() => {
    if (actionError) needsSignIn(actionError)
  }, [actionError, needsSignIn])

  const setSelectedGpu = useCallback((gpu: string) => {
    setSelectedGpuState(gpu)
    save("colabGpu", gpu)
  }, [])

  const setHighMem = useCallback((value: boolean) => {
    setHighMemState(value)
    save("colabHighMem", value)
  }, [])

  const refreshAccount = useCallback(
    async (signal?: AbortSignal) => {
      const version = ++accountVersion.current
      setAccountLoading(true)
      setAccountError("")
      try {
        const data = await colabApi<ColabAccount>("account", {}, signal)
        if (signal?.aborted || version !== accountVersion.current) return
        setAccount(data)
        setAuthPending(!!data.auth?.pending)
        setAuthError(data.auth?.error || "")
        if (!data.auth?.pending) setAuthUrl("")
        if (data.signedIn && data.gpus?.length) {
          const eligible = data.gpus.filter((g) => g.eligible !== false)
          const currentPref = load("colabGpu", "T4")
          if (eligible.length && !eligible.some((g) => g.id === currentPref)) {
            setSelectedGpuState(eligible[0].id)
            save("colabGpu", eligible[0].id)
          }
        }
      } catch (e) {
        if (signal?.aborted || version !== accountVersion.current) return
        const message = (e as Error).message
        if (!needsSignIn(message)) setAccountError(message)
      } finally {
        if (!signal?.aborted && version === accountVersion.current) setAccountLoading(false)
      }
    },
    [needsSignIn],
  )

  const refreshStatus = useCallback(
    async (signal?: AbortSignal) => {
      const version = ++statusVersion.current
      try {
        const data = await colabApi<ColabStatus>("status", {}, signal)
        if (signal?.aborted || version !== statusVersion.current) return
        setStatus(data)
        setStatusError("")
        if (!restoredOnce.current) {
          restoredOnce.current = true
          // A tab reload during model setup must still lead to a usable chat.
          if (isColabStarting(data.phase)) autoOpenJob.current = data.job
          else if (data.id && (data.phase === "ready" || data.phase === "generating"))
            onConnect(connectionFor(data), false)
        }
      } catch {
        if (!signal?.aborted && version === statusVersion.current)
          setStatusError("Lost contact with Mistl. Retrying…")
      }
    },
    [onConnect],
  )

  useEffect(() => {
    const controller = new AbortController()
    void refreshAccount(controller.signal)
    void refreshStatus(controller.signal)
    return () => controller.abort()
  }, [refreshAccount, refreshStatus])

  // Poll auth status while OAuth browser popup is open.
  useEffect(() => {
    if (!authPending) return
    let active = true
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        const st = await colabApi<ColabAuthStatus>("auth/status")
        if (!active) return
        if (st.signedIn) {
          setAuthPending(false)
          setAuthError("")
          setAuthUrl("")
          await refreshAccount()
        } else if (!st.pending) {
          setAuthPending(false)
          setAuthUrl("")
          setAuthError(st.error || "")
        }
      } catch {
        // retry on next tick
      } finally {
        polling = false
      }
    }
    const timer = setInterval(() => void poll(), 900)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [authPending, refreshAccount])

  // Schedule the next request even after a transient failure. Never let an
  // older status response overwrite a newer launch, cancel, or release.
  useEffect(() => {
    if (pendingAction || (!isColabActive(status.phase) && !statusError)) return
    const controller = new AbortController()
    let timer: number
    const delay = isColabStarting(status.phase) || status.phase === "generating" ? 850 : 2800
    const tick = async () => {
      await refreshStatus(controller.signal)
      if (!controller.signal.aborted) timer = window.setTimeout(tick, delay)
    }
    timer = window.setTimeout(tick, delay)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [status.phase, pendingAction, refreshStatus, statusError])

  useEffect(() => {
    if (status.phase === "ready" && status.id && status.job && autoOpenJob.current === status.job) {
      autoOpenJob.current = null
      save("platform", "Colab")
      onConnect(connectionFor(status), true)
    } else if (
      current?.provider === "colab" &&
      !pendingAction &&
      (status.phase === "idle" ||
        status.phase === "failed" ||
        status.phase === "disconnected" ||
        current.managedJob !== status.job)
    ) {
      onConnect(null, false)
    }
  }, [current, status, onConnect, pendingAction])

  const signIn = useCallback(async () => {
    const version = ++authVersion.current
    setAuthError("")
    setAuthPending(true)
    try {
      const { authUrl } = await colabApi<{ authUrl: string }>("auth/start")
      if (version !== authVersion.current) return
      setAuthUrl(authUrl)
      const w = 520
      const h = 680
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2))
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2))
      window.open(
        authUrl,
        "mistl-google-colab-auth",
        `width=${w},height=${h},left=${left},top=${top},popup=yes`,
      )
    } catch (e) {
      if (version !== authVersion.current) return
      setAuthPending(false)
      setAuthError((e as Error).message)
    }
  }, [])

  const cancelSignIn = useCallback(async () => {
    authVersion.current++
    setAuthUrl("")
    setAuthPending(false)
    await colabApi("auth/cancel").catch(() => {})
  }, [])

  const signOut = useCallback(async () => {
    setPendingAction(true)
    try {
      accountVersion.current++
      await colabApi("auth/signout")
      setAccountError("")
      setAccount({
        signedIn: false,
        auth: { signedIn: false, pending: false, error: "", user: null },
      })
      setAuthError("")
    } catch (e) {
      setAuthError((e as Error).message)
    } finally {
      setAccountLoading(false)
      setPendingAction(false)
    }
  }, [])

  const startModel = useCallback(
    async (
      id: string,
      plan: RunPlan,
      accelerator: string,
      useHighMem: boolean,
      hfToken = "",
      signal?: AbortSignal,
    ) => {
      setPendingAction(true)
      statusVersion.current++
      setActionError("")
      try {
        const next = await colabApi<ColabStatus>(
          "start",
          {
            id,
            plan,
            accelerator,
            highMem: useHighMem,
            idleMinutes,
            hfToken,
          },
          signal,
        )
        restoredOnce.current = true
        setStatusError("")
        autoOpenJob.current = next.job
        setStatus(next)
      } catch (e) {
        if (signal?.aborted) {
          // Reconcile if the server accepted the job just before cancellation.
          await refreshStatus()
          return
        }
        if (!needsSignIn((e as Error).message)) throw e
      } finally {
        setPendingAction(false)
      }
    },
    [needsSignIn, idleMinutes, refreshStatus],
  )

  async function changeIdle(minutes: number, live: boolean) {
    if (live) {
      setPendingAction(true)
      statusVersion.current++
      setActionError("")
      try {
        setStatus(await colabApi<ColabStatus>("idle", { minutes, job: status.job }))
      } catch (e) {
        setActionError((e as Error).message)
        await refreshStatus()
        return
      } finally {
        setPendingAction(false)
      }
    }
    setIdleMinutes(minutes)
    save("colabIdle", minutes)
  }

  // Only actual editing extends a session. No draft text is sent.
  function editing() {
    if (
      current?.provider !== "colab" ||
      current.managedJob !== status.job ||
      status.phase !== "ready" ||
      !status.releaseAt
    )
      return
    const now = Date.now()
    if (now - lastEdit.current < 30_000) return
    lastEdit.current = now
    void colabApi("activity", { job: status.job }).catch(() => {})
  }

  const relaunch = useCallback(
    async (contextSize?: number, hfToken?: string) => {
      if ((contextSize === undefined && !status.canResume) || !status.job || pendingAction)
        return false
      setActionError("")
      setPendingAction(true)
      statusVersion.current++
      try {
        const next = await colabApi<ColabStatus>(contextSize === undefined ? "restart" : "resize", {
          job: status.job,
          contextSize,
          hfToken,
        })
        autoOpenJob.current = next.job
        setStatusError("")
        setStatus(next)
        return true
      } catch (e) {
        setActionError((e as Error).message)
        await refreshStatus()
        return false
      } finally {
        setPendingAction(false)
      }
    },
    [status, pendingAction, refreshStatus],
  )

  const endSession = useCallback(
    async (action: "release" | "cancel") => {
      autoOpenJob.current = null
      statusVersion.current++
      setPendingAction(true)
      setActionError("")
      try {
        const next = await colabApi<ColabStatus>(action, { job: status.job })
        setStatus(next)
        setStatusError("")
        void refreshAccount()
      } catch (e) {
        setActionError((e as Error).message)
        await refreshStatus()
      } finally {
        setPendingAction(false)
      }
    },
    [refreshAccount, refreshStatus, status.job],
  )

  const releaseExternal = useCallback(
    async (rt: ColabExternalRuntime) => {
      setPendingAction(true)
      try {
        await colabApi("release-external", { runtimeName: rt.runtimeName, endpoint: rt.endpoint })
        await refreshAccount()
      } finally {
        setPendingAction(false)
      }
    },
    [refreshAccount],
  )

  const openChat = useCallback(() => {
    if (!status.id || (status.phase !== "ready" && status.phase !== "generating")) return
    save("platform", "Colab")
    onConnect(connectionFor(status), true)
  }, [status, onConnect])

  return {
    account,
    accountLoading,
    accountError,
    status,
    pendingAction,
    authPending,
    authError,
    selectedGpu,
    setSelectedGpu,
    highMem,
    setHighMem,
    idleMinutes,
    changeIdle,
    editing,
    refreshAccount,
    refreshStatus,
    signIn,
    cancelSignIn,
    signOut,
    startModel,
    restart: () => relaunch(),
    resize: (size: number, token?: string) => relaunch(size, token),
    cancelLaunch: () => endSession("cancel"),
    releaseRuntime: () => endSession("release"),
    statusError,
    actionError,
    authUrl,
    releaseExternal,
    openChat,
  }
}

export type ColabController = ReturnType<typeof useColab>
