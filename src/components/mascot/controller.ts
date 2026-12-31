import { canvasPainter } from "./canvas"
import type { Look } from "./look"
import { gaze, motion, resolution } from "./motion.mjs"

type Options = { look: Look; reduce: boolean; paused: boolean }

export function attachMascot(element: HTMLButtonElement, initial: Options) {
  const state = motion()
  const system = matchMedia("(prefers-reduced-motion: reduce)")
  const events = new AbortController()
  const { signal } = events
  const flat = document.createElement("canvas")
  const fallback = canvasPainter(flat)
  element.append(flat)
  let painter = fallback
  let gpu: WebGL2RenderingContext | undefined
  let options = initial
  let reduced = options.reduce || system.matches
  let visible = false
  let active = false
  let attempted = false
  let width = 0
  let raf = 0
  let previous = 0
  let blinkTimer = 0
  let smileTimer = 0
  let quality = 1
  let slow = 0
  let fast = 0
  let pointer: { id: number; x: number; y: number } | null = null
  let dragged = false
  let aim: { x: number; y: number } | null = null
  const target = state.target

  function invalidate() {
    if (active && !raf) raf = requestAnimationFrame(tick)
  }

  function draw() {
    const size = resolution(width, window.devicePixelRatio, quality)
    painter.draw(state.frame, options.look, size)
  }

  function tick(now: number) {
    raf = 0
    const dt = previous ? (now - previous) / 1000 : 1 / 60
    // Track sustained missed frames, ignoring the first frame after sleep.
    if (previous && dt > 0) {
      slow = Math.max(0, slow + (dt > 0.026 ? 1 : -0.18))
      if (slow > 5 && quality > 0.65) {
        quality *= 0.8
        slow = 0
      } else if (slow === 0 && quality < 1 && dt < 0.019) {
        // Restore detail only after a sustained run of smooth motion.
        fast++
        if (fast > 90) {
          quality = Math.min(1, quality / 0.8)
          fast = 0
        }
      } else {
        fast = 0
      }
    }
    if (aim) {
      const rect = element.getBoundingClientRect()
      const x = aim.x - rect.left - rect.width / 2
      const y = rect.top + rect.height / 2 - aim.y
      Object.assign(target, gaze(x, y, width))
      aim = null
    }
    const moving = state.advance(now, dt, reduced)
    draw()
    previous = moving ? now : 0
    if (moving) invalidate()
  }

  function useFallback() {
    if (signal.aborted) return
    painter.dispose()
    painter = fallback
    releaseContext()
    if (active) draw()
    element.replaceChildren(flat)
    element.dataset.renderer = "canvas"
  }

  function releaseContext() {
    if (gpu && !gpu.isContextLost()) gpu.getExtension("WEBGL_lose_context")?.loseContext()
    gpu = undefined
  }

  async function upgrade() {
    if (attempted) return
    attempted = true
    element.dataset.renderer = "canvas"
    try {
      const canvas = document.createElement("canvas")
      const context = canvas.getContext("webgl2", {
        alpha: true,
        antialias: true,
        powerPreference: "low-power",
        stencil: false,
        failIfMajorPerformanceCaveat: true,
      })
      if (!context) return
      gpu = context
      // Some software drivers pass the performance caveat check. Rasterizing
      // thousands of triangles on the CPU costs more than our canvas path.
      const info = context.getExtension("WEBGL_debug_renderer_info")
      if (
        info &&
        /SwiftShader|llvmpipe|softpipe|Software Rasterizer|Basic Render Driver/i.test(
          context.getParameter(info.UNMASKED_RENDERER_WEBGL),
        )
      ) {
        releaseContext()
        return
      }
      const { scene } = await import("./scene")
      if (signal.aborted || context.isContextLost()) return
      if (!active) {
        attempted = false
        releaseContext()
        return
      }
      canvas.addEventListener("webglcontextlost", useFallback, { signal, once: true })
      painter = scene(canvas, context)
      draw()
      element.replaceChildren(canvas)
      element.dataset.renderer = "webgl"
    } catch {
      useFallback()
    }
  }

  function nextBlink() {
    clearTimeout(blinkTimer)
    if (!active || reduced) return
    blinkTimer = window.setTimeout(
      () => {
        state.blink(performance.now())
        invalidate()
        nextBlink()
      },
      3400 + Math.random() * 3400,
    )
  }

  function rest() {
    pointer = null
    aim = null
    Object.assign(target, { x: 0, y: 0, dragging: false, pressed: false })
    invalidate()
  }

  function sync() {
    const next = visible && !document.hidden && !options.paused && width > 0
    const still = options.reduce || system.matches
    if (next === active && still === reduced) return
    reduced = still
    active = next
    previous = 0
    cancelAnimationFrame(raf)
    raf = 0
    rest()
    nextBlink()
    if (active) void upgrade()
  }

  function down(event: PointerEvent) {
    if (!active || reduced || !event.isPrimary || event.button !== 0) return
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY }
    dragged = false
    target.pressed = true
    element.setPointerCapture(event.pointerId)
    invalidate()
  }
  function move(event: PointerEvent) {
    if (!active || reduced || !event.isPrimary) return
    if (pointer) {
      if (pointer.id !== event.pointerId) return
      const x = event.clientX - pointer.x
      const y = pointer.y - event.clientY
      if (!dragged && Math.hypot(x, y) < 5) return
      dragged = target.dragging = true
      aim = null
      Object.assign(target, gaze(x * 2, y * 2, width))
    } else {
      if (event.pointerType === "touch") return
      aim = { x: event.clientX, y: event.clientY }
    }
    invalidate()
  }
  function up(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return
    rest()
    if (!dragged) move(event)
  }
  function activate(event: MouseEvent) {
    if (!active || (!reduced && event.detail && dragged)) return
    state.greet(performance.now())
    nextBlink()
    invalidate()
    if (reduced) {
      clearTimeout(smileTimer)
      smileTimer = window.setTimeout(invalidate, 570)
    }
  }
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    sync()
  })
  const resize = new ResizeObserver(([entry]) => {
    width = entry.contentRect.width
    sync()
    invalidate()
  })
  intersection.observe(element)
  resize.observe(element)
  system.addEventListener("change", sync, { signal })
  document.addEventListener("visibilitychange", sync, { signal })
  element.addEventListener("pointerdown", down, { signal })
  element.addEventListener("pointerup", up, { signal })
  element.addEventListener("pointercancel", rest, { signal })
  element.addEventListener("lostpointercapture", up, { signal })
  element.addEventListener("click", activate, { signal })
  window.addEventListener("pointermove", move, { signal, passive: true })
  window.addEventListener("blur", rest, { signal })
  document.documentElement.addEventListener(
    "pointerleave",
    () => {
      if (!pointer) rest()
    },
    { signal },
  )

  return {
    update(next: Options) {
      options = next
      sync()
      invalidate()
    },
    dispose() {
      events.abort()
      active = false
      resize.disconnect()
      intersection.disconnect()
      clearTimeout(blinkTimer)
      clearTimeout(smileTimer)
      cancelAnimationFrame(raf)
      painter.dispose()
      releaseContext()
      element.replaceChildren()
    },
  }
}
