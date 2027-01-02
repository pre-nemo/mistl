import { diffLines } from "diff"

/** @param {string} text */
function lines(text) {
  // Preserve the newline as part of each line, including empty lines at EOF.
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** @param {string} original @param {string} updated */
export function describeEdit(original, updated) {
  // Bound quadratic work on full rewrites. The fallback shows every changed
  // line as one replacement and still preserves the common prefix and suffix.
  let parts = diffLines(original, updated, { maxEditLength: 640, timeout: 90 })
  const coarse = !parts
  if (!parts) {
    const a = lines(original)
    const b = lines(updated)
    let i = 0,
      j = 0
    const limit = Math.min(a.length, b.length)
    while (i < limit && a[i] === b[i]) i++
    while (j < limit - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++
    parts = [
      { value: a.slice(0, i).join("") },
      { value: a.slice(i, a.length - j).join(""), removed: true },
      { value: b.slice(i, b.length - j).join(""), added: true },
      { value: a.slice(a.length - j).join("") },
    ]
  }
  let before = 0,
    after = 0,
    added = 0,
    removed = 0
  /** @type {{before:number,after:number,text:string,highlight?:{start:number,end:number}}[]} */
  const rows = []
  for (const part of parts) {
    for (const text of lines(part.value)) {
      rows.push({ before: part.added ? 0 : ++before, after: part.removed ? 0 : ++after, text })
      if (part.added) added++
      if (part.removed) removed++
    }
  }
  // Pair equal-sized change blocks only. Linear work, even for minified files.
  if (!coarse) {
    for (let i = 0; i < rows.length;) {
      if (rows[i].after) {
        i++
        continue
      }
      const start = i
      while (i < rows.length && !rows[i].after) i++
      const middle = i
      while (i < rows.length && !rows[i].before) i++
      if (i - middle !== middle - start) continue
      for (let j = 0; j < i - middle; j++) highlightPair(rows[start + j], rows[middle + j])
    }
  }
  const whitespace =
    original.replace(/\s/g, "") === updated.replace(/\s/g, "") ||
    original.endsWith("\n") !== updated.endsWith("\n")
  return { rows, added, removed, whitespace, coarse }
}

/** @typedef {ReturnType<typeof describeEdit>["rows"][number]} Line */
/** @param {Line} a @param {Line} b */
function highlightPair(a, b) {
  // Compare code points, then return UTF-16 offsets for slicing syntax tokens.
  const left = a.text.replace(/\n$/, "")
  const right = b.text.replace(/\n$/, "")
  const limit = Math.min(left.length, right.length)
  let start = 0,
    tail = 0
  while (start < limit && left[start] === right[start]) start++
  if (start && /[\ud800-\udbff]/.test(left[start - 1])) start--
  while (tail < limit - start && left.at(-tail - 1) === right.at(-tail - 1)) tail++
  if (tail && /[\udc00-\udfff]/.test(left.at(-tail))) tail--
  if (!start && !tail) return
  if (left.length - tail > start) a.highlight = { start, end: left.length - tail }
  if (right.length - tail > start) b.highlight = { start, end: right.length - tail }
}

/** @param {Line[]} rows @param {boolean} split @param {boolean} full */
export function layoutDiff(rows, split, full) {
  /** @type {{left?:Line,right?:Line,hidden?:number}[]} */
  const result = []
  let i = 0
  while (i < rows.length) {
    const start = i
    if (rows[i].before && rows[i].after) {
      while (i < rows.length && rows[i].before && rows[i].after) i++
      const from = start === 0 ? start : start + 3
      const to = i === rows.length ? i : i - 3
      for (let j = start; j < i; j++) {
        if (!full && j === from && to - from > 2) {
          result.push({ hidden: to - from })
          j = to - 1
        } else result.push({ left: rows[j], right: split ? rows[j] : undefined })
      }
    } else if (!split) {
      result.push({ left: rows[i++] })
    } else {
      while (i < rows.length && !rows[i].after) i++
      const middle = i
      while (i < rows.length && !rows[i].before) i++
      for (let j = 0; j < Math.max(middle - start, i - middle); j++) {
        result.push({
          left: start + j < middle ? rows[start + j] : undefined,
          right: middle + j < i ? rows[middle + j] : undefined,
        })
      }
    }
  }
  return result
}
