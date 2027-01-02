import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { emberConfigDir } from "./colab-auth.mjs"

// Cache the parser's findings, never an approval to launch. Bump the schema
// when changing the meaning of a parsed field or a GGUF validity check.
const schema = "gguf-v1"
const maxEntries = 64
const lifetime = 30 * 24 * 60 * 60 * 1000
const digest = (value) => createHash("sha256").update(value).digest("hex")

export function headerKey(url, file, prefix) {
  const { size, lfs } = file || {}
  if (
    !Number.isSafeInteger(size) ||
    size <= prefix.length ||
    size !== lfs?.size ||
    !/^[a-f0-9]{64}$/.test(lfs.sha256)
  )
    return
  // URL is the pinned Hub resolve path, never a signed CDN redirect.
  return digest(JSON.stringify([schema, url, size, lfs.sha256, digest(prefix)]))
}

function valid(info) {
  const optionalCount = (x) => x === undefined || (Number.isSafeInteger(x) && x > 0)
  return (
    info?.partial === false &&
    info.template === true &&
    typeof info.architecture === "string" &&
    /^[a-z0-9_-]{1,100}$/i.test(info.architecture) &&
    optionalCount(info.contextMax) &&
    optionalCount(info.cacheBytesPerToken) &&
    optionalCount(info.splitCount) &&
    Array.isArray(info.tensorTypes) &&
    info.tensorTypes.length > 0 &&
    info.tensorTypes.length <= 64 &&
    info.tensorTypes.every((type) => Number.isInteger(type) && type >= 0 && type < 64)
  )
}

async function entries(path) {
  try {
    if ((await stat(path)).size > 128 * 1024) return []
    const records = JSON.parse(await readFile(path, "utf8"))
    const now = Date.now()
    return records
      .slice(0, maxEntries)
      .filter(
        ({ key, time, info, checksum }) =>
          time <= now &&
          time > now - lifetime &&
          valid(info) &&
          checksum === digest(JSON.stringify([key, time, info])),
      )
  } catch {
    return []
  }
}

export async function recalledHeader(key) {
  const records = await entries(join(emberConfigDir(), "gguf-checks.json"))
  return records.find((entry) => entry.key === key)?.info
}

let writing = Promise.resolve()
export function rememberHeader(key, result) {
  if (!key || result.problem || !valid(result)) return
  const { architecture, contextMax, cacheBytesPerToken, splitCount, tensorTypes } = result
  const info = {
    architecture,
    contextMax,
    cacheBytesPerToken,
    splitCount,
    tensorTypes,
    partial: false,
    template: true,
  }
  const time = Date.now()
  const record = { key, time, info, checksum: digest(JSON.stringify([key, time, info])) }
  const dir = emberConfigDir()
  const path = join(dir, "gguf-checks.json")
  // Serialize updates from different tabs. A failed cache write cannot block a launch.
  writing = writing
    .then(async () => {
      const others = (await entries(path)).filter((entry) => entry.key !== key)
      const temp = path + "." + randomUUID()
      await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        await writeFile(temp, JSON.stringify([record, ...others].slice(0, maxEntries)), {
          flag: "wx",
          mode: 0o600,
        })
        await rename(temp, path)
      } finally {
        await rm(temp, { force: true })
      }
    })
    .catch(() => {})
  return writing
}
