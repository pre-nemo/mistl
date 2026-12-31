import type { ComponentProps } from "react"
import { Tooltip as Hint } from "radix-ui"
import { cn } from "@/lib/utils"

export const Tooltip = Hint.Root
export const TooltipTrigger = Hint.Trigger

export function TooltipProvider({
  delayDuration = 420,
  ...props
}: ComponentProps<typeof Hint.Provider>) {
  return <Hint.Provider delayDuration={delayDuration} {...props} />
}

export function TooltipContent({
  className,
  sideOffset = 7,
  ...props
}: ComponentProps<typeof Hint.Content>) {
  return (
    <Hint.Portal>
      <Hint.Content
        data-slot="tooltip-content"
        collisionPadding={8}
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-fit origin-(--radix-tooltip-content-transform-origin) px-3 py-1.5 text-balance",
          className,
        )}
        {...props}
      />
    </Hint.Portal>
  )
}
