import { defineConfig, loadEnv, type ViteDevServer, type PreviewServer } from "vite"
import { createColabAuth } from "./server/colab-auth.mjs"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath } from "node:url"
import { createRunner, libraryApi } from "./server/library.mjs"
import { createColabRunner, colabApiMiddleware } from "./server/colab-runner.mjs"
import { modelApi } from "./server/model-api.mjs"

function setup(server: ViteDevServer | PreviewServer) {
  const runner = createRunner()
  const env = loadEnv(server.config.mode, server.config.root, "EMBER_COLAB_CLIENT_")
  const auth = createColabAuth({
    clientId: env.EMBER_COLAB_CLIENT_ID,
    clientSecret: env.EMBER_COLAB_CLIENT_SECRET,
  })
  const colab = createColabRunner({ auth })
  server.httpServer?.once("close", () => {
    runner.stop()
    colab.shutdown()
  })
  server.middlewares.use("/api/library", libraryApi(runner))
  server.middlewares.use("/api/colab", colabApiMiddleware(colab))
  server.middlewares.use("/api", modelApi)
}

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "mistl-local",
      configureServer: setup,
      configurePreviewServer: setup,
    },
  ],
  server: { host: "127.0.0.1", port: 5173 },
  preview: { host: "127.0.0.1", port: 4173 },
})
