import { randomUUID } from "node:crypto"

const PUBLIC_API = "https://colaboratory.googleapis.com"
const COLAB_DOMAIN = "https://colab.research.google.com"
const XSSI_PREFIX = ")]}'\n"
const CLIENT_AGENT = "colab-cli"

// Conservative usable VRAM figures for Colab GPUs before live nvidia-smi connects.
export const COLAB_GPU_CATALOG = {
  T4: {
    id: "T4",
    label: "T4",
    fullName: "NVIDIA T4",
    vramGiB: 15,
    highMemSupported: true,
    order: 1,
  },
  L4: {
    id: "L4",
    label: "L4",
    fullName: "NVIDIA L4",
    vramGiB: 22.5,
    highMemSupported: false,
    order: 2,
  },
  A100: {
    id: "A100",
    label: "A100",
    fullName: "NVIDIA A100",
    vramGiB: 40,
    highMemSupported: true,
    order: 3,
  },
  H100: {
    id: "H100",
    label: "H100",
    fullName: "NVIDIA H100",
    vramGiB: 80,
    highMemSupported: false,
    order: 4,
  },
  G4: {
    id: "G4",
    label: "G4",
    fullName: "NVIDIA G4",
    vramGiB: 96,
    highMemSupported: false,
    order: 5,
  },
}

const HIGH_MEM_ACCELERATORS = new Set(["T4", "A100"])

function stripXssi(text) {
  return text.startsWith(XSSI_PREFIX) ? text.slice(XSSI_PREFIX.length) : text
}

function uuidToWebSafeBase64(id) {
  const transformed = id.replace(/-/g, "_")
  return transformed + ".".repeat(Math.max(0, 44 - transformed.length))
}

function tierLabel(raw) {
  switch (raw) {
    case "SUBSCRIPTION_TIER_FREE":
      return "Free"
    case "SUBSCRIPTION_TIER_PRO":
      return "Pro"
    case "SUBSCRIPTION_TIER_PRO_PLUS":
      return "Pro+"
    default:
      return null
  }
}

export class ColabApiError extends Error {
  constructor(message, { status = 500, code = null, reason = "" } = {}) {
    super(message)
    this.name = "ColabApiError"
    this.status = status
    this.code = code
    this.reason = reason
  }
}

function mapOperationError(err) {
  const code = err?.code ?? null
  const detail = err?.details?.find?.((d) => d?.reason)
  const reason = detail?.reason || ""
  const raw = err?.message || ""
  if (code === 8 || reason === "STOCKOUT" || /capacity|quota|exhausted/i.test(raw)) {
    return new ColabApiError(
      "This GPU is temporarily unavailable or out of quota. Try another GPU or wait a moment.",
      { status: 429, code, reason },
    )
  }
  if (code === 9) {
    return new ColabApiError(
      "Colab reached its active runtime limit or rejected allocation. Release an active Colab session or try another GPU.",
      { status: 412, code, reason },
    )
  }
  if (code === 3 || code === 7) {
    return new ColabApiError(
      "Your Google Colab plan isn’t eligible for this GPU. Choose an eligible GPU.",
      { status: 403, code, reason },
    )
  }
  return new ColabApiError(raw || "Colab could not allocate this GPU runtime.", {
    status: 500,
    code,
    reason,
  })
}

