import type { ComponentProps, ReactNode } from "react"
import { Button } from "./ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import { cn } from "@/lib/utils"

export function IconButton({
  label,
  side = "top",
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string; side?: "left" | "right" | "top" | "bottom" }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          className={cn("icon", className)}
          {...props}
        />
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
}

export function Panel({
  title,
  hideTitle,
  children,
  close,
}: {
  title: string
  hideTitle?: boolean
  children: ReactNode
  close: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogTitle className={hideTitle ? "sr-only" : undefined}>{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}
