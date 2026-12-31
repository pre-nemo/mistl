import { randomUUID } from "node:crypto"

const CLIENT_AGENT = "colab-cli"

function proxyHeaders(token) {
  return {
    "X-Colab-Runtime-Proxy-Token": token,
    "X-Colab-Client-Agent": CLIENT_AGENT,
    Accept: "application/json",
  }
}

function withAuthParams(baseUrl, path, token, extra = {}) {
  const url = new URL(path.replace(/^\//, ""), baseUrl.replace(/\/+$/, "") + "/")
  url.searchParams.set("authuser", "0")
  url.searchParams.set("colab-runtime-proxy-token", token)
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
  }
  return url
}

export async function uploadFile(
  proxyUrl,
  token,
  remotePath,
  contentText,
  { fetchImpl = globalThis.fetch, signal } = {},
) {
  const cleanPath = remotePath.replace(/^\/+/, "")
  const encodedPath = cleanPath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")
  const url = withAuthParams(proxyUrl, `/api/contents/${encodedPath}`, token)
  const payload = {
    name: cleanPath.split("/").at(-1),
    path: cleanPath,
    type: "file",
    format: "base64",
    content: Buffer.from(contentText, "utf8").toString("base64"),
  }
  const res = await fetchImpl(url, {
    method: "PUT",
    headers: { ...proxyHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
      : AbortSignal.timeout(30000),
  })
  if (!res.ok) {
    throw Object.assign(Error(`Could not upload ${remotePath} to Colab (${res.status}).`), {
      status: res.status,
    })
  }
  return res.json().catch(() => ({}))
}

export async function startKernel(
  proxyUrl,
  token,
  { fetchImpl = globalThis.fetch, signal, timeoutMs = 60000 } = {},
) {
  const url = withAuthParams(proxyUrl, "/api/kernels", token)
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { ...proxyHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ name: "python3" }),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw Error(`Could not start Colab kernel (${res.status}).`)
  const data = await res.json()
  if (!data?.id) throw Error("Colab returned no kernel ID.")
  return data.id
}

export async function listKernels(proxyUrl, token, { fetchImpl = globalThis.fetch, signal } = {}) {
  const url = withAuthParams(proxyUrl, "/api/kernels", token)
  const res = await fetchImpl(url, {
    method: "GET",
    headers: proxyHeaders(token),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    const err = Error(`Colab kernel check failed (${res.status}).`)
    err.status = res.status
    throw err
  }
  return res.json()
}

export async function interruptKernel(
  proxyUrl,
  token,
  kernelId,
  { fetchImpl = globalThis.fetch } = {},
) {
  const url = withAuthParams(
    proxyUrl,
    `/api/kernels/${encodeURIComponent(kernelId)}/interrupt`,
    token,
  )
  const res = await fetchImpl(url, {
    method: "POST",
    headers: proxyHeaders(token),
    body: "{}",
    signal: AbortSignal.timeout(10000),
  })
  return res.ok
}

export async function restartKernel(
  proxyUrl,
  token,
  kernelId,
  { fetchImpl = globalThis.fetch, signal } = {},
) {
  const url = withAuthParams(
    proxyUrl,
    `/api/kernels/${encodeURIComponent(kernelId)}/restart`,
    token,
  )
  const res = await fetchImpl(url, {
    method: "POST",
    headers: proxyHeaders(token),
    body: "{}",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
      : AbortSignal.timeout(25000),
  })
  if (!res.ok)
    throw Object.assign(Error(`Could not restart Colab kernel (${res.status}).`), {
      status: res.status,
    })
  return true
}

export async function shutdownKernel(
  proxyUrl,
  token,
  kernelId,
  { fetchImpl = globalThis.fetch } = {},
) {
  const url = withAuthParams(proxyUrl, `/api/kernels/${encodeURIComponent(kernelId)}`, token)
  await fetchImpl(url, {
    method: "DELETE",
    headers: proxyHeaders(token),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {})
}

export class JupyterKernelClient {
  constructor({ proxyUrl, token, kernelId, WebSocketImpl = globalThis.WebSocket }) {
    this.proxyUrl = proxyUrl.replace(/\/+$/, "")
    this.token = token
    this.kernelId = kernelId
    this.sessionId = randomUUID()
    this.WebSocketImpl = WebSocketImpl
    this.ws = null
    this.connected = false
    this.pending = new Map() // msgId -> { onStdout, onStderr, onError, resolve, reject, gotIdle, gotReply, replyContent, timer, idleTimeoutMs }
    this.onCloseCallback = null
  }

  updateAuth({ proxyUrl, token }) {
    if (proxyUrl) this.proxyUrl = proxyUrl.replace(/\/+$/, "")
    if (token) this.token = token
  }

  async connect(signal) {
    signal?.throwIfAborted()
    if (this.connected && this.ws?.readyState === 1) return
    this.close(false)

    const wsUrl = withAuthParams(
      this.proxyUrl.replace(/^http/, "ws"),
      `/api/kernels/${encodeURIComponent(this.kernelId)}/channels`,
      this.token,
      { session_id: this.sessionId },
    )

    await new Promise((resolve, reject) => {
      let settled = false
      const done = (fn, arg) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn(arg)
      }
      const ws = new this.WebSocketImpl(wsUrl.href, {
        headers: {
          "X-Colab-Runtime-Proxy-Token": this.token,
          "X-Colab-Client-Agent": CLIENT_AGENT,
        },
      })
      this.ws = ws
      const fail = (message) => {
        if (settled) return
        done(reject, Object.assign(Error(message), { code: "KERNEL_CONNECT" }))
        if (this.ws === ws) this.close()
      }
      const onAbort = () => fail("Cancelled")
      const timer = setTimeout(() => fail("Timed out connecting to Colab kernel."), 25000)
      signal?.addEventListener("abort", onAbort, { once: true })

      ws.addEventListener("open", () => {
        if (this.ws !== ws || settled) return
        this.connected = true
        done(resolve)
      })
      ws.addEventListener("message", (event) => {
        if (this.ws === ws) this._handleMessage(event.data)
      })
      ws.addEventListener("error", () => {
        fail("Could not connect to Colab kernel.")
      })
      ws.addEventListener("close", (ev) => {
        if (!settled) return fail(`Colab kernel connection closed (${ev.code || "closed"}).`)
        if (this.ws !== ws) return
        const wasConnected = this.connected
        this.connected = false
        for (const [, task] of this.pending) {
          clearTimeout(task.timer)
          task.cleanup()
          task.reject(Error("Connection to Colab kernel was lost."))
        }
        this.pending.clear()
        if (wasConnected && this.onCloseCallback) this.onCloseCallback(ev)
      })
    })
  }

  _handleMessage(raw) {
    let msg
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
      msg = JSON.parse(text)
    } catch {
      return
    }
    const msgType = msg?.header?.msg_type || msg?.msg_type
    const content = msg?.content || {}

    if (
      msgType === "status" &&
      (content.execution_state === "dead" || content.execution_state === "restarting")
    ) {
      for (const [, task] of this.pending) {
        clearTimeout(task.timer)
        task.cleanup()
        task.reject(Error(`Colab kernel ${content.execution_state}.`))
      }
      this.pending.clear()
      return
    }

    const parentId = msg?.parent_header?.msg_id
    if (!parentId) return
    const task = this.pending.get(parentId)
    if (!task) return

    task.bumpTimer()

    if (msgType === "stream") {
      const text = typeof content.text === "string" ? content.text : ""
      if (content.name === "stderr") task.onStderr?.(text)
      else task.onStdout?.(text)
    } else if (msgType === "error") {
      task.errorOutput = {
        ename: content.ename || "Error",
        evalue: content.evalue || "Execution error",
        traceback: Array.isArray(content.traceback) ? content.traceback : [],
      }
      task.onError?.(task.errorOutput)
    } else if (msgType === "execute_reply") {
      task.gotReply = true
      task.replyContent = content
      this._maybeFinish(parentId, task)
    } else if (msgType === "status" && content.execution_state === "idle") {
      task.gotIdle = true
      this._maybeFinish(parentId, task)
    }
  }

  _maybeFinish(msgId, task) {
    if (!task.gotIdle || !task.gotReply) return
    this.pending.delete(msgId)
    clearTimeout(task.timer)
    task.cleanup?.()
    if (task.replyContent?.status !== "ok") {
      const errInfo = task.errorOutput || {
        ename: task.replyContent.ename || "Error",
        evalue: task.replyContent.evalue || "Kernel execution failed",
      }
      const err = Error(`${errInfo.ename}: ${errInfo.evalue}`)
      err.ename = errInfo.ename
      err.evalue = errInfo.evalue
      task.reject(err)
      return
    }
    task.resolve(task.replyContent)
  }

  execute(code, { onStdout, onStderr, onError, signal, idleTimeoutMs = 180000 } = {}) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(Error("Colab kernel is not connected."))
    }
    const msgId = randomUUID()
    const payload = {
      header: {
        msg_id: msgId,
        username: "ember",
        session: this.sessionId,
        msg_type: "execute_request",
        version: "5.3",
      },
      parent_header: {},
      metadata: {},
      content: {
        code,
        silent: false,
        store_history: false,
        user_expressions: {},
        allow_stdin: false,
        stop_on_error: true,
      },
      channel: "shell",
      buffers: [],
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const task = this.pending.get(msgId)
        if (!task) return
        this.pending.delete(msgId)
        clearTimeout(task.timer)
        reject(Error("Cancelled"))
      }
      const task = {
        onStdout,
        onStderr,
        onError,
        resolve,
        reject,
        gotIdle: false,
        gotReply: false,
        replyContent: null,
        errorOutput: null,
        timer: null,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
        bumpTimer: () => {
          clearTimeout(task.timer)
          if (idleTimeoutMs > 0) {
            task.timer = setTimeout(() => {
              this.pending.delete(msgId)
              task.cleanup()
              reject(Error("Timed out waiting for Colab kernel output."))
            }, idleTimeoutMs)
          }
        },
      }
      if (signal?.aborted) return reject(Error("Cancelled"))
      signal?.addEventListener("abort", onAbort, { once: true })
      task.bumpTimer()
      this.pending.set(msgId, task)
      try {
        this.ws.send(JSON.stringify(payload))
      } catch (err) {
        this.pending.delete(msgId)
        clearTimeout(task.timer)
        task.cleanup()
        reject(err)
      }
    })
  }

  close(notify = false) {
    if (!notify) this.onCloseCallback = null
    this.connected = false
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    for (const [, task] of this.pending) {
      clearTimeout(task.timer)
      task.cleanup()
      task.reject(Error("Colab kernel connection closed."))
    }
    this.pending.clear()
  }
}

export function createLineParser(onLine) {
  let buffer = ""
  return {
    push(chunk) {
      buffer += chunk
      let idx
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        onLine(line)
      }
    },
    flush() {
      if (buffer) {
        const line = buffer.replace(/\r$/, "")
        buffer = ""
        onLine(line)
      }
    },
  }
}
