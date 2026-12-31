import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

const local = new Set(["localhost", "127.0.0.1", "[::1]"])
const routes = new Map([
  ["/models", "models"],
  ["/chat", "chat/completions"],
])

export function endpoint(value, route) {
  const url = new URL(value)
  if (
    !(url.protocol === "https:" || (local.has(url.hostname) && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !routes.has(route)
  )
    throw Error("Invalid server address")
  const base = url.pathname.replace(/\/+$/, "")
  url.pathname = (base || "/v1") + "/" + routes.get(route)
  return url
}

export function localRequest(req) {
  return (
    req.method === "POST" &&
    req.headers["content-type"] === "application/json" &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host) &&
    req.headers.origin === "http://" + req.headers.host
  )
}

export async function modelApi(req, res) {
  const fail = (status, error) => {
    if (res.headersSent) return res.destroy()
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error }))
  }
  // A local-only bridge. Never allow another site to drive the user's model server.
  if (!localRequest(req) || !routes.has(req.url)) return fail(403, "Open Mistl on localhost.")
  const controller = new AbortController()
  res.on("close", () => controller.abort())
  try {
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      if ((bytes += chunk.length) > 4 * 1024 * 1024)
        return fail(413, "This conversation is too large. Start a new chat.")
      chunks.push(chunk)
    }
    let url, key, chat
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      url = endpoint(body.url, req.url)
      key = body.key
      chat = body.chat
    } catch {
      return fail(400, "Use a local address or an HTTPS server URL.")
    }
    const listing = req.url === "/models"
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(listing ? 15000 : 900000)])
    const upstream = await fetch(url, {
      signal,
      redirect: "error",
      method: listing ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(key && { Authorization: "Bearer " + key }) },
      body: listing ? undefined : JSON.stringify(chat),
    })
    if (!upstream.ok) {
      await upstream.body?.cancel()
      return fail(
        upstream.status,
        {
          400: "Check the model or shorten your prompt.",
          401: "Check your API key.",
          403: "Access denied. Check your API key.",
          404: listing
            ? "Check the server URL. Include the API path, usually /v1."
            : "Model unavailable. Refresh your models.",
          409: "Wait for the current reply to finish.",
          413: "Try a shorter message.",
          429: "Server busy. Try again shortly.",
          503: "Model is still loading. Try again shortly.",
        }[upstream.status] ?? "Model server error (" + upstream.status + ").",
      )
    }
    const type = upstream.headers.get("content-type") || ""
    if (!upstream.body || type.includes("text/html"))
      return fail(502, "This address didn’t return a model response.")
    res.writeHead(200, {
      "Content-Type": type.includes("application/json") ? "application/json" : "text/event-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    })
    await pipeline(Readable.fromWeb(upstream.body), res)
  } catch (error) {
    if (!controller.signal.aborted)
      fail(
        502,
        error.name === "TimeoutError"
          ? "Server timed out. Try again."
          : "Can’t reach the server. Check that it’s running.",
      )
  }
}
