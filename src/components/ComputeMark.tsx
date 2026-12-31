import { memo, useEffect, useId, useMemo, useRef, useState } from "react"
import type { ColabUser } from "@/lib/colab"

export type HostOs = "windows" | "macos" | "linux"

export function detectHostOs(system?: string | null): HostOs | null {
  if (!system) return null
  const value = system.toLowerCase()
  if (value === "win32" || value.startsWith("win")) return "windows"
  if (value === "darwin" || value.includes("mac")) return "macos"
  if (value.startsWith("linux") || value.includes("bsd")) return "linux"
  return null
}

// Module cache for passive consumers like RuntimeMonitor once hardware probing
// has succeeded elsewhere. Connect still tracks its own live probe state so the
// analyzing mesh always resolves honestly when local capability analysis ends.
let lastDetectedOs: HostOs | null = null
export function rememberHostOs(system?: string | null): HostOs | null {
  const detected = detectHostOs(system)
  if (detected) lastDetectedOs = detected
  return detected
}
export function cachedHostOs(): HostOs | null {
  return lastDetectedOs
}

// C²-continuous quintic smoothstep Q(x) = 6c⁵ − 15c⁴ + 10c³.
// Zero first and second derivatives at both ends suppress retinal Mach bands.
export function quintic(x: number): number {
  const c = Math.min(1, Math.max(0, x))
  return c * c * c * (c * (c * 6 - 15) + 10)
}

// Exact IEC 61966-2-1 sRGB ↔ scene-linear RGB transfer.
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
function linearToSrgb(l: number): number {
  const c = Math.min(1, Math.max(0, l))
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
}

type Rgb = readonly [number, number, number]

function hexToLinear(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16)
  return [
    srgbToLinear(((n >> 16) & 255) / 255),
    srgbToLinear(((n >> 8) & 255) / 255),
    srgbToLinear((n & 255) / 255),
  ]
}

function linearToHex(rgb: Rgb): string {
  const byte = (v: number) => Math.round(linearToSrgb(v) * 255).toString(16).padStart(2, "0")
  return "#" + byte(rgb[0]) + byte(rgb[1]) + byte(rgb[2])
}

function mixLinear(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

type RampStop = { offset: string; color: string }

// Sample multi-stop linear-RGB ramps through Q(t). With 4
// subdivisions per segment paired with SVG linearRGB interpolation, piecewise
// error stays below 0.5/255 (< half an 8-bit step) while keeping DOM nodes lean.
function quinticRamp(anchors: readonly [number, string][], subdivisions = 4): RampStop[] {
  const parsed = anchors.map(([pos, hex]) => [pos, hexToLinear(hex)] as const)
  const out: RampStop[] = []
  for (let s = 0; s < parsed.length - 1; s++) {
    const [p0, c0] = parsed[s]
    const [p1, c1] = parsed[s + 1]
    const start = s === 0 ? 0 : 1
    for (let i = start; i <= subdivisions; i++) {
      const u = i / subdivisions
      const offset = p0 + (p1 - p0) * u
      out.push({
        offset: (offset * 100).toFixed(1) + "%",
        color: linearToHex(mixLinear(c0, c1, quintic(u))),
      })
    }
  }
  return out
}

// Precomputed scene-linear quintic ramps for all brand and OS marks.
const COLAB_GOLD_RAMP = quinticRamp([
  [0, "#FFD44F"],
  [0.44, "#F9AB00"],
  [1, "#E79500"],
])
const COLAB_ORANGE_RAMP = quinticRamp([
  [0, "#F5881E"],
  [0.48, "#E8710A"],
  [1, "#C55704"],
])
const WINDOWS_BLUE_RAMP = quinticRamp([
  [0, "#62D6FF"],
  [0.38, "#22A3F2"],
  [0.72, "#0078D4"],
  [1, "#004FA3"],
])
const MACOS_SILVER_RAMP = quinticRamp([
  [0, "#FAFBFD"],
  [0.46, "#DDE2EA"],
  [1, "#9EA6B3"],
])
const LINUX_BODY_RAMP = quinticRamp([
  [0, "#4B515D"],
  [0.44, "#272B33"],
  [1, "#121419"],
])
const LINUX_BELLY_RAMP = quinticRamp([
  [0, "#FFFFFF"],
  [0.58, "#EAECEF"],
  [1, "#C8CED8"],
])
const LINUX_GOLD_RAMP = quinticRamp([
  [0, "#FFD54F"],
  [0.48, "#F7A214"],
  [1, "#CE6F05"],
])
const LINUX_GOLD_DEEP_RAMP = quinticRamp([
  [0, "#F6A619"],
  [0.52, "#E38508"],
  [1, "#B85C02"],
])

// Three static 8-plane depth slabs (24 isometric planes total). Keeping each
// slab static lets the browser rasterize once and run the entire unfolding
// morph off the main thread on the GPU compositor (transform + opacity only).
const MESH_SLABS: readonly (readonly { key: number; transform: string }[])[] = [
  [0, 8],
  [8, 16],
  [16, 24],
].map(([start, end]) =>
  Array.from({ length: end - start }, (_, idx) => {
    const i = start + idx
    return {
      key: i,
      transform: `translate(0 ${(i * 1.5 - 17.25).toFixed(2)}) scale(1 .58) rotate(${(35 + i * 0.9).toFixed(1)})`,
    }
  }),
)

// Upgrade Google userinfo avatar URLs (commonly =s96-c) to crisp 256px Retina
// resolution without mutating non-Google URLs.
function hiResAvatarUrl(raw?: string): string {
  const trimmed = (raw || "").trim()
  if (!trimmed) return ""
  try {
    const parsed = new URL(trimmed)
    if (!/(^|\.)googleusercontent\.com$/i.test(parsed.hostname)) return trimmed
    return trimmed.replace(/=s\d+(-c)?$/i, "=s256-c")
  } catch {
    return trimmed
  }
}

const MONOGRAM_PALETTES: readonly [string, string, string][] = [
  ["#2d4a72", "#1e3250", "#8ec0fa"],
  ["#2b5060", "#1a3340", "#7cd0e8"],
  ["#433d6e", "#282546", "#bab0f2"],
  ["#5a422b", "#382819", "#f2bc79"],
  ["#2b544c", "#193530", "#7ad2bb"],
]

function avatarMonogram(user?: ColabUser | null) {
  const label = (user?.name || user?.email || "").trim()
  const initial = (label.match(/[A-Za-z0-9]/)?.[0] || "G").toUpperCase()
  const hash = [...label].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7)
  const palette = MONOGRAM_PALETTES[hash % MONOGRAM_PALETTES.length]
  return { initial, palette }
}

