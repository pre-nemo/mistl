// Coordinates are in units of half a head width. y points up, z faces the viewer.
export function gaze(x, y, width) {
  // Project the pointer onto a virtual plane in front of the character.
  // The resulting direction lives inside the unit disk, including at corners.
  const radius = Math.hypot(x, y, Math.max(80, width * 0.9))
  return { x: x / radius, y: y / radius }
}

export function axis() {
  return { position: 0, velocity: 0 }
}

// Exact solution of x'' + 2ωx' + ω²(x - target) = 0. Retarget without
// dropping the current velocity. DESIGN §9, critical damping.
export function follow(state, target, omega, dt) {
  const delta = state.position - target
  const slope = state.velocity + omega * delta
  const decay = Math.exp(-omega * dt)
  state.position = target + (delta + slope * dt) * decay
  state.velocity = (state.velocity - omega * slope * dt) * decay
  if (Math.abs(state.position - target) + Math.abs(state.velocity / omega) < 0.0005) {
    state.position = target
    state.velocity = 0
    return false
  }
  return true
}

export function pose() {
  return { yaw: 0, pitch: 0, roll: 0, eyeX: 0, eyeY: 0, blink: 0, joy: 0, height: 1 }
}

function smooth(t) {
  const u = Math.max(0, Math.min(t, 1))
  return u * u * (3 - 2 * u)
}

export function motion() {
  const eyesX = axis(),
    eyesY = axis(),
    headX = axis(),
    headY = axis(),
    press = axis()
  const frame = pose()
  const target = { x: 0, y: 0, pressed: false, dragging: false }
  let greetStart = -Infinity
  let blinkStart = -Infinity

  function advance(now, dt, reduced) {
    const time = (now - greetStart) / 1000
    const blinkTime = (now - blinkStart) / 1000
    // Reduced motion keeps a brief, stationary happy face on activation.
    const elapsed = reduced ? Infinity : dt
    const step = (state, value, speed) => follow(state, value, speed, Math.min(elapsed, 4))
    const x = reduced ? 0 : target.x
    const y = reduced ? 0 : target.y
    let moving = step(eyesX, x, 34)
    moving = step(eyesY, y, 34) || moving
    moving = step(headX, x * (target.dragging ? 0.62 : 0.235), 13) || moving
    moving = step(headY, y * (target.dragging ? 0.4 : 0.18), 13) || moving
    moving = step(press, !reduced && target.pressed ? 1 : 0, 34) || moving

    const delight = reduced
      ? Number(time < 0.55)
      : smooth(time / 0.16) * smooth((1.02 - time) / 0.26)
    frame.joy = delight
    frame.blink = reduced ? 0 : smooth(blinkTime / 0.074) * smooth((0.185 - blinkTime) / 0.111)
    // Preserve volume while squashing by scaling both other axes by 1/√height.
    frame.height = 1 - press.position * 0.12 - (reduced ? 0 : 0.036 * delight)
    frame.yaw = headX.position
    frame.pitch = headY.position
    frame.roll = 0.115 * ((reduced ? 0 : delight) - headX.position)
    frame.eyeX = eyesX.position * 0.167
    frame.eyeY = eyesY.position * 0.12
    return !reduced && (moving || time < 1.02 || blinkTime < 0.185)
  }

  return {
    frame,
    target,
    advance,
    blink(now) {
      blinkStart = now
    },
    greet(now) {
      greetStart = now
      blinkStart = -Infinity
    },
  }
}

// Use a bounded, square drawing buffer, independent of monitor density.
export function resolution(width, dpr, quality) {
  const density = Math.min(2, Math.max(1.5, dpr))
  return Math.max(1, Math.round(Math.min(width * Math.max(1, density * quality), 336)))
}
