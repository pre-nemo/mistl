import { memo, useId } from "react"

// Each publisher has a repeatable guilloché mark. Equal angular steps close
// the ring, and elliptical strands concentrate light at their intersections.
const families: Record<string, number> = {
  qwen: 0,
  huggingfacetb: 1,
  microsoft: 2,
  "deepseek-ai": 3,
  allenai: 4,
  tinyllama: 5,
}
const colors = ["#afa3f7", "#679ee8", "#6bd6c3", "#63cbfc", "#daa6ea", "#a2b6f1"]
export const ModelMark = memo(function ModelMark({
  id,
  large = false,
}: {
  id: string
  large?: boolean
}) {
  const uid = useId()
  const publisher = id.split("/")[0].toLowerCase()
  const variant = Object.hasOwn(families, publisher)
    ? families[publisher]
    : [...publisher].reduce((sum, c) => sum + c.charCodeAt(0), 0) % colors.length
  const n = large ? 60 : 18
  return (
    <svg
      className={large ? "mark-large" : "mark-small"}
      aria-hidden
      viewBox="-54 -54 108 108"
      fill="none"
      style={{ color: colors[variant] }}
    >
      <defs>
        <linearGradient id={uid} x1="0" x2="1" y1="0" y2="1" colorInterpolation="linearRGB">
          <stop stopColor="currentColor" />
          <stop offset=".46" stopColor="currentColor" stopOpacity=".38" />
          <stop offset="1" stopColor="#e8edf3" />
        </linearGradient>
      </defs>
      <g stroke={`url(#${uid})`} strokeWidth={large ? 0.8 : 2.9} opacity={large ? 0.94 : 1}>
        {Array.from({ length: n }, (_, i) => {
          const t = (i / n) * Math.PI * 2
          const wave = Math.cos((3 + (variant % 4)) * t)
          const turn = (360 * i) / n + variant * 18
          return (
            <ellipse
              key={i}
              cx={23 + 3 * wave}
              cy={0}
              rx={20 + 3 * wave}
              ry={8 + variant * 1.4}
              transform={`rotate(${turn}) rotate(${26 + 24 * Math.sin((3 + (variant % 4)) * t)} 23 0)`}
            />
          )
        })}
      </g>
    </svg>
  )
})
