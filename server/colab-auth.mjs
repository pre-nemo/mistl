import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth"
const TOKEN_URI = "https://oauth2.googleapis.com/token"
const USERINFO_URI = "https://www.googleapis.com/oauth2/v3/userinfo"
const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/colaboratory",
]

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function emberConfigDir() {
  if (process.env.EMBER_DATA_DIR) return process.env.EMBER_DATA_DIR
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Ember")
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ember")
}

function callbackPage(ok, title, subtitle) {
  const accent = ok ? "#7ad2bb" : "#ff9ba0"
  const icon = ok
    ? '<path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
    : '<path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>'
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0c0d0e;color:#f5f6f7;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.card{width:min(360px,calc(100vw - 32px));padding:32px 16px;text-align:center}
.badge{width:56px;height:56px;margin:0 auto 24px;border-radius:50%;display:grid;place-items:center;color:${accent};background:linear-gradient(160deg,${accent}20,${accent}08);box-shadow:inset 0 1px #ffffff16,0 8px 48px ${accent}10}
@media(prefers-reduced-motion:no-preference){.badge{animation:arrive .22s cubic-bezier(.23,1,.32,1)}@keyframes arrive{from{opacity:0;transform:scale(.95)}}}
h1{margin:0 0 8px;font-size:19px;font-weight:550;letter-spacing:-0.03em}
p{margin:0;color:#a5a7ac;font-size:13px}
</style></head><body><div class="card">
<div class="badge"><svg width="24" height="24" viewBox="0 0 24 24" fill="none">${icon}</svg></div>
<h1>${title}</h1><p>${subtitle}</p>
</div>${ok ? "<script>setTimeout(()=>{try{window.close()}catch{}},900)</script>" : ""}</body></html>`
}

export function createColabAuth({
  storePath = process.env.EMBER_COLAB_AUTH_PATH || join(emberConfigDir(), "colab-auth.json"),
  clientId = process.env.EMBER_COLAB_CLIENT_ID,
  clientSecret = process.env.EMBER_COLAB_CLIENT_SECRET,
  fetchImpl = globalThis.fetch,
} = {}) {
  let cached = undefined // undefined = not loaded yet, null = signed out
  let pending = null // { server, state, verifier, redirectUri, timer }
  let lastError = ""
  let refreshPromise = null

  async function loadStored() {
    if (cached !== undefined) return cached
    try {
      const text = await readFile(storePath, "utf8")
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed.access_token === "string") {
        cached = parsed
        return cached
      }
    } catch {
      // Missing or unreadable token file means signed out.
    }
    cached = null
    return null
  }

  async function saveStored(creds) {
    cached = creds
    await mkdir(dirname(storePath), { recursive: true })
    await writeFile(storePath, JSON.stringify(creds, null, 2), { mode: 0o600 })
  }

  function closePending() {
    if (!pending) return
    clearTimeout(pending.timer)
    try {
      pending.server.close()
    } catch {
      // ignore
    }
    pending = null
  }

  async function fetchUserProfile(accessToken) {
    try {
      const res = await fetchImpl(USERINFO_URI, {
        headers: { Authorization: "Bearer " + accessToken },
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) return null
      const data = await res.json()
      return {
        email: typeof data.email === "string" ? data.email : "",
        name: typeof data.name === "string" ? data.name : "",
        picture: typeof data.picture === "string" ? data.picture : "",
      }
    } catch {
      return null
    }
  }

  async function exchangeCode({ code, verifier, redirectUri }) {
    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    })
    const res = await fetchImpl(TOKEN_URI, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.access_token) {
      throw Error(data.error_description || data.error || "Google sign-in failed.")
    }
    const expiryDate = Date.now() + Number(data.expires_in || 3600) * 1000
    const user = await fetchUserProfile(data.access_token)
    const creds = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || "",
      expiry_date: expiryDate,
      scope: data.scope || SCOPES.join(" "),
      user,
    }
    await saveStored(creds)
    lastError = ""
    return creds
  }

  function requireClient() {
    if (!clientId || !clientSecret)
      throw Error("Set up Google sign-in in .env.local and restart Mistl. See Google Colab in the README.")
  }

  async function startLogin() {
    requireClient()
    closePending()
    lastError = ""
    const state = randomBytes(24).toString("hex")
    const verifier = base64url(randomBytes(32))
    const challenge = base64url(createHash("sha256").update(verifier).digest())

    const server = createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://localhost")
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404)
        res.end("Not found")
        return
      }
      const errParam = reqUrl.searchParams.get("error")
      const code = reqUrl.searchParams.get("code")
      const returnedState = reqUrl.searchParams.get("state") || ""
      const expected = Buffer.from(state)
      const received = Buffer.from(returnedState)
      const stateMatch = expected.length === received.length && timingSafeEqual(expected, received)

      if (errParam) {
        lastError =
          errParam === "access_denied"
            ? "Google sign-in was cancelled."
            : "Google sign-in error: " + errParam
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end(callbackPage(false, "Sign-in cancelled", "Return to Mistl to try again."))
        closePending()
        return
      }
      if (!code || !stateMatch) {
        lastError = "Sign-in session expired or did not match. Try again."
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end(callbackPage(false, "Sign-in failed", "Return to Mistl and try again."))
        closePending()
        return
      }
      try {
        await exchangeCode({ code, verifier, redirectUri: currentRedirectUri })
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end(callbackPage(true, "Connected to Mistl", "You can close this tab and return to Mistl."))
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Could not complete Google sign-in."
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        res.end(callbackPage(false, "Could not connect", "Return to Mistl to see details."))
      } finally {
        closePending()
      }
    })

    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const { port } = server.address()
    const currentRedirectUri = `http://localhost:${port}/callback`
    const timer = setTimeout(() => {
      if (pending?.server === server) {
        lastError = "Sign-in timed out. Try again."
        closePending()
      }
    }, 5 * 60 * 1000)
    timer.unref()
    pending = { server, state, verifier, redirectUri: currentRedirectUri, timer }

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: currentRedirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })
    return { authUrl: `${AUTH_URI}?${params.toString()}`, pending: true }
  }

  function cancelLogin() {
    closePending()
    lastError = ""
  }

  async function refreshAccessToken(creds) {
    requireClient()
    if (!creds.refresh_token) {
      await signOut()
      throw Error("Google session expired. Sign in again.")
    }
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: creds.refresh_token,
      grant_type: "refresh_token",
    })
    const res = await fetchImpl(TOKEN_URI, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.access_token) {
      if (data.error === "invalid_grant") {
        await signOut()
        throw Error("Google session expired. Sign in again.")
      }
      throw Error("Could not refresh Google session. Try again.")
    }
    const updated = {
      ...creds,
      access_token: data.access_token,
      expiry_date: Date.now() + Number(data.expires_in || 3600) * 1000,
      user: creds.user || (await fetchUserProfile(data.access_token)),
    }
    await saveStored(updated)
    return updated.access_token
  }

  async function getAccessToken() {
    const creds = await loadStored()
    if (!creds?.access_token) throw Error("Sign in to Google Colab first.")
    const expiresSoon = !creds.expiry_date || Date.now() >= creds.expiry_date - 180_000
    if (!expiresSoon) return creds.access_token
    if (!refreshPromise) {
      refreshPromise = refreshAccessToken(creds).finally(() => {
        refreshPromise = null
      })
    }
    return refreshPromise
  }

  async function getStatus() {
    const creds = await loadStored()
    return {
      signedIn: !!creds?.access_token,
      pending: !!pending,
      error: lastError,
      user: creds?.user || null,
    }
  }

  async function signOut() {
    closePending()
    cached = null
    lastError = ""
    await rm(storePath, { force: true }).catch(() => {})
  }

  function getSecretTokens() {
    const secrets = []
    if (cached?.access_token) secrets.push(cached.access_token)
    if (cached?.refresh_token) secrets.push(cached.refresh_token)
    return secrets
  }

  return {
    startLogin,
    cancelLogin,
    getAccessToken,
    getStatus,
    signOut,
    getSecretTokens,
    close: closePending,
  }
}