function GradientStops({ stops }: { stops: readonly RampStop[] }) {
  return (
    <>
      {stops.map((stop, index) => (
        <stop key={index} offset={stop.offset} stopColor={stop.color} />
      ))}
    </>
  )
}

// Baked contact shadow ellipse — zero GPU filter overhead vs CSS
// drop-shadow(), avoiding offscreen Gaussian passes on low-end/software GPUs.
function ContactShadow({ id, rx, ry, cy }: { id: string; rx: number; ry: number; cy: number }) {
  return (
    <>
      <defs>
        <radialGradient id={id} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#000000" stopOpacity="0.44" />
          <stop offset="56%" stopColor="#000000" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="0" cy={cy} rx={rx} ry={ry} fill={`url(#${id})`} />
    </>
  )
}

// Official Google Colab CO mark (exact interlocking C + O geometry scaled into
// viewBox="-76 -48 152 96", height 64, width 109.04, optically centered).
const ColabLogoSvg = memo(function ColabLogoSvg() {
  const uid = useId()
  const goldId = uid + "-cg"
  const orangeId = uid + "-co"
  const sheenId = uid + "-cs"
  const clipId = uid + "-cc"
  const shadowId = uid + "-sh"
  const ringO =
    "M90.437 26.434c-20.748 0-37.567 16.82-37.567 37.567c0 20.748 16.82 37.563 37.567 37.563C111.181 101.564 128 84.749 128 64s-16.82-37.567-37.563-37.567zm0 55.651c-9.992 0-18.088-8.096-18.088-18.084c0-9.992 8.096-18.088 18.088-18.088c9.988 0 18.084 8.096 18.084 18.088c0 9.988-8.096 18.084-18.084 18.084Z"
  const ringC =
    "M50.477 76.664v-.008a18.02 18.02 0 0 1-12.91 5.43c-9.992 0-18.088-8.097-18.088-18.085c0-9.992 8.096-18.088 18.088-18.088c5.092 0 9.686 2.11 12.973 5.499l10.434-16.764c-6.423-5.127-14.551-8.214-23.407-8.214C16.819 26.434 0 43.254 0 64.001c0 20.748 16.82 37.563 37.567 37.563c8.801 0 16.882-3.051 23.286-8.12Z"
  const spineLeft =
    "M19.479 64c0-4.974 2.01-9.474 5.256-12.745l-13.51-14.018C4.302 44.048 0 53.519 0 64c0 10.43 4.258 19.866 11.124 26.674L24.853 76.86A18.03 18.03 0 0 1 19.479 64Z"
  const arcRight =
    "M103.32 51.314a18.03 18.03 0 0 1 5.201 12.687c0 9.988-8.096 18.084-18.084 18.084c-5.084 0-9.667-2.1-12.953-5.476L63.57 90.232c6.823 6.984 16.33 11.332 26.866 11.332C111.181 101.564 128 84.749 128 64c0-10.255-4.117-19.534-10.771-26.31Z"

  return (
    <svg aria-hidden viewBox="-76 -48 152 96" fill="none">
      <ContactShadow id={shadowId} rx={52} ry={10} cy={35} />
      <defs>
        <linearGradient
          id={goldId}
          gradientUnits="userSpaceOnUse"
          x1="10"
          y1="24"
          x2="112"
          y2="104"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={COLAB_GOLD_RAMP} />
        </linearGradient>
        <linearGradient
          id={orangeId}
          gradientUnits="userSpaceOnUse"
          x1="4"
          y1="30"
          x2="124"
          y2="102"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={COLAB_ORANGE_RAMP} />
        </linearGradient>
        <linearGradient
          id={sheenId}
          gradientUnits="userSpaceOnUse"
          x1="16"
          y1="22"
          x2="78"
          y2="86"
          colorInterpolation="linearRGB"
        >
          <stop offset="0%" stopColor="#FFF7DC" stopOpacity="0.22" />
          <stop offset="42%" stopColor="#FFF4D0" stopOpacity="0.05" />
          <stop offset="100%" stopColor="#FFF4D0" stopOpacity="0" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d={ringO} />
          <path d={ringC} />
        </clipPath>
      </defs>
      <g transform="scale(0.85186) translate(-64 -64)">
        <path d={ringO} fill={`url(#${goldId})`} />
        <path d={ringC} fill={`url(#${goldId})`} />
        <path d={spineLeft} fill={`url(#${orangeId})`} />
        <path d={arcRight} fill={`url(#${orangeId})`} />
        <rect x="0" y="24" width="128" height="80" fill={`url(#${sheenId})`} clipPath={`url(#${clipId})`} />
      </g>
    </svg>
  )
})

