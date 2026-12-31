import type { pose } from "./motion.mjs"

export const colors = {
  Blue: ["#3679e6", "#96d7ff"],
  Mint: ["#259e93", "#9bffdc"],
  Lilac: ["#9364d9", "#e4c1ff"],
  Peach: ["#f0814f", "#ffdbad"],
  Rose: ["#e75e86", "#ffc2d9"],
  Ice: ["#92a8c1", "#edf9ff"],
} as const

export const shapes = ["Pebble", "Cube", "Star"] as const
export type Look = {
  color: keyof typeof colors
  shape: (typeof shapes)[number]
}

export const original: Look = { color: "Blue", shape: "Pebble" }
export function readLook(value?: Partial<Look> | null): Look {
  const { color, shape } = value ?? {}
  return {
    color: color && Object.hasOwn(colors, color) ? color : original.color,
    shape: shape && shapes.includes(shape) ? shape : original.shape,
  }
}
export type Pose = ReturnType<typeof pose>
export type Painter = {
  draw: (pose: Pose, look: Look, size: number) => void
  dispose: () => void
}

// Deform a unit sphere. The fifth harmonic fades toward the poles,
// leaving a smooth face between the star's five rounded tips.
export function sculpt(shape: Look["shape"], x: number, y: number, z: number) {
  if (shape === "Star") {
    const r = 0.98 + 0.19 * Math.sin(5 * Math.atan2(y, x)) * (x * x + y * y)
    return [r * x, r * y - 0.065, 0.78 * z]
  }
  if (shape === "Cube") {
    const round = (v: number) => 0.91 * Math.sign(v) * Math.abs(v) ** 0.51
    return [round(x), round(y), round(z)]
  }
  return [x * 1.06 * (1 - 0.13 * y), y * 0.89, z * 0.94 * (1 - 0.13 * y)]
}
