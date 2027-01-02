import { useEffect, useState } from "react"
import { load, save } from "@/lib/chat"
import { api, emptyFilters, matches, sizes, snapshot, type Model, type Sort } from "@/lib/models"

type Page = { models: Model[]; cursor: string }
const blank: Page = { models: [], cursor: "" }
export function useCatalog(initialQuery = "") {
  const [query, setQuery] = useState(initialQuery)
  const [sort, setSort] = useState<Sort>("Picks")
  const [related, setRelated] = useState<{ alternatives: string; exclude: string }>()
  const [bookmarks, setBookmarks] = useState<Model[]>(() => load("bookmarks", []))
  const [storageError, setStorageError] = useState(false)
  const [saved, setSaved] = useState(false)
  const [filters, setFilters] = useState(emptyFilters)
  const [result, setResult] = useState(blank)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState("")
  const [revision, retry] = useState(0)
  const search = query.trim()
  const active = Object.values(filters).filter(Boolean).length
  const live = !saved && (!!search || sort !== "Picks" || active > 0)
  const local: Model[] = saved ? bookmarks : snapshot.models
  const fallback = !related && live && !!error && !page
  const term = search.toLowerCase().replace(/^https?:\/\/huggingface\.co\//, "")
  const source =
    live && !fallback ? result.models : local.filter((m) => m.id.toLowerCase().includes(term))
  const models = source.filter((m) => matches(m, filters))
  const shownSort = sort === "Picks" && live ? "Popular" : sort

  useEffect(() => {
    const controller = new AbortController()
    setError("")
    if (!page) setResult(blank)
    setLoading(live)
    if (!live) return
    const timer = setTimeout(
      async () => {
        try {
          const next = await api<Page>(
            "search",
            {
              query: search,
              ...related,
              sort: shownSort,
              size: sizes[filters.size] || "",
              family: filters.family,
              license: filters.license,
              format: filters.format,
              cursor: page,
            },
            controller.signal,
          )
          if (!controller.signal.aborted)
            setResult((old) => {
              if (!page) return next
              const ids = new Set(old.models.map((m) => m.id))
              return {
                cursor: next.cursor,
                models: [...old.models, ...next.models.filter((m) => !ids.has(m.id))],
              }
            })
        } catch (e) {
          if (!controller.signal.aborted) setError((e as Error).message)
        } finally {
          if (!controller.signal.aborted) setLoading(false)
        }
      },
      search && !page && !related ? 320 : 0,
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [live, search, shownSort, filters, page, revision, related])
  function bookmark(model: Model) {
    const next = bookmarks.some((m) => m.id === model.id)
      ? bookmarks.filter((m) => m.id !== model.id)
      : [model, ...bookmarks]
    setStorageError(!save("bookmarks", next))
    setBookmarks(next)
  }
  function reset() {
    setRelated(undefined)
    setQuery("")
    setFilters(emptyFilters)
    setSort("Picks")
    setPage("")
  }
  return {
    models,
    loading,
    error,
    query,
    shownSort,
    bookmarks,
    storageError,
    retrySave: () => setStorageError(!save("bookmarks", bookmarks)),
    bookmark,
    saved,
    filters,
    active,
    live,
    fallback: fallback && models.length > 0,
    related: related?.alternatives,
    alternatives: (query: string, exclude: string, gpu?: string) => {
      reset()
      setSaved(false)
      setQuery(query)
      if (gpu) setRelated({ exclude, alternatives: gpu })
    },
    search: (value: string) => {
      setRelated(undefined)
      setQuery(value)
      setPage("")
    },
    order: (value: Sort) => {
      if (value === "Picks") reset()
      else {
        setSort(value)
        setPage("")
      }
    },
    filter: (value: typeof filters) => {
      setRelated(undefined)
      setFilters(value)
      setPage("")
    },
    tab: (value: boolean) => {
      reset()
      setSaved(value)
    },
    reset,
    next: result.cursor && live ? () => setPage(result.cursor) : null,
    retry: () => retry((n) => n + 1),
  }
}
