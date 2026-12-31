import { memo, useEffect, useRef, useState } from "react"
import { Check, Palette, RotateCcw } from "lucide-react"
import { Dialog as Modal } from "radix-ui"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import { attachMascot } from "./mascot/controller"
import { colors, original, shapes, type Look } from "./mascot/look"

type MascotProps = { look: Look; reduce: boolean; paused?: boolean }

const Mascot = memo(function Mascot({ look, reduce, paused = false }: MascotProps) {
  const button = useRef<HTMLButtonElement>(null)
  const controller = useRef<ReturnType<typeof attachMascot> | null>(null)
  const initial = useRef({ look, reduce, paused })
  useEffect(() => {
    const instance = attachMascot(button.current!, initial.current)
    controller.current = instance
    return () => {
      instance.dispose()
      controller.current = null
    }
  }, [])
  useEffect(() => controller.current?.update({ look, reduce, paused }), [look, reduce, paused])

  return (
    <button
      className="mascot"
      ref={button}
      type="button"
      aria-label="Say hi to Miso"
      data-paused={paused}
    />
  )
})

type Props = MascotProps & { save: (look: Look) => void; preferences?: boolean }

export const Mistl = memo(function Mistl({ look, reduce, paused, save, preferences }: Props) {
  const [draft, edit] = useState(look)
  const [open, setOpen] = useState(false)
  const reset = draft.color === original.color && draft.shape === original.shape
  return (
    <div className={preferences ? "mascot-settings" : "mascot-home"}>
      {!preferences && <Mascot look={look} reduce={reduce} paused={paused || open} />}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) edit(look)
          setOpen(next)
        }}
      >
        <Modal.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            size={preferences ? "sm" : "icon"}
            className="mascot-edit"
            aria-label="Customize Miso"
            title="Customize Miso"
          >
            <Palette aria-hidden />
            {preferences && "Customize"}
          </Button>
        </Modal.Trigger>
        <DialogContent className="mascot-editor" aria-describedby={undefined}>
          <DialogTitle>Customize Miso</DialogTitle>
          <div className="mascot-preview">
            <Mascot look={draft} reduce={reduce} />
            <p>
              <span>Drag to turn or </span>tap to say hi
            </p>
          </div>
          <div className="mascot-options">
            <div className="mascot-colors" role="group" aria-label="Color">
              {(Object.keys(colors) as Look["color"][]).map((color) => (
                <button
                  key={color}
                  aria-pressed={draft.color === color}
                  aria-label={color}
                  title={color}
                  onClick={() => edit({ ...draft, color })}
                >
                  <span
                    style={{
                      background: `linear-gradient(160deg in srgb-linear, ${colors[color][1]}, ${colors[color][0]} 80%)`,
                    }}
                  >
                    {color === draft.color && <Check aria-hidden />}
                  </span>
                </button>
              ))}
            </div>
            <div className="mascot-choice" role="group" aria-label="Shape">
              {shapes.map((shape) => (
                <Button
                  key={shape}
                  size="sm"
                  variant="ghost"
                  aria-pressed={draft.shape === shape}
                  onClick={() => edit({ ...draft, shape })}
                >
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinejoin="round"
                  >
                    {shape === "Pebble" && (
                      <path d="M12 3.5c5 0 9.5 5 9.5 10S17 20.5 12 20.5 2.5 18.5 2.5 13.5 7 3.5 12 3.5Z" />
                    )}
                    {shape === "Cube" && <rect x="3" y="3" rx="5" width="18" height="18" />}
                    {shape === "Star" && (
                      <path d="M10 4q2-4 4 0l2 3.5 4 .6q4 .5 1 3.6l-3 3 .7 4.4q.5 3.5-2.7 1.8L12 19l-4 1.9q-3.2 1.7-2.7-1.8l.7-4.4-3-3Q0 8.6 4 8.1l4-.6Z" />
                    )}
                  </svg>
                  {shape}
                </Button>
              ))}
            </div>
          </div>
          <div className="mascot-footer">
            <Button variant="ghost" disabled={reset} onClick={() => edit(original)}>
              <RotateCcw aria-hidden /> Reset
            </Button>
            <Button
              onClick={() => {
                save(draft)
                setOpen(false)
              }}
            >
              Save changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
})