// Windows 11 4-pane grid with one continuous linear-RGB quintic diagonal ramp
// flowing across all four glass tiles + subtle top-left Fresnel sheen.
const WindowsLogoSvg = memo(function WindowsLogoSvg() {
  const uid = useId()
  const fillId = uid + "-wf"
  const sheenId = uid + "-ws"
  const shadowId = uid + "-sh"
  const panes = [
    [-31, -31],
    [1.7, -31],
    [-31, 1.7],
    [1.7, 1.7],
  ] as const

  return (
    <svg aria-hidden viewBox="-76 -48 152 96" fill="none">
      <ContactShadow id={shadowId} rx={34} ry={8.5} cy={35} />
      <defs>
        <linearGradient
          id={fillId}
          gradientUnits="userSpaceOnUse"
          x1="-31"
          y1="-31"
          x2="31"
          y2="31"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={WINDOWS_BLUE_RAMP} />
        </linearGradient>
        <linearGradient
          id={sheenId}
          gradientUnits="userSpaceOnUse"
          x1="-31"
          y1="-31"
          x2="16"
          y2="18"
          colorInterpolation="linearRGB"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.22" />
          <stop offset="46%" stopColor="#E6F7FF" stopOpacity="0.04" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g>
        {panes.map(([x, y], index) => (
          <g key={index}>
            <rect x={x} y={y} width="29.3" height="29.3" rx="1.2" fill={`url(#${fillId})`} />
            <rect
              x={x + 0.35}
              y={y + 0.35}
              width="28.6"
              height="28.6"
              rx="0.95"
              fill={`url(#${sheenId})`}
              stroke="#FFFFFF"
              strokeOpacity="0.14"
              strokeWidth="0.65"
            />
          </g>
        ))}
      </g>
    </svg>
  )
})

