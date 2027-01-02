import { Activity, Issue, Notice } from "../Feedback"
import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import {
  ArrowLeft,
  ArrowUpRight,
  Bookmark,
  ChevronRight,
  Download,
  Heart,
  Search,
  X,
} from "lucide-react"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { IconButton } from "../Controls"
import { getPreferred, snapshot, unit, type Platform } from "@/lib/models"
import { isColabActive, type ColabController } from "@/lib/colab"
import { useCatalog } from "./use-catalog"
import type { LocalRunner } from "./use-runtime"
import { ModelMark } from "./ModelMark"
import { FiltersButton, Order } from "./Filters"
import { RunPanel, ActiveRun } from "./RunPanel"
import { gpuSelection } from "../ComputeControls"
import "./library.css"

type Props = {
  back: () => void
  runner: LocalRunner
  colab: ColabController
  busy: boolean
  monitor: (platform: Platform) => void
  initial?: Platform
  preferred?: string
}
export default function ModelLibrary({
  back,
  runner,
  colab,
  busy,
  monitor,
  initial,
  preferred = "",
}: Props) {
  const [platform, choose] = useState<Platform>(initial ?? getPreferred)
  const [selected, select] = useState(preferred)
  const [detail, showDetail] = useState(!!preferred)
  const c = useCatalog(preferred)
  const exact = c.models.find((m) => m.id === selected)
  const active = exact || c.models[0]
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const narrow = () => matchMedia("(max-width: 860px)").matches
  const [compact, setCompact] = useState(narrow)
  useEffect(() => {
    const query = matchMedia("(max-width: 860px)")
    const resize = () => setCompact(query.matches)
    query.addEventListener("change", resize)
    return () => query.removeEventListener("change", resize)
  }, [])
  const anyActive = runner.running || colab.status.hasRuntime || isColabActive(colab.status.phase)

  function returnToList() {
    showDetail(false)
    requestAnimationFrame(() =>
      list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus(),
    )
  }
  function keys(e: KeyboardEvent) {
    if (document.querySelector('[role="menu"],[role="dialog"]')) return
    if (e.key === "Escape" && detail && narrow()) {
      e.stopPropagation()
      returnToList()
    }
    if (e.key === "Escape" && document.activeElement === input.current && c.query) {
      e.stopPropagation()
      c.search("")
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault()
      input.current?.focus()
    }
  }
  return (
    <div className="catalog" data-detail={!!(detail && exact)} onKeyDown={keys}>
      <div className="catalog-top">
        <Button variant="ghost" size="sm" onClick={back}>
          <ArrowLeft />
          Back to chat
        </Button>
        <a href="https://huggingface.co/models" target="_blank" rel="noreferrer">
          Hugging Face
          <ArrowUpRight />
        </a>
      </div>
      <div className="catalog-body">
        <main className="explorer">
          <div className="catalog-title">
            <h1>Model library</h1>
            <Button
              size="sm"
              variant="ghost"
              className="saved-tab"
              aria-pressed={c.saved}
              onClick={() => c.tab(!c.saved)}
            >
              <Bookmark fill={c.saved ? "currentColor" : "none"} />
              Saved{c.bookmarks.length > 0 && <span>{c.bookmarks.length}</span>}
            </Button>
          </div>
          <div className="catalog-search">
            <Search />
            <Input
              ref={input}
              aria-label="Search Hugging Face"
              type="text"
              placeholder={c.saved ? "Search saved models" : "Model name or link"}
              maxLength={700}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={c.query}
              onChange={(e) => c.search(e.target.value)}
              onKeyDown={(e) => {
                if ((e.key === "ArrowDown" || e.key === "Enter") && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  list.current?.querySelector<HTMLButtonElement>(".model-link")?.focus()
                }
              }}
            />
            {c.query && (
              <IconButton
                size="icon-sm"
                label="Clear search"
                onClick={() => {
                  c.search("")
                  input.current?.focus()
                }}
              >
                <X />
              </IconButton>
            )}
            <FiltersButton filters={c.filters} apply={c.filter} active={c.active} />
          </div>
          {anyActive && <ActiveRun runner={runner} colab={colab} monitor={monitor} />}
          {runner.error && (
            <div className="catalog-status">
              <Issue message={runner.error} context="local" retry={runner.retry} />
            </div>
          )}
          {c.storageError && (
            <div className="catalog-status">
              <Notice
                title="Saved models couldn’t be updated"
                hint="Your changes will last until this tab closes."
                action={
                  <Button variant="outline" size="sm" onClick={c.retrySave}>
                    Try again
                  </Button>
                }
              />
            </div>
          )}
          <div className="list-tools">
            <span>
              {c.loading && !c.models.length ? (
                <Activity label={c.related ? "Checking versions" : "Finding models"} />
              ) : c.related ? (
                "Versions for " + c.related
              ) : c.saved ? (
                "Saved models"
              ) : c.query.trim() ? (
                "Search results"
              ) : c.live ? (
                "Chat models"
              ) : (
                "Selected for Mistl"
              )}
            </span>
            {c.active > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => c.filter({ family: "", size: "", license: "", format: "" })}
              >
                Clear filters
              </Button>
            )}
            {c.related ? (
              <Button variant="ghost" size="sm" onClick={() => c.search(c.query)}>
                All results
              </Button>
            ) : (
              !c.saved && <Order sort={c.shownSort} order={c.order} />
            )}
          </div>
          <div className="model-list" ref={list} aria-busy={c.loading}>
            {c.error && (
              <div className="catalog-status">
                <Issue message={c.error} context="search" retry={c.retry} />
              </div>
            )}
            {c.fallback && <small className="snapshot">Saved picks from {snapshot.asOf}</small>}
            {c.models.map((model, i) => {
              const [publisher, name] = model.id.split("/")
              const saved = c.bookmarks.some((b) => b.id === model.id)
              return (
                <div key={model.id} className="model-row" data-selected={active.id === model.id}>
                  <button
                    className="model-link"
                    title={model.id}
                    aria-current={active.id === model.id}
                    onClick={() => {
                      document.querySelector(".detail-column")?.scrollTo(0, 0)
                      select(model.id)
                      showDetail(true)
                      if (narrow())
                        requestAnimationFrame(() =>
                          document.querySelector<HTMLButtonElement>(".back-to-results")?.focus(),
                        )
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault()
                        list.current
                          ?.querySelectorAll<HTMLButtonElement>(".model-link")
                          [i + (e.key === "ArrowDown" ? 1 : -1)]?.focus()
                      }
                    }}
                  >
                    <ModelMark id={model.id} />
                    <span className="model-identity">
                      <strong>{name}</strong>
                      <span>
                        <span className="truncate">{publisher}</span>
                        {model.params != null && (
                          <b>
                            {model.approximate ? "~" : ""}
                            {unit(model.params)}
                          </b>
                        )}
                        {model.format && (
                          <b>
                            {model.format === "bitsandbytes"
                              ? "BNB"
                              : model.format === "compressed-tensors"
                                ? "CT"
                                : model.format.toUpperCase()}
                          </b>
                        )}
                      </span>
                    </span>
                    <span className="counts">
                      <span aria-label={unit(model.downloads) + " downloads"}>
                        <Download />
                        {unit(model.downloads)}
                      </span>
                      <span aria-label={unit(model.likes) + " likes"}>
                        <Heart />
                        {unit(model.likes)}
                      </span>
                    </span>
                    <ChevronRight className="row-arrow" />
                  </button>
                  <IconButton
                    label={(saved ? "Unsave " : "Save ") + model.id}
                    className="bookmark"
                    aria-pressed={saved}
                    onClick={() => c.bookmark(model)}
                  >
                    <Bookmark fill={saved ? "currentColor" : "none"} />
                  </IconButton>
                </div>
              )
            })}
            {c.loading ? (
              c.models.length ? (
                <div className="empty">
                  <Activity label="Loading more models" />
                </div>
              ) : (
                <div className="model-search-wait" role="status">
                  <span className="sr-only">Searching Hugging Face</span>
                  {[68, 42, 58, 50].map((width, i) => (
                    <div aria-hidden key={i}>
                      <i />
                      <span style={{ width: width + "%" }} />
                    </div>
                  ))}
                </div>
              )
            ) : (
              <>
                {!c.models.length && !c.error && (
                  <div role="status" className="empty-result">
                    <div>
                      <strong>
                        {c.related
                          ? "No clear fit for " + c.related
                          : c.saved && !c.bookmarks.length
                            ? "No saved models yet"
                            : "No matching models"}
                      </strong>
                      {c.related
                        ? "Try a smaller model or see all results."
                        : c.saved && !c.bookmarks.length
                          ? "Bookmark a model to find it here."
                          : c.active
                            ? "Try fewer filters."
                            : "Try a model name or a Hugging Face link."}
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        c.tab(false)
                        input.current?.focus()
                      }}
                    >
                      Browse models
                    </Button>
                  </div>
                )}
                {c.next && !c.error && (
                  <Button variant="ghost" className="more-results" onClick={c.next}>
                    Load more
                  </Button>
                )}
              </>
            )}
            {!c.live && !c.saved && (
              <small className="snapshot">Hugging Face snapshot from {snapshot.asOf}</small>
            )}
          </div>
        </main>
        <aside className="detail-column">
          {active ? (
            <RunPanel
              key={JSON.stringify([active.id, active.revision, active.variants?.[0]?.file])}
              visible={!compact || detail}
              model={active}
              runner={runner}
              colab={colab}
              platform={platform}
              choose={choose}
              busy={busy}
              monitor={monitor}
              back={returnToList}
              alternatives={() => {
                const term = active.id
                  .split("/")
                  .pop()!
                  .replace(
                    /[-_. ](?:GGUF|AWQ|GPTQ|EXL[23]|MLX|FP8|NF4|bitsandbytes|StrixHalo|ROCmFPX)\b.*$/i,
                    "",
                  )
                  .split(/[-_]/)
                  .slice(0, 4)
                  .join("-")
                c.alternatives(
                  term,
                  active.id,
                  platform === "Colab" ? gpuSelection(colab).gpu?.id : undefined,
                )
                select("")
                showDetail(false)
                requestAnimationFrame(() => {
                  // Leave room for the results on phones instead of opening the keyboard.
                  if (!narrow()) {
                    input.current?.focus()
                    input.current?.select()
                  }
                })
              }}
            />
          ) : null}
        </aside>
      </div>
    </div>
  )
}