function normalizePublicRuntime(r) {
  const conn = r.connectionInfo || {}
  const spec = r.runtimeSpec || {}
  const runtimeName = r.name || ""
  const idPart = runtimeName.replace(/^runtimes\//, "")
  return {
    runtimeName,
    endpoint: conn.endpoint || idPart,
    accelerator: spec.accelerator || "NONE",
    variant: spec.variant || "VARIANT_GPU",
    highMem: spec.shape === "SHAPE_HIGHMEM",
    proxyUrl: (conn.url || "").replace(/\/+$/, ""),
    proxyToken: conn.token || "",
    expireTime: conn.expireTime || new Date(Date.now() + 3600_000).toISOString(),
    apiMode: "public",
  }
}

function normalizeTunnelAssignment(a) {
  const proxy = a.runtimeProxyInfo || {}
  const expiresIn = Number(proxy.tokenExpiresInSeconds || 3600)
  return {
    runtimeName: null,
    endpoint: a.endpoint || "",
    accelerator: a.accelerator || "NONE",
    variant: a.variant === 1 ? "VARIANT_GPU" : a.variant === 2 ? "VARIANT_TPU" : "VARIANT_CPU",
    highMem: a.machineShape === 1 || a.machineShape === "HIGH_RAM",
    proxyUrl: (proxy.url || "").replace(/\/+$/, ""),
    proxyToken: proxy.token || "",
    expireTime: new Date(Date.now() + expiresIn * 1000).toISOString(),
    apiMode: "tunnel",
  }
}

export function createColabApi({ getAccessToken, fetchImpl = globalThis.fetch }) {
  let publicApiAllowed = null // null = unknown, true/false cached per auth session

  async function request(
    url,
    { method = "GET", headers = {}, body, signal, timeoutMs = 35000 } = {},
  ) {
    const token = await getAccessToken()
    const mergedHeaders = {
      Accept: "application/json",
      Authorization: "Bearer " + token,
      "X-Colab-Client-Agent": CLIENT_AGENT,
      ...headers,
    }
    const init = {
      method,
      headers: mergedHeaders,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    }
    if (body !== undefined) {
      if (typeof body === "string") init.body = body
      else {
        mergedHeaders["Content-Type"] = "application/json"
        init.body = JSON.stringify(body)
      }
    } else if (method === "POST") {
      mergedHeaders["Content-Type"] = "application/json"
      init.body = "{}"
    }
    const res = await fetchImpl(url, init)
    const text = await res.text()
    const clean = stripXssi(text).trim()
    let data = null
    if (clean) {
      try {
        data = JSON.parse(clean)
      } catch {
        data = null
      }
    }
    if (!res.ok) {
      const msg =
        data?.error?.message ||
        (res.status === 401
          ? "Google session expired. Sign in again."
          : res.status === 412
            ? "Too many active Colab sessions or GPU limit reached."
            : res.status === 400
              ? "This GPU isn’t available on your Colab plan right now."
              : `Colab request failed (${res.status}).`)
      throw new ColabApiError(msg, { status: res.status, code: data?.error?.code ?? null })
    }
    return data
  }

  async function listRuntimeSpecs(signal) {
    const data = await request(`${PUBLIC_API}/v1beta/runtimespecs`, { signal, timeoutMs: 15000 })
    publicApiAllowed = true
    const rawSpecs = Array.isArray(data?.runtimeSpecs) ? data.runtimeSpecs : []
    const byAcc = new Map()
    for (const spec of rawSpecs) {
      const key = spec?.key
      if (!key || key.variant !== "VARIANT_GPU" || !key.accelerator || key.accelerator === "NONE")
        continue
      const acc = key.accelerator
      const meta = COLAB_GPU_CATALOG[acc] || {
        id: acc,
        label: acc,
        fullName: acc,
        vramGiB: null,
        highMemSupported: false,
        order: 99,
      }
      const existing = byAcc.get(acc) || {
        ...meta,
        eligible: false,
        highMemEligible: false,
        standardEligible: false,
      }
      if (key.shape === "SHAPE_HIGHMEM") {
        existing.highMemSupported = true
        if (spec.eligible) {
          existing.highMemEligible = true
          existing.eligible = true
        }
      } else {
        if (spec.eligible) {
          existing.standardEligible = true
          existing.eligible = true
        }
      }
      byAcc.set(acc, existing)
    }
    return [...byAcc.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  }

  async function getSubscription(signal) {
    const data = await request(`${PUBLIC_API}/v1beta/subscription`, { signal, timeoutMs: 12000 })
    return { tier: tierLabel(data?.tier), rawTier: data?.tier || null }
  }

  async function getCcuInfo(signal) {
    const data = await request(`${COLAB_DOMAIN}/tun/m/ccu-info?authuser=0`, {
      signal,
      timeoutMs: 12000,
    })
    if (!data || typeof data.currentBalance !== "number") return null
    return {
      balance: data.currentBalance,
      burnRateHourly:
        typeof data.consumptionRateHourly === "number" ? data.consumptionRateHourly : null,
      activeAssignments: typeof data.assignmentsCount === "number" ? data.assignmentsCount : null,
    }
  }

  async function listRuntimes(signal) {
    if (publicApiAllowed !== false) {
      try {
        const data = await request(`${PUBLIC_API}/v1beta/runtimes`, { signal, timeoutMs: 15000 })
        publicApiAllowed = true
        return (data?.runtimes || []).map(normalizePublicRuntime)
      } catch (err) {
        if (!(err instanceof ColabApiError) || (err.status !== 403 && err.status !== 404)) throw err
        publicApiAllowed = false
      }
    }
    const data = await request(`${COLAB_DOMAIN}/tun/m/assignments?authuser=0`, {
      signal,
      timeoutMs: 15000,
    })
    return (data?.assignments || []).map(normalizeTunnelAssignment)
  }

  async function getAccountOverview(signal) {
    const [specsRes, subRes, ccuRes, runtimesRes] = await Promise.allSettled([
      listRuntimeSpecs(signal),
      getSubscription(signal),
      getCcuInfo(signal),
      listRuntimes(signal),
    ])

    // If every single call failed with 401, bubble auth error immediately.
    const authFail = [specsRes, subRes, ccuRes, runtimesRes].find(
      (r) => r.status === "rejected" && r.reason?.status === 401,
    )
    if (authFail) throw authFail.reason

    const specsVerified = specsRes.status === "fulfilled" && specsRes.value.length > 0
    const gpus = specsVerified
      ? specsRes.value
      : Object.values(COLAB_GPU_CATALOG)
          .sort((a, b) => a.order - b.order)
          .map((g) => ({
            ...g,
            eligible: null,
            standardEligible: null,
            highMemEligible: null,
          }))

    const subscription =
      subRes.status === "fulfilled" ? subRes.value : { tier: null, rawTier: null }
    const ccu = ccuRes.status === "fulfilled" ? ccuRes.value : null
    const runtimes = runtimesRes.status === "fulfilled" ? runtimesRes.value : []

    if (specsRes.status === "rejected" && specsRes.reason?.status === 403) {
      publicApiAllowed = false
    }

    return {
      specsVerified,
      apiMode: publicApiAllowed === false ? "tunnel" : "public",
      tier: subscription.tier,
      ccu,
      gpus,
      runtimes: runtimes.map(({ proxyToken: _omit, ...safe }) => safe),
    }
  }

  async function createRuntimePublic({ accelerator, highMem, signal }, runtimeId) {
    const requestId = randomUUID()
    const shape =
      highMem && HIGH_MEM_ACCELERATORS.has(accelerator) ? "SHAPE_HIGHMEM" : "SHAPE_STANDARD"
    const url = `${PUBLIC_API}/v1beta/runtimes?runtimeId=${encodeURIComponent(runtimeId)}&requestId=${encodeURIComponent(requestId)}`
    let op = await request(url, {
      method: "POST",
      body: {
        runtimeSpec: {
          variant: "VARIANT_GPU",
          accelerator,
          shape,
        },
      },
      signal,
      timeoutMs: 45000,
    }).catch((err) => {
      // Only a refusal of the initial POST is safe to fall back from.
      if (err instanceof ColabApiError && [403, 404].includes(err.status))
        err.allocationRefused = true
      throw err
    })

    const deadline = Date.now() + 180_000
    while (op && !op.done) {
      if (signal?.aborted) throw Error("Cancelled")
      if (Date.now() > deadline) {
        throw new ColabApiError("Colab GPU allocation timed out. Try again.", { status: 504 })
      }
      const opName = op.name
      if (!opName) break
      try {
        op = await request(`${PUBLIC_API}/v1beta/${opName}:wait?timeout=25s`, {
          signal,
          timeoutMs: 35000,
        })
      } catch (err) {
        if (
          [404, 408, 500, 501, 502, 503, 504].includes(err.status) ||
          err.name === "TimeoutError" ||
          err instanceof TypeError
        ) {
          await new Promise((r) => setTimeout(r, 2000))
          op = await request(`${PUBLIC_API}/v1beta/${opName}`, { signal, timeoutMs: 20000 })
        } else {
          throw err
        }
      }
    }

    if (op?.error) {
      if (op.error.code === 6) {
        const existing = await request(`${PUBLIC_API}/v1beta/runtimes/${runtimeId}`, {
          signal,
          timeoutMs: 15000,
        })
        return normalizePublicRuntime(existing)
      }
      throw mapOperationError(op.error)
    }

    if (!op?.response?.connectionInfo?.url) {
      throw new ColabApiError("Colab returned an incomplete runtime response.", { status: 502 })
    }
    return normalizePublicRuntime(op.response)
  }

  async function createRuntimeTunnel({ accelerator, highMem, signal }) {
    const nbh = uuidToWebSafeBase64(randomUUID())
    const params = new URLSearchParams({
      authuser: "0",
      nbh,
      variant: "GPU",
      accelerator,
    })
    if (highMem && HIGH_MEM_ACCELERATORS.has(accelerator)) params.set("shape", "hm")
    const assignUrl = `${COLAB_DOMAIN}/tun/m/assign?${params.toString()}`
    const first = await request(assignUrl, { method: "GET", signal, timeoutMs: 30000 })
    if (first?.runtimeProxyInfo?.url) {
      return normalizeTunnelAssignment({
        endpoint: first.endpoint,
        accelerator,
        variant: 1,
        machineShape: highMem && HIGH_MEM_ACCELERATORS.has(accelerator) ? 1 : 0,
        runtimeProxyInfo: first.runtimeProxyInfo,
      })
    }
    if (!first?.token) {
      throw new ColabApiError("Colab did not issue an allocation token.", { status: 502 })
    }
    signal?.throwIfAborted()
    const assigned = await request(assignUrl, {
      method: "POST",
      headers: { "X-Goog-Colab-Token": first.token },
      timeoutMs: 90000,
    })
    if (!assigned?.runtimeProxyInfo?.url) {
      throw new ColabApiError("Colab did not return runtime connection info.", { status: 502 })
    }
    return normalizeTunnelAssignment({
      endpoint: assigned.endpoint,
      accelerator: assigned.accelerator || accelerator,
      variant: assigned.variant ?? 1,
      machineShape: highMem && HIGH_MEM_ACCELERATORS.has(accelerator) ? 1 : 0,
      runtimeProxyInfo: assigned.runtimeProxyInfo,
    })
  }

  async function createRuntime({ accelerator = "T4", highMem = false, signal } = {}) {
    if (publicApiAllowed !== false) {
      const runtimeId = "r-" + randomUUID()
      try {
        // A submitted allocation may finish after Cancel. Collect its response so
        // the runner can release the returned runtime instead of losing its ID.
        signal?.throwIfAborted()
        const rt = await createRuntimePublic({ accelerator, highMem }, runtimeId)
        publicApiAllowed = true
        return rt
      } catch (err) {
        if (!err.allocationRefused) {
          // A lost response can leave a billable GPU. Look up only this request's ID.
          // Never allocate a second runtime to recover from an ambiguous operation.
          if (
            err.name === "TimeoutError" ||
            err instanceof TypeError ||
            (err instanceof ColabApiError &&
              err.status >= 500 &&
              (err.code == null || err.code >= 500))
          ) {
            const name = "runtimes/" + runtimeId
            const found = await request(`${PUBLIC_API}/v1beta/${name}`, { timeoutMs: 10000 }).catch(
              () => null,
            )
            if (found?.name === name && found.connectionInfo?.url && found.connectionInfo.token)
              return normalizePublicRuntime(found)
            throw new ColabApiError(
              "GPU allocation unconfirmed. Check your Colab sessions before retrying.",
              { status: 502, reason: "ALLOCATION_UNCONFIRMED" },
            )
          }
          throw err
        }
        // Only fall back to tunnel if Public API itself denied access (not an operation GPU entitlement error)
        if (err.code === 3 || err.code === 7) throw err
        publicApiAllowed = false
      }
    }
    signal?.throwIfAborted()
    return createRuntimeTunnel({ accelerator, highMem, signal })
  }

  async function refreshRuntime(rt, signal) {
    if (rt.runtimeName && publicApiAllowed !== false) {
      try {
        const data = await request(`${PUBLIC_API}/v1beta/${rt.runtimeName}`, {
          signal,
          timeoutMs: 15000,
        })
        return normalizePublicRuntime(data)
      } catch (err) {
        if (err instanceof ColabApiError && err.status === 404) return null
        if (!(err instanceof ColabApiError) || err.status !== 403) throw err
        publicApiAllowed = false
      }
    }
    const all = await listRuntimes(signal)
    return (
      all.find(
        (item) =>
          (rt.runtimeName && item.runtimeName === rt.runtimeName) ||
          (rt.endpoint && item.endpoint === rt.endpoint),
      ) || null
    )
  }

  async function deleteRuntime(rt) {
    if (!rt) return
    if (rt.runtimeName && publicApiAllowed !== false) {
      try {
        await request(`${PUBLIC_API}/v1beta/${rt.runtimeName}?allowMissing=true`, {
          method: "DELETE",
          timeoutMs: 20000,
        })
        return
      } catch (err) {
        if (err instanceof ColabApiError && err.status === 404) return
        if (!rt.endpoint) throw err
      }
    }
    if (rt.endpoint) {
      const unassignUrl = `${COLAB_DOMAIN}/tun/m/unassign/${encodeURIComponent(rt.endpoint)}?authuser=0`
      try {
        const first = await request(unassignUrl, { method: "GET", timeoutMs: 15000 })
        if (first?.token) {
          await request(unassignUrl, {
            method: "POST",
            headers: { "X-Goog-Colab-Token": first.token },
            timeoutMs: 20000,
          })
          return
        }
      } catch (err) {
        if (!(err instanceof ColabApiError && err.status === 404)) throw err
        // A 404 usually means Colab already ended this session. Confirm via live assignments before clearing.
        const remaining = await listRuntimes().catch(() => null)
        if (
          Array.isArray(remaining) &&
          !remaining.some(
            (item) =>
              (rt.runtimeName && item.runtimeName === rt.runtimeName) ||
              (rt.endpoint && item.endpoint === rt.endpoint),
          )
        ) {
          return
        }
      }
    }
    throw Error("Colab did not confirm GPU release. Check your Colab sessions.")
  }

  function resetApiProbe() {
    publicApiAllowed = null
  }

  return {
    listRuntimeSpecs,
    getSubscription,
    getCcuInfo,
    listRuntimes,
    getAccountOverview,
    createRuntime,
    refreshRuntime,
    deleteRuntime,
    resetApiProbe,
  }
}