// macOS Apple silhouette shaded in anodized pearl-to-silver linear-RGB.
const MacosLogoSvg = memo(function MacosLogoSvg() {
  const uid = useId()
  const fillId = uid + "-mf"
  const sheenId = uid + "-ms"
  const shadowId = uid + "-sh"
  const applePath =
    "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701z"

  return (
    <svg aria-hidden viewBox="-76 -48 152 96" fill="none">
      <ContactShadow id={shadowId} rx={28} ry={8} cy={36} />
      <defs>
        <linearGradient
          id={fillId}
          gradientUnits="userSpaceOnUse"
          x1="3"
          y1="0"
          x2="21"
          y2="24"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={MACOS_SILVER_RAMP} />
        </linearGradient>
        <linearGradient
          id={sheenId}
          gradientUnits="userSpaceOnUse"
          x1="4"
          y1="1"
          x2="15"
          y2="16"
          colorInterpolation="linearRGB"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
          <stop offset="48%" stopColor="#FFFFFF" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* +1.2 optical shift balances the right-side bite's visual center of mass. */}
      <g transform="translate(1.2 0) scale(2.8333) translate(-12 -12)">
        <path d={applePath} fill={`url(#${fillId})`} />
        <path d={applePath} fill={`url(#${sheenId})`} />
      </g>
    </svg>
  )
})

// Stylized Linux Tux penguin in authentic original colors (obsidian/charcoal
// silhouette with subtle dark-mode rim light, pearl belly, golden-amber beak & feet).
const LinuxLogoSvg = memo(function LinuxLogoSvg() {
  const uid = useId()
  const bodyId = uid + "-lb"
  const rimId = uid + "-lr"
  const bellyId = uid + "-lw"
  const goldId = uid + "-lg"
  const goldDeepId = uid + "-ld"
  const shadowId = uid + "-sh"

  return (
    <svg aria-hidden viewBox="-76 -48 152 96" fill="none">
      <ContactShadow id={shadowId} rx={30} ry={7.5} cy={34} />
      <defs>
        <linearGradient
          id={bodyId}
          gradientUnits="userSpaceOnUse"
          x1="-22"
          y1="-32"
          x2="24"
          y2="28"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={LINUX_BODY_RAMP} />
        </linearGradient>
        <linearGradient
          id={rimId}
          gradientUnits="userSpaceOnUse"
          x1="-20"
          y1="-32"
          x2="22"
          y2="26"
          colorInterpolation="linearRGB"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.28" />
          <stop offset="55%" stopColor="#DCE4F0" stopOpacity="0.11" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.06" />
        </linearGradient>
        <linearGradient
          id={bellyId}
          gradientUnits="userSpaceOnUse"
          x1="-12"
          y1="-10"
          x2="14"
          y2="27"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={LINUX_BELLY_RAMP} />
        </linearGradient>
        <linearGradient
          id={goldId}
          gradientUnits="userSpaceOnUse"
          x1="-16"
          y1="-18"
          x2="16"
          y2="34"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={LINUX_GOLD_RAMP} />
        </linearGradient>
        <linearGradient
          id={goldDeepId}
          gradientUnits="userSpaceOnUse"
          x1="-8"
          y1="-14"
          x2="10"
          y2="34"
          colorInterpolation="linearRGB"
        >
          <GradientStops stops={LINUX_GOLD_DEEP_RAMP} />
        </linearGradient>
      </defs>

      <g transform="translate(0 1)">
        <path
          d="M0 -33 C9.2 -33 14.5 -27.2 14.5 -18.6 C14.5 -14.2 13.7 -11 15.8 -8 C20.4 -1.8 27.6 5.6 26.8 14.2 C26.3 19.6 22.8 21.8 19.8 19.8 C19.1 24.4 15.4 27.8 9.2 28.6 L-9.2 28.6 C-15.4 27.8 -19.1 24.4 -19.8 19.8 C-22.8 21.8 -26.3 19.6 -26.8 14.2 C-27.6 5.6 -20.4 -1.8 -15.8 -8 C-13.7 -11 -14.5 -14.2 -14.5 -18.6 C-14.5 -27.2 -9.2 -33 0 -33 Z"
          fill={`url(#${bodyId})`}
          stroke={`url(#${rimId})`}
          strokeWidth="0.95"
        />
        <path
          d="M0 -8.5 C9.4 -8.5 15.4 0.6 15.4 11.4 C15.4 21.4 9.5 27.2 0 27.2 C-9.5 27.2 -15.4 21.4 -15.4 11.4 C-15.4 0.6 -9.4 -8.5 0 -8.5 Z"
          fill={`url(#${bellyId})`}
        />
        <path
          d="M-15.4 -4.5 C-19.6 1.5 -23.6 7.8 -23.2 14.5"
          stroke="#FFFFFF"
          strokeOpacity="0.12"
          strokeWidth="1.1"
          strokeLinecap="round"
        />
        <path
          d="M15.4 -4.5 C19.6 1.5 23.6 7.8 23.2 14.5"
          stroke="#FFFFFF"
          strokeOpacity="0.08"
          strokeWidth="1.1"
          strokeLinecap="round"
        />
        <g>
          <ellipse cx="-4.8" cy="-20.4" rx="3.2" ry="4.1" transform="rotate(-5 -4.8 -20.4)" fill="#F8FAFD" />
          <ellipse cx="4.8" cy="-20.4" rx="3.2" ry="4.1" transform="rotate(5 4.8 -20.4)" fill="#F8FAFD" />
          <ellipse cx="-3.9" cy="-20" rx="1.5" ry="2.0" fill="#13161C" />
          <ellipse cx="3.9" cy="-20" rx="1.5" ry="2.0" fill="#13161C" />
          <circle cx="-4.45" cy="-21.05" r="0.68" fill="#FFFFFF" />
          <circle cx="3.35" cy="-21.05" r="0.68" fill="#FFFFFF" />
        </g>
        <path
          d="M-6.8 -13.9 C-4.4 -17.2 4.4 -17.2 6.8 -13.9 C7.6 -12.7 5.6 -11.4 0 -10.9 C-5.6 -11.4 -7.6 -12.7 -6.8 -13.9 Z"
          fill={`url(#${goldId})`}
        />
        <path
          d="M-5.8 -12.8 C-2.9 -11.3 2.9 -11.3 5.8 -12.8 C4.5 -9.9 2.2 -8.4 0 -8.4 C-2.2 -8.4 -4.5 -9.9 -5.8 -12.8 Z"
          fill={`url(#${goldDeepId})`}
        />
        <path
          d="M-6.2 24.1 C-9.6 22.6 -15.8 23.1 -21.2 25.5 C-23.6 26.6 -24.1 29.1 -21.5 30.1 C-17.8 31.6 -10.4 31.5 -6.1 29.8 C-4.1 29.0 -4.2 25.2 -6.2 24.1 Z"
          fill={`url(#${goldId})`}
        />
        <path
          d="M6.2 24.1 C9.6 22.6 15.8 23.1 21.2 25.5 C23.6 26.6 24.1 29.1 21.5 30.1 C17.8 31.6 10.4 31.5 6.1 29.8 C4.1 29.0 4.2 25.2 6.2 24.1 Z"
          fill={`url(#${goldId})`}
        />
        <path
          d="M-19.2 28.7 C-15.4 29.8 -10.5 29.8 -7.2 28.8"
          stroke={`url(#${goldDeepId})`}
          strokeOpacity="0.45"
          strokeWidth="1"
          strokeLinecap="round"
        />
        <path
          d="M19.2 28.7 C15.4 29.8 10.5 29.8 7.2 28.8"
          stroke={`url(#${goldDeepId})`}
          strokeOpacity="0.45"
          strokeWidth="1"
          strokeLinecap="round"
        />
      </g>
    </svg>
  )
})

