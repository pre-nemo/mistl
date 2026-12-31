import { useCallback, useEffect, useRef, useState } from "react"
import { api, type Runtime, type RunPlan, type RuntimeStats } from "@/lib/models"
import { save, type Connection } from "@/lib/chat"

export function useRuntime(
  connect: (value: Connection | null, openChat?: boolean) => void,
  current: Connection | null,
) {
  const [runtime, set] = useState<Runtime>({ phase: "idle" })
  const [stats, setStats] = useState<RuntimeStats | null>(null)
  const [error, setError] = useState("")
  const [pending, setPending] = useState(true)
  const opening = useRef("")
  const restored = useRef(false)
  const running = runtime.phase !== "failed" && runtime.phase !== "idle"
  const latest = useRef(0)

  const request = useCallback(
    async (action: string, id?: string, job?: string, plan?: RunPlan, contextSize?: number) => {
      const version = ++latest.current
      setError("")
      if (action !== "status") setPending(true)
      try {
        const result = await api<Runtime>("runtime", { action, id, job, plan, contextSize })
        if (latest.current === version) {
          if (action === "start" || action === "resize") opening.current = result.job || ""
          set(result)
          return result
        }
      } catch (e) {
        if (latest.current === version) setError((e as Error).message)
      } finally {
        if (latest.current === version) setPending(false)
      }
      return null
    },
    [],
  )

  useEffect(() => {
    void request("status").then((result) => {
      if (!result || restored.current) return
      restored.current = true
      if (result.phase === "ready" && result.id && result.port) {
        connect(
          {
            model: result.id,
            models: [result.id],
            managedJob: result.job,
            url: "http://127.0.0.1:" + result.port + "/v1",
            key: "",
            provider: "local",
            gpuName: result.device,
          },
          false,
        )
      }
    })
    return () => {
      latest.current++
    }
  }, [request, connect])

  const chat = useCallback(() => {
    if (runtime.phase !== "ready" || !runtime.id || !runtime.port) return
    save("platform", "Local")
    connect(
      {
        model: runtime.id,
        models: [runtime.id],
        managedJob: runtime.job,
        url: "http://127.0.0.1:" + runtime.port + "/v1",
        key: "",
        provider: "local",
        gpuName: runtime.device,
      },
      true,
    )
  }, [runtime, connect])

  useEffect(() => {
    if (!running || pending || error) return
    if (runtime.phase === "ready" && opening.current === runtime.job) {
      opening.current = ""
      chat()
      return
    }
    const timer = setTimeout(() => void request("status"), runtime.phase === "ready" ? 4000 : 900)
    return () => clearTimeout(timer)
  }, [runtime, running, pending, error, request, chat])

  // Poll live local GPU / RAM / disk / speed stats while a local model is running.
  useEffect(() => {
    if (!running) {
      setStats(null)
      return
    }
    let active = true
    const poll = async () => {
      try {
        const s = await api<RuntimeStats>("stats", {})
        if (active) setStats(s)
      } catch {
        // ignore transient errors
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), runtime.phase === "ready" ? 3000 : 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [running, runtime.phase])

  useEffect(() => {
    if (
      !pending &&
      !error &&
      current?.provider === "local" &&
      current?.managedJob &&
      (runtime.job !== current.managedJob || !running)
    ) {
      connect(null, false)
    }
  }, [current, runtime, pending, running, error, connect])

  return {
    runtime,
    stats,
    error,
    pending,
    chat,
    running,
    retry: () => void request("status"),
    start: (id: string, plan: RunPlan) => void request("start", id, undefined, plan),
    resize: async (size: number) =>
      !!(await request("resize", undefined, runtime.job, undefined, size)),
    stop: () => {
      opening.current = ""
      void request("stop", undefined, runtime.job)
    },
  }
}

export type LocalRunner = ReturnType<typeof useRuntime>
