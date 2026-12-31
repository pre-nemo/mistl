import { readReply } from "./stream.mjs"
import { createReplyParser } from "./reasoning.mjs"
import { original, type Look } from "../components/mascot/look"

// Some notebook hosts sandbox iframe origins, making randomUUID unavailable.
export function newId(): string {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-")
}

export type Attachment = { name: string; text: string }
export type Message = {
  role: "assistant" | "user"
  content: string
  file?: Attachment
  model?: string
  reasoning?: string
  error?: string
}
export type Thread = {
  title?: string
  pinned?: boolean
  id: string
  updated: number
  messages: Message[]
}
export type Server = { url: string; key: string }
export type Connection = Server & {
  limits?: Record<string, number>
  adjustableModels?: string[]
  models: string[]
  model: string
  managedJob?: string
  provider?: "local" | "colab"
  accelerator?: string
  gpuName?: string
}
export type Settings = {
  style: keyof typeof styles
  length: number
  instructions: string
  name: string
  enter: boolean
  shortcuts: boolean
  reduce: boolean
  fontSize: number
  width: string
  private: boolean
  avatar: number
  mascot: Look
  showMascot: boolean
}
export const styles = { Precise: 0.2, Balanced: 0.7, Creative: 1 }
export const defaults: Settings = {
  enter: true,
  shortcuts: true,
  reduce: false,
  fontSize: 16,
  width: "Default",
  private: false,
  style: "Balanced",
  length: 1,
  instructions: "",
  name: "",
  avatar: 0,
  mascot: original,
  showMascot: true,
}
export const notebookModel = (window as Window & { emberModel?: string }).emberModel
export const notebookConnection: Connection | null = notebookModel
  ? { url: "notebook", key: "", models: [notebookModel], model: notebookModel, provider: "local" }
  : null

async function request(route: string, server: Server, signal: AbortSignal, chat?: unknown) {
  const response = await fetch("/api/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: server.url, key: server.key, chat }),
    signal,
  })
  if (!response.ok) throw Error((await response.json()).error)
  return response
}

export async function discover(server: Server, signal: AbortSignal): Promise<Connection> {
  const response = await request("models", server, signal)
  const { data } = await response.json()
  if (!Array.isArray(data)) throw Error("Check the server URL. Expected a list of models.")
  const models = data.flatMap((m) => (typeof m?.id === "string" && m.id.trim() ? [m.id] : []))
  if (!models.length) throw Error("No models yet. Load a chat model on your server.")
  const limits = Object.fromEntries(
    data.flatMap((m: Record<string, any>) => {
      const size = [
        m?.context_length,
        m?.max_model_len,
        m?.max_context_length,
        m?.context_window,
        m?.config?.max_position_embeddings,
        m?.meta?.n_ctx,
      ].find((n) => Number.isSafeInteger(n) && n > 0 && n <= 2 ** 24)
      return size ? [[m.id, size]] : []
    }),
  )
  const adjustableModels = data.filter((m) => m?.ember_context_window === true).map((m) => m.id)
  return { ...server, models, limits, adjustableModels, model: models[0], provider: "local" }
}

function notebookReply(chat: unknown, signal: AbortSignal, emit: (value: string) => void) {
  return new Promise<void>((resolve, reject) => {
    const id = newId()
    const send = (type: string) =>
      parent.postMessage({ type, id, chat: type === "chat" ? chat : undefined }, "*")
    const stop = () => {
      send("stop")
      finish()
    }
    const timeout = setTimeout(() => {
      send("stop")
      finish("Notebook timed out. Run the cell again.")
    }, 900000)
    function finish(error?: string) {
      clearTimeout(timeout)
      signal.removeEventListener("abort", stop)
      window.removeEventListener("message", receive)
      if (error) reject(Error(error))
      else resolve()
    }
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.data?.id !== id) return
      if (event.data.text) emit(event.data.text)
      if (event.data.done) finish(event.data.error)
    }
    window.addEventListener("message", receive)
    signal.addEventListener("abort", stop)
    send("chat")
  })
}

export function packMessages(messages: Message[], instructions: string, turns = 0) {
  const system = instructions.trim()
  const valid = messages.filter(
    (m, i) => !m.error && (m.content || m.file) && !(m.role === "user" && messages[i + 1]?.error),
  )
  let start = 0
  if (turns) {
    let users = 0
    for (let i = valid.length - 1; i >= 0; i--) {
      if (valid[i].role === "user" && ++users === turns) {
        start = i
        break
      }
    }
  }
  return [
    ...(system ? [{ role: "system", content: system }] : []),
    ...valid.slice(start).map(({ role, content, file }) => ({
      role,
      content: file ? `${content}\n\n--- ${file.name} ---\n${file.text}` : content,
    })),
  ]
}

export async function complete(
  server: Connection,
  messages: Message[],
  settings: Settings,
  signal: AbortSignal,
  emit: (value: string, replace?: boolean) => void,
  budget: { window?: number; reply: number; turns: number },
  onReasoning: (text: string, label: string) => void,
) {
  const chat = {
    model: server.model,
    stream: true,
    temperature: styles[settings.style],
    max_tokens: budget.reply,
    messages: packMessages(messages, settings.instructions, budget.turns),
    ...(budget.window &&
      (server.managedJob || notebookModel || server.adjustableModels?.includes(server.model)) && {
        context_window: budget.window,
      }),
  }
  if (notebookModel) {
    const parser = createReplyParser(emit, onReasoning)
    await notebookReply(chat, signal, parser.push)
    if (!signal.aborted) parser.finish()
    return
  }
  if (server.provider === "colab") {
    const response = await fetch("/api/colab/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat, job: server.managedJob, turnId: newId() }),
      signal,
    })
    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw Error(data.error || "Colab runtime error.")
    }
    await readReply(response, emit, onReasoning)
    return
  }
  const response = await request("chat", server, signal, chat)
  await readReply(response, emit, onReasoning)
}

export function load<T>(key: string, fallback: T): T {
  if (notebookModel) return fallback
  try {
    return JSON.parse(localStorage.getItem("ember." + key) ?? "null") ?? fallback
  } catch {
    return fallback
  }
}
export function save(key: string, value: unknown) {
  if (notebookModel) return true
  try {
    localStorage.setItem("ember." + key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}