function OsLogoSvg({ os }: { os: HostOs }) {
  if (os === "windows") return <WindowsLogoSvg />
  if (os === "macos") return <MacosLogoSvg />
  return <LinuxLogoSvg />
}

// Three static SVG depth slabs rendered once and animated purely via GPU
// compositor transform + opacity transitions (zero rAF, zero per-frame paints).
const LocalMeshSlabs = memo(function LocalMeshSlabs() {
  const uid = useId()
  return (
    <>
      {MESH_SLABS.map((planes, slabIndex) => {
        const gradId = `${uid}-s${slabIndex}`
        return (
          <svg
            key={slabIndex}
            aria-hidden
            viewBox="-76 -48 152 96"
            fill="none"
            className="compute-mesh-slab"
            data-slab={slabIndex}
          >
            <defs>
              <linearGradient
                id={gradId}
                gradientUnits="userSpaceOnUse"
                x1="-34"
                y1="-34"
                x2="24"
                y2="34"
                colorInterpolation="linearRGB"
              >
                <stop stopColor="var(--ice)" />
                <stop offset=".45" stopColor="var(--color-primary)" stopOpacity=".38" />
                <stop offset="1" stopColor="var(--blue-bright)" />
              </linearGradient>
            </defs>
            <g stroke={`url(#${gradId})`} strokeWidth=".85">
              {planes.map((plane) => (
                <rect
                  key={plane.key}
                  x="-30"
                  y="-30"
                  width="60"
                  height="60"
                  rx="10"
                  transform={plane.transform}
                />
              ))}
            </g>
          </svg>
        )
      })}
    </>
  )
})

