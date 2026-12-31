import { createRoot } from "react-dom/client"
import { TooltipProvider } from "./components/ui/tooltip"
import App from "./App"
import "./index.css"

window.addEventListener("keydown", () => (document.documentElement.dataset.keyboard = "true"))
window.addEventListener("pointerdown", () => delete document.documentElement.dataset.keyboard)
createRoot(document.getElementById("root")!).render(
  <TooltipProvider skipDelayDuration={500}>
    <App />
  </TooltipProvider>,
)
