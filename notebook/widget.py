import asyncio
import base64
import gzip
import json
import anywidget
import traitlets

try:
    from google.colab import output
    output.enable_custom_widget_manager()
except ImportError:
    pass


class Mistl(anywidget.AnyWidget):
    _esm = """
    export default {
      render({model, el}) {
        const frame = document.createElement("iframe")
        frame.setAttribute("title","Mistl chat")
        frame.style.cssText = "width:100%;height:720px;display:block;border:0;border-radius:16px"
        const send = event => {
          if (event.source !== frame.contentWindow) return
          const msg = event.data
          if (msg?.type === "chat" || msg?.type === "stop") model.send(msg)
        }
        const receive = msg => frame.contentWindow?.postMessage(msg, "*")
        window.addEventListener("message", send)
        model.on("msg:custom", receive)
        frame.srcdoc = model.get("page")
        el.appendChild(frame)
        return () => {
          window.removeEventListener("message", send)
          model.off("msg:custom", receive)
          frame.remove()
        }
      }
    }
    """
    page = traitlets.Unicode().tag(sync=True)

    def __init__(self, model, model_id, bundle):
        html = gzip.decompress(base64.b64decode(bundle)).decode()
        name = json.dumps(model_id).replace("<", r"\u003c")
        context = json.dumps(getattr(model, "context", None)).replace("<", r"\u003c")
        super().__init__(page=html.replace("__CONTEXT__", context, 1).replace("__MODEL_ID__", name, 1))
        self.model = model
        self.tasks = {}
        self.on_msg(self.handle_request)

    def handle_request(self, _, msg, buffers):
        rid = msg["id"]
        if msg["type"] == "stop":
            if rid in self.tasks:
                self.tasks[rid].set()
            return
        loop = asyncio.get_running_loop()
        stop = self.tasks[rid] = Event()

        def generate():
            error = ""
            received = False
            usage = {}
            try:
                for _, text in ui_chunks(self.model, msg["chat"], stop, usage):
                    received = True
                    loop.call_soon_threadsafe(self.send, {"id": rid, "text": text, "usage": usage.copy()})
                if not received:
                    error = "No reply. Try a different prompt."
            except ValueError as issue:
                error = str(issue)
            except Exception as issue:
                print(issue)
                error = "Generation failed. Check GPU memory and the chat template."
            finally:
                loop.call_soon_threadsafe(self.tasks.pop, rid, None)
                loop.call_soon_threadsafe(self.send, {"id": rid, "done": True, "error": error, "usage": usage})

        Thread(target=generate, daemon=True).start()
