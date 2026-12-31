import { colors, sculpt, type Look, type Painter } from "./look"

// Parallel projection for devices without WebGL2. Cache the equator of
// the same surface, then project the eyes and light it with two gradients.
export function canvasPainter(canvas: HTMLCanvasElement): Painter {
  const ctx = canvas.getContext("2d")!
  let shape: Look["shape"] | undefined
  let outline: Path2D
  return {
    draw(p, look, size) {
      if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size
      if (look.shape !== shape) {
        shape = look.shape
        outline = new Path2D()
        for (let i = 0; i < 160; i++) {
          const angle = (i * Math.PI) / 80
          const [x, y] = sculpt(shape, Math.cos(angle), Math.sin(angle), 0)
          outline.lineTo(x, y)
        }
        outline.closePath()
      }
      const [tint, light] = colors[look.color]
      const dx = Math.sin(p.yaw),
        dy = Math.sin(p.pitch)
      const depth = look.shape === "Star" ? 0.68 : 0.86
      ctx.clearRect(0, 0, size, size)
      ctx.save()
      ctx.translate(size / 2, size / 2)
      ctx.scale(size / 2.92, -size / 2.92)
      ctx.rotate(p.roll)
      ctx.scale((1 - 0.13 * dx * dx) / Math.sqrt(p.height), p.height)
      const shade = ctx.createRadialGradient(-0.32, 0.54, 0, -0.25, 0.47, 1.48)
      shade.addColorStop(0, light)
      shade.addColorStop(0.56, tint)
      shade.addColorStop(1, "#162746")
      ctx.fillStyle = shade
      ctx.fill(outline)
      ctx.clip(outline)
      const rim = ctx.createRadialGradient(0, 0, 0.68, 0, 0, 1.09)
      rim.addColorStop(0, light + "00")
      rim.addColorStop(1, light + "95")
      ctx.fillStyle = rim
      ctx.fillRect(-1.25, -1.25, 2.5, 2.5)
      ctx.translate(dx * depth, dy * depth)
      ctx.scale(Math.cos(p.yaw), Math.cos(p.pitch))
      ctx.translate(p.eyeX, p.eyeY)
      ctx.lineCap = "round"
      ctx.strokeStyle = "#0d1931"
      const closed = Math.max(p.blink, p.joy)
      for (const x of [-0.315, 0.315]) {
        ctx.lineWidth = 0.164 - 0.1 * closed
        const w = 0.082 * closed,
          h = 0.072 * (1 - closed)
        ctx.beginPath()
        ctx.moveTo(x - w, -h)
        ctx.quadraticCurveTo(x, 0.156 * p.joy, x + w, h)
        ctx.stroke()
        ctx.fillStyle = "rgba(215,235,255," + (1 - closed) + ")"
        ctx.beginPath()
        ctx.arc(x - 0.019, 0.072, 0.022, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    },
    dispose() {},
  }
}
