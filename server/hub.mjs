import { setTimeout as delay } from "node:timers/promises"
import { weights, textConditional } from "./weights.mjs"
import { auxiliary } from "../src/lib/engines.mjs"
const hub = "https://huggingface.co/api/models"

// At most one retry within the original time budget, only for Hub metadata
// reads. Byte ranges have their own resumable transfer policy.
export async function fetchMetadata(url, options) {
  const { signal } = options
  signal.throwIfAborted()
  try {
    const res = await fetch(url, options)
    if (![408, 502, 503, 504].includes(res.status) || res.headers.has("retry-after")) return res
    await res.body?.cancel()
  } catch (error) {
    signal.throwIfAborted()
    if (
      ![
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_SOCKET",
        "ECONNRESET",
        "ETIMEDOUT",
        "EAI_AGAIN",
      ].includes(error.cause?.code)
    )
      throw error
  }
  await delay(250, undefined, { signal })
  return fetch(url, options)
}
// A direct result already contains the exact pinned file manifest. Share the
// last few public snapshots with the checker instead of refetching on a click.
const snapshots = new Map()
export function knownSnapshot(id, revision) {
  return snapshots.get(id + "@" + revision)
}
const fields = [
  "gguf",
  "safetensors",
  "likes",
  "downloads",
  "tags",
  "gated",
  "library_name",
  "pipeline_tag",
  "lastModified",
  "config",
]
const sorts = { Popular: "downloads", Trending: "trendingScore", Newest: "lastModified" }
export const validId = (id) =>
  typeof id === "string" &&
  /^[a-zA-Z0-9_][\w.-]{0,95}\/[a-zA-Z0-9_][\w.-]{0,95}$/.test(id) &&
  !/\.\.|--|[.-](?:\/|$)|\.git$/.test(id)

export function summarize(raw) {
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === "string") : []
  const config = raw.config || {}
  const contextMax = [
    raw.gguf?.context_length,
    config.text_config?.max_position_embeddings,
    config.max_position_embeddings,
    config.n_positions,
    config.max_seq_len,
    config.seq_length,
  ].find((n) => Number.isSafeInteger(n) && n > 0 && n <= 2 ** 24)
  const info = weights(raw, tags)
  // Packed tensor element counts are not the original parameter counts.
  const packed = ["exl2", "exl3", "awq", "gptq"].includes(info.format)
  const declared = raw.id.split("/")[1].match(/(?:^|[-_.])(\d+(?:\.\d+)?)b(?:[-_.]|$)/i)
  const params = packed
    ? declared
      ? Number(declared[1]) * 1e9
      : null
    : raw.gguf?.total || raw.safetensors?.total
  return {
    id: raw.id,
    ...(textConditional(config.architectures?.[0]) && { conditional: true }),
    ...(contextMax && { contextMax }),
    params: Number.isFinite(params) && params > 0 ? params : null,
    likes: raw.likes ?? null,
    downloads: raw.downloads ?? null,
    architecture:
      typeof config.model_type === "string" ? config.model_type : raw.gguf?.architecture || "—",
    license: tags.find((t) => t.startsWith("license:"))?.slice(8) || "",
    ...info,
    approximate: packed && !!declared,
    updated: raw.lastModified || "",
  }
}

export async function catalog(
  {
    query = "",
    sort = "Popular",
    size = "",
    family = "",
    license = "",
    format = "",
    cursor = "",
    revision = "",
  },
  signal,
) {
  if (
    [query, sort, size, family, license, format, cursor].some((x) => typeof x !== "string") ||
    query.length > 700 ||
    cursor.length > 4096
  )
    throw Error("Invalid search.")
  const term = query
    .trim()
    .replace(/^https?:\/\/huggingface\.co\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/$/, "")
  const path = term.match(/^([\w.-]+\/[\w.-]+)\/(?:blob|resolve|tree)\/main(?:\/(.*))?$/)
  const search = path?.[1] || term
  const direct = validId(search)
  if (revision && (!direct || typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)))
    throw Error("Invalid revision.")
  const url = new URL(direct ? hub + "/" + search + (revision ? "/revision/" + revision : "") : hub)
  const p = url.searchParams
  if (direct) p.set("blobs", "true")
  else {
    for (const f of fields) p.append("expand", f)
    p.set("limit", "24")
    p.set("sort", Object.hasOwn(sorts, sort) ? sorts[sort] : "downloads")
    const filter = format.toLowerCase()
    if (["gguf", "awq", "gptq", "fp8", "exl2", "exl3", "bitsandbytes", "mlx"].includes(filter))
      p.append("filter", filter)
    else if (!search) p.append("filter", "conversational")
    else if (!/gguf|exl[23]|mlx|gemma|qwen|[- ]vl/i.test(search))
      p.append("filter", "text-generation")
    if (search) p.set("search", search)
    if (size) p.set("num_parameters", size)
    if (family) p.append("filter", family)
    if (license) p.append("filter", "license:" + license)
    if (cursor) p.set("cursor", cursor)
  }
  const r = await fetchMetadata(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: "error",
  })
  if (!r.ok) {
    if ([401, 403, 404].includes(r.status) && direct)
      throw Error("No public model found with that ID.")
    if (r.status === 429) throw Error("Hugging Face is busy. Try again in a moment.")
    throw Error("Couldn’t reach the Hugging Face catalog.")
  }
  const data = await r.json()
  if (
    direct &&
    data.id === search &&
    Array.isArray(data.siblings) &&
    /^[a-f0-9]{40}$/.test(data.sha)
  ) {
    if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value)
    snapshots.set(data.id + "@" + data.sha, data)
  }
  const next = r.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
  // Never follow arbitrary pagination links. Pass only the cursor to the same Hub endpoint.
  const models = (direct ? [data] : data).filter((x) => validId(x.id)).map(summarize)
  // EXL repositories often keep just a README on main and put each precision on a named branch.
  const model = models[0]
  if (
    direct &&
    !revision &&
    model &&
    ["exl2", "exl3"].includes(model.format) &&
    !model.variants?.length
  ) {
    const refs = await fetchMetadata(hub + "/" + search + "/refs", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      redirect: "error",
    })
    if (refs.ok) {
      const { branches } = await refs.json()
      const variants = (branches || [])
        .filter((b) => /^[a-f0-9]{40}$/.test(b.targetCommit) && /^[\w.-]{1,38}bpw$/i.test(b.name))
        .map((b) => ({
          format: model.format,
          label: b.name,
          revision: b.targetCommit,
          bits: parseFloat(b.name.match(/([\d.]+)bpw$/i)?.[1]),
        }))
        .filter((b) => Number.isFinite(b.bits))
        .sort(
          (a, b) => Math.abs(a.bits - 4) - Math.abs(b.bits - 4) || b.label.localeCompare(a.label),
        )
      if (variants.length) {
        model.variants = variants
        model.unsupported = ""
      }
    }
  }
  if (path?.[2] && models[0]?.variants) {
    const selected = decodeURIComponent(path[2])
    if (/\.gguf$/i.test(selected) && auxiliary(selected))
      throw Error("That GGUF is a helper file. Paste the repository link to choose the main model.")
    if (/\.gguf$/i.test(selected) && !models[0].variants.some((v) => v.file === selected)) {
      throw Error(
        "That GGUF file is unavailable. Paste the model repository link to choose a file.",
      )
    }
    models[0].variants.sort((a, b) => Number(b.file === selected) - Number(a.file === selected))
  }
  return {
    models,
    cursor: next ? new URL(next).searchParams.get("cursor") || "" : "",
  }
}