// Pure GPU-composited Local mesh-to-OS morph stage.
// While analyzing (os === null), the 3 static depth slabs breathe on the
// compositor. Once OS analysis resolves, CSS transitions driven by the
// critically damped spring curve (--spring-morph) unfold, untwist, and
// converge the 3 slabs as the resolved OS mark rises into focus — zero rAF,
// zero React re-renders per frame, zero canvas uploads, 100% interruptible.
const LocalMorphStage = memo(function LocalMorphStage({
  active,
  os,
}: {
  active: boolean
  os: HostOs | null
}) {
  const lastOsRef = useRef<HostOs | null>(os)
  if (os) lastOsRef.current = os
  const renderedOs = os ?? lastOsRef.current
  const resolved = os !== null

  return (
    <div
      className="compute-local-morph"
      data-resolved={resolved}
      data-analyzing={active && !resolved ? "true" : undefined}
    >
      <div className="compute-stage-glow compute-local-glow-mesh" data-glow="mesh" aria-hidden />
      {renderedOs && (
        <div
          className="compute-stage-glow compute-local-glow-os"
          data-glow={renderedOs}
          aria-hidden
        />
      )}
      <div className="compute-morph-layer compute-mesh-layer">
        <LocalMeshSlabs />
      </div>
      {renderedOs && (
        <div className="compute-morph-layer compute-os-layer" data-os={renderedOs}>
          <OsLogoSvg os={renderedOs} />
        </div>
      )}
    </div>
  )
})

const GoogleAvatar = memo(function GoogleAvatar({ user }: { user?: ColabUser | null }) {
  const src = useMemo(() => hiResAvatarUrl(user?.picture), [user?.picture])
  const { initial, palette } = useMemo(() => avatarMonogram(user), [user])
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() =>
    src ? "loading" : "error",
  )
  const imgRef = useRef<HTMLImageElement | null>(null)

  useEffect(() => {
    if (!src) {
      setStatus("error")
      return
    }
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0) {
      setStatus("loaded")
      return
    }
    setStatus("loading")
  }, [src])

  return (
    <div
      className="compute-avatar"
      aria-hidden
      style={
        {
          "--avatar-top": palette[0],
          "--avatar-bottom": palette[1],
          "--avatar-ink": palette[2],
        } as React.CSSProperties
      }
    >
      <span className="compute-avatar-monogram" data-hidden={status === "loaded" || undefined}>
        {initial}
      </span>
      {src && status !== "error" && (
        <img
          ref={imgRef}
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          decoding="async"
          draggable={false}
          data-loaded={status === "loaded"}
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("error")}
        />
      )}
    </div>
  )
})

export type ComputeMarkProps = {
  local: boolean
  signedIn?: boolean
  user?: ColabUser | null
  os?: HostOs | null
}

export const ComputeMark = memo(function ComputeMark({
  local,
  signedIn = false,
  user = null,
  os = null,
}: ComputeMarkProps) {
  // Retain the last signed-in user briefly so signing out crossfades the
  // profile picture out cleanly instead of unmounting it mid-transition.
  const [avatarUser, setAvatarUser] = useState<ColabUser | null>(() => (signedIn ? user : null))
  useEffect(() => {
    if (signedIn) setAvatarUser(user)
  }, [signedIn, user])

  const activeSlot = local ? "local" : signedIn ? "avatar" : "colab"
  const tone = local ? os || "mesh" : signedIn ? "avatar" : "colab"
  const showAvatarNode = signedIn || avatarUser !== null

  return (
    <div className="compute-art" data-tone={tone} data-slot-active={activeSlot}>
      <div className="compute-stage" data-active={activeSlot === "colab"}>
        <div className="compute-stage-glow" data-glow="colab" aria-hidden />
        <ColabLogoSvg />
      </div>
      <div className="compute-stage" data-active={activeSlot === "avatar"}>
        <div className="compute-stage-glow" data-glow="avatar" aria-hidden />
        {showAvatarNode && <GoogleAvatar user={signedIn ? user : avatarUser} />}
      </div>
      <div className="compute-stage" data-active={activeSlot === "local"}>
        <LocalMorphStage active={activeSlot === "local"} os={os} />
      </div>
    </div>
  )
})
