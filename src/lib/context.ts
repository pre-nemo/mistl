import { useEffect, useMemo, useRef, useState } from "react"
import {
  load,
  notebookModel,
  packMessages,
  save,
  type Attachment,
  type Connection,
  type Message,
  type Settings,
} from "./chat"
import { api, type Runtime } from "./models"
import { colabApi, type ColabStatus } from "./colab"
import { textWeight } from "./token-usage"

export type ContextInfo = {
  maximum: number | null
  capacity: number
  auto: number
  fixed: boolean
  cacheBytesPerToken?: number
}
export type Preferences = { size: number; reply: number; turns: number }
const defaultPrefs: Preferences = { size: 0, reply: 0, turns: 0 }
const memory = new Map<string, Preferences>()
export const contextCeiling = 2 ** 24
export const formatTokens = (value: number) => value.toLocaleString("en-US")

export function useContextPrefs(model: string) {
  const key = "context." + model
  const [version, refresh] = useState(0)
  useEffect(() => {
    const update = () => refresh((n) => n + 1)
    window.addEventListener("ember-context", update)
    window.addEventListener("storage", update)
    return () => {
      window.removeEventListener("ember-context", update)
      window.removeEventListener("storage", update)
    }
  }, [])
  const prefs = useMemo(() => {
    const raw = memory.get(key) || load(key, defaultPrefs)
    const valid = (n: number, min: number) =>
      Number.isInteger(n) && n >= min && n <= contextCeiling ? n : 0
    return { size: valid(raw?.size, 128), reply: valid(raw?.reply, 1), turns: valid(raw?.turns, 1) }
  }, [key, version])
  function store(next: Preferences) {
    if (notebookModel || !save(key, next)) memory.set(key, next)
    else memory.delete(key)
    window.dispatchEvent(new Event("ember-context"))
  }
  return { prefs, store }
}

export function activeContext(conn: Connection | null, local: Runtime, cloud: ColabStatus) {
  if (!conn) return
  if (notebookModel) return (window as Window & { emberContext?: ContextInfo }).emberContext
  if (conn.managedJob) {
    const source = conn.provider === "colab" ? cloud : local
    if (source.job === conn.managedJob && source.id === conn.model) return source.context
    return
  }
  const size = conn.limits?.[conn.model]
  if (typeof size === "number")
    return {
      maximum: size,
      capacity: size,
      auto: size,
      fixed: !conn.adjustableModels?.includes(conn.model),
    }
}

export function windowFor(info: ContextInfo | undefined, size: number, managed: boolean) {
  if (info?.fixed && managed) return info.capacity
  if (info?.fixed && notebookModel) return Math.min(size || info.capacity, info.capacity)
  return Math.min(size || info?.auto || 0, info?.maximum || contextCeiling)
}

type Packed = ReturnType<typeof packMessages>
// An estimate only. Count non-ASCII scripts separately so a pasted CJK document
// doesn't look four times smaller than it is. Never drop messages based on this.
export function estimateTokens(messages: Packed) {
  let n = 3
  for (const { content } of messages) {
    n += 4 + Math.ceil(textWeight(content) / 100)
  }
  return n
}

export type Preview = {
  connection: Connection
  messages: Message[]
  instructions: string
  defaultReply: number
  busy: boolean
  reserveTurn: boolean
}

export function usePreview(
  conn: Connection | null,
  messages: Message[],
  text: string,
  file: Attachment | undefined,
  settings: Settings,
  busy: boolean,
) {
  return useMemo(() => {
    if (!conn) return
    const last = messages.at(-1)
    const retry = !text.trim() && !file && last?.role === "assistant" && !!last.error
    const draft: Message = { role: "user", content: text.trim(), file }
    return {
      connection: conn,
      reserveTurn: !retry && !draft.content && !file,
      messages: retry
        ? messages.slice(0, -1)
        : busy || (!draft.content && !file)
          ? messages
          : [...messages, draft],
      instructions: settings.instructions,
      defaultReply: [512, 2048, 4096][settings.length],
      busy,
    }
  }, [conn, messages, text, file, settings.instructions, settings.length, busy])
}

export function useUsage(preview: Preview | undefined, turns: number) {
  const [result, setResult] = useState<{ key: symbol; tokens: number }>()
  const [check, setCheck] = useState<{ key: symbol }>()
  const input = useMemo(() => {
    // During generation the per-request meter owns the count. Do not repack
    // or re-tokenize the entire history on each animation frame.
    if (!preview || preview.busy) return []
    // A blank draft still takes one of the requested turns in the next prompt.
    const history = preview.reserveTurn && turns ? turns - 1 : turns
    return packMessages(turns && !history ? [] : preview.messages, preview.instructions, history)
  }, [preview, turns])
  const estimate = useMemo(() => (input.length ? estimateTokens(input) : 0), [input])
  // Never retain a copy of a past draft or attachment in count state.
  const key = useMemo(() => Symbol(), [input])
  const cloud = preview?.connection.provider === "colab"
  const job = preview?.connection.managedJob
  const eligible = !!job && !preview?.busy && input.at(-1)?.role === "user"
  const run = eligible && (!cloud || check?.key === key)
  const pending = useRef<{ input: Packed; start: () => Promise<number> } | null>(null)
  useEffect(() => {
    if (!run) return
    const controller = new AbortController()
    async function measure() {
      try {
        const request = cloud ? colabApi : api
        const { tokens } = await request<{ tokens: number }>(
          "count",
          { job, messages: input },
          controller.signal,
        )
        if (!controller.signal.aborted && Number.isSafeInteger(tokens) && tokens > 0) {
          setResult({ key, tokens })
          return tokens
        }
      } catch {
        // An interrupted or unavailable tokenizer leaves the estimate in place.
      }
      if (!controller.signal.aborted) setResult({ key, tokens: -1 })
      return -1
    }
    let task: Promise<number> | undefined
    const start = () => (task ??= measure())
    pending.current = { input, start }
    const timer = setTimeout(start, cloud ? 0 : 360)
    return () => {
      pending.current = null
      clearTimeout(timer)
      controller.abort()
    }
  }, [input, job, run, cloud, check, key])
  const count = result?.key === key ? result.tokens : undefined
  const exact = count != null && count >= 0
  return {
    used: exact ? count : estimate,
    exact,
    failed: count === -1,
    checking: run && count === undefined,
    beforeSend: async () => {
      if (exact) return count
      const current = pending.current
      if (cloud || !current || current.input !== input) return -1
      const n = await current.start()
      return pending.current === current ? n : null
    },
    check:
      eligible && cloud && !exact
        ? () => {
            setResult(undefined)
            setCheck({ key })
          }
        : null,
  }
}
