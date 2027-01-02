import { useRef, useLayoutEffect, useState } from "react"
import {
  LibraryBig,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  SquarePen,
} from "lucide-react"
import { notebookModel, load, save, type Settings as Preferences } from "@/lib/chat"
import { IconButton } from "./Controls"
import { HistoryList, type Library } from "./History"
import { ProjectList } from "./agent/Projects"
import type { Projects } from "@/lib/projects"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import mark from "/mistl.svg?inline"

type Props = {
  projects: Projects
  startProject: (id: string) => void
  settings: Preferences
  library: Library
  start: () => void
  search: () => void
  preferences: () => void
  models: () => void
}
export function Sidebar({
  settings,
  library,
  start,
  search,
  preferences,
  models,
  projects,
  startProject,
}: Props) {
  const [compact, setCompact] = useState(() => load("compact", false))
  const [drawer, setDrawer] = useState(false)
  const sidebar = useRef<HTMLElement>(null)
  const movement = useRef<Animation | null>(null)
  const before = useRef<number | null>(null)
  function toggle() {
    const main = sidebar.current?.parentElement?.querySelector("main")
    if (main) {
      const bounds = main.getBoundingClientRect()
      before.current = bounds.left + bounds.width / 2
    }
    save("compact", !compact)
    setCompact(!compact)
  }
  useLayoutEffect(() => {
    const main = sidebar.current?.parentElement?.querySelector("main")
    if (!main || before.current === null) return
    movement.current?.cancel()
    const bounds = main.getBoundingClientRect()
    const offset = before.current - (bounds.left + bounds.width / 2)
    before.current = null
    if (document.documentElement.hasAttribute("data-keyboard")) {
      sidebar.current?.querySelector("button")?.focus()
      return
    }
    if (
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.hasAttribute("data-reduce")
    )
      return
    movement.current = main.animate(
      [{ transform: "translateX(" + offset + "px)" }, { transform: "translateX(0)" }],
      { duration: 240, easing: "cubic-bezier(.23,1,.32,1)" },
    )
  }, [compact])
  function go(fn: () => void) {
    setDrawer(false)
    fn()
  }
  function full(mobile: boolean) {
    const scoped: Library = { ...library, select: (t) => go(() => library.select(t)) }
    const ids = new Set(projects.items.map((p) => p.id))
    return (
      <div className="sidebar-inner">
        <div className="wordmark">
          <img src={mark} alt="" />
          Mistl
          {!mobile && (
            <IconButton className="ml-auto" label="Collapse sidebar" side="right" onClick={toggle}>
              <PanelLeftClose />
            </IconButton>
          )}
        </div>
        <Button size="sm" className="side-link new-chat" variant="ghost" onClick={() => go(start)}>
          <SquarePen />
          New chat<kbd aria-hidden>Ctrl ⇧ O</kbd>
        </Button>
        <Button size="sm" className="side-link" variant="ghost" onClick={() => go(search)}>
          <Search />
          Search chats<kbd aria-hidden>Ctrl K</kbd>
        </Button>
        {!notebookModel && (
          <Button size="sm" className="side-link" variant="ghost" onClick={() => go(models)}>
            <LibraryBig />
            Model library
          </Button>
        )}
        <HistoryList
          library={{
            ...scoped,
            threads: library.threads.filter((t) => !t.projectId || !ids.has(t.projectId)),
          }}
        >
          {!notebookModel && (
            <ProjectList projects={projects} library={scoped} start={startProject} go={go} />
          )}
        </HistoryList>
        <Button
          variant="ghost"
          className="account"
          aria-label="Settings"
          onClick={() => go(preferences)}
        >
          <span data-variant="avatar" className={"avatar a" + settings.avatar}>
            {settings.name.slice(0, 1).toUpperCase()}
          </span>
          <span className="truncate">{settings.name.trim() || "Settings"}</span>
          <Settings className="ml-auto" />
        </Button>
      </div>
    )
  }
  return (
    <>
      <aside ref={sidebar} className={compact ? "sidebar compact" : "sidebar"} aria-label="Chats">
        {compact ? (
          <div className="rail">
            <IconButton label="Expand sidebar" side="right" onClick={toggle}>
              <PanelLeftOpen />
            </IconButton>
            <IconButton className="new-chat" label="New chat" side="right" onClick={start}>
              <SquarePen />
            </IconButton>
            <IconButton label="Search chats" side="right" onClick={search}>
              <Search />
            </IconButton>
            {!notebookModel && (
              <IconButton label="Model library" side="right" onClick={models}>
                <LibraryBig />
              </IconButton>
            )}
            <IconButton className="mt-auto" label="Settings" side="right" onClick={preferences}>
              <Settings />
            </IconButton>
          </div>
        ) : (
          full(false)
        )}
      </aside>
      <IconButton className="open-sidebar" label="Open sidebar" onClick={() => setDrawer(true)}>
        <PanelLeft />
      </IconButton>
      <Dialog open={drawer} onOpenChange={setDrawer}>
        <DialogContent aria-describedby={undefined} className="mobile-sidebar">
          <DialogTitle className="sr-only">Chats</DialogTitle>
          {full(true)}
        </DialogContent>
      </Dialog>
    </>
  )
}
