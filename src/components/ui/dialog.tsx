import type { ComponentProps } from "react"
import { X } from "lucide-react"
import { Dialog as Modal } from "radix-ui"
import { cn } from "@/lib/utils"

export const Dialog = Modal.Root

export function DialogContent({ className, children, ...props }: ComponentProps<typeof Modal.Content>) {
  return (
    <Modal.Portal>
      <Modal.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
      <Modal.Content
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid -translate-x-1/2 -translate-y-1/2 outline-none",
          className,
        )}
        {...props}
      >
        {children}
        <Modal.Close
          aria-label="Close"
          data-slot="dialog-close"
          className="absolute top-4 right-4 text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="size-4" />
        </Modal.Close>
      </Modal.Content>
    </Modal.Portal>
  )
}

export function DialogTitle(props: ComponentProps<typeof Modal.Title>) {
  return <Modal.Title data-slot="dialog-title" {...props} />
}
