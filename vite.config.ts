import { defineConfig, loadEnv, type ViteDevServer, type PreviewServer } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath } from "node:url"

type MistlBackend = {
  runner: { stop: () => void }
  colab: { shutdown: () => void }
  agent: { close: () => void; middleware: Parameters<ViteDevServer["middlewares"]["use"]>[1] }
  projects: { close: () => void; middleware: Parameters<ViteDevServer["middlewares"]["use"]>[1] }
  workspaceAgent: {
    close: () => void
    middleware: Parameters<ViteDevServer["middlewares"]["use"]>[1]
  }
  libraryMiddleware: Parameters<ViteDevServer["middlewares"]["use"]>[1]
  colabMiddleware: Parameters<ViteDevServer["middlewares"]["use"]>[1]
  modelMiddleware: Parameters<ViteDevServer["middlewares"]["use"]>[1]
  dispose: () => void
}

const BACKEND_KEY = "__mistlServerBackend"

async function getOrCreateBackend(server: ViteDevServer | PreviewServer): Promise<MistlBackend> {
  const g = globalThis as Record<string, unknown>
  const existing = g[BACKEND_KEY] as MistlBackend | undefined
  if (existing) return existing

  // Dynamic imports keep server/*.mjs out of vite.config.ts's static dependency graph,
  // so editing backend modules never triggers a dev-server restart that kills active GPUs or tasks.
  const [
    { createColabAuth },
    { createRunner, libraryApi },
    { createColabRunner, colabApiMiddleware },
    { modelApi },
    { createAgentApi },
    { createProjectsApi },
    { createWorkspaceAgentApi },
  ] = await Promise.all([
    import("./server/colab-auth.mjs"),
    import("./server/library.mjs"),
    import("./server/colab-runner.mjs"),
    import("./server/model-api.mjs"),
    import("./server/agent/api.mjs"),
    import("./server/agent/projects.mjs"),
    import("./server/agent/workspace-api.mjs"),
  ])

  const runner = createRunner()
  const env = loadEnv(server.config.mode, server.config.root, "EMBER_COLAB_CLIENT_")
  const auth = createColabAuth({
    clientId: env.EMBER_COLAB_CLIENT_ID,
    clientSecret: env.EMBER_COLAB_CLIENT_SECRET,
  })
  const colab = createColabRunner({ auth })
  const agent = createAgentApi()
  const projects = createProjectsApi()
  const workspaceAgent = createWorkspaceAgentApi({ colabRunner: colab, localRunner: runner })

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    delete g[BACKEND_KEY]
    agent.close()
    projects.close()
    workspaceAgent.close()
    runner.stop()
    colab.shutdown()
  }

  const backend: MistlBackend = {
    runner,
    colab,
    agent,
    projects,
    workspaceAgent,
    libraryMiddleware: libraryApi(runner),
    colabMiddleware: colabApiMiddleware(colab),
    modelMiddleware: modelApi,
    dispose,
  }
  g[BACKEND_KEY] = backend
  return backend
}

async function mountMiddleware(server: ViteDevServer | PreviewServer) {
  const backend = await getOrCreateBackend(server)
  server.middlewares.use("/api/library", backend.libraryMiddleware)
  server.middlewares.use("/api/colab", backend.colabMiddleware)
  server.middlewares.use("/api/agent", backend.agent.middleware)
  server.middlewares.use("/api/projects", backend.projects.middleware)
  server.middlewares.use("/api/workspace-agent", backend.workspaceAgent.middleware)
  server.middlewares.use("/api", backend.modelMiddleware)
  return backend
}

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "mistl-local",
      async configureServer(server) {
        await mountMiddleware(server)
      },
      async configurePreviewServer(server) {
        const backend = await mountMiddleware(server)
        server.httpServer?.once("close", backend.dispose)
      },
      closeServer({ reason }) {
        // Preserve live Colab/Local models and running agent tasks across Vite config restarts;
        // only tear down resources on an actual server shutdown.
        if (reason === "close") {
          const g = globalThis as Record<string, unknown>
          ;(g[BACKEND_KEY] as MistlBackend | undefined)?.dispose()
        }
      },
    },
  ],
  server: {
    host: "127.0.0.1",
    port: 5173,
    watch: {
      ignored: [
        "**/MOTION/**",
        "**/tests/**",
        "**/notebook/**",
        "**/code-map/**",
        "**/server/**",
        "**/*.py",
        "**/*.md",
      ],
    },
  },
  preview: { host: "127.0.0.1", port: 4173 },
})
