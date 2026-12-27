import { Button } from '@mico/ui/components/primitives/button'
import { cn } from '@mico/ui/lib/utils'
import { ArrowDownIcon } from 'lucide-react'
import * as React from 'react'

import {
  MessageScrollerButtonPrimitive,
  type MessageScrollerButtonProps,
  MessageScrollerContentPrimitive,
  type MessageScrollerContentProps,
  MessageScrollerItemPrimitive,
  type MessageScrollerItemProps,
  type MessageScrollerProps,
  MessageScrollerProviderPrimitive,
  type MessageScrollerProviderProps,
  MessageScrollerRootPrimitive,
  MessageScrollerViewportPrimitive,
  type MessageScrollerViewportProps,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility
} from './message-scroller-engine'

const SCROLLER_ROOT_CLASS =
  'group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden'

// overflow-anchor none: the scroller owns scroll position (ResizeObserver
// pinning); native anchoring would fight it on every animated height change.
const SCROLLER_VIEWPORT_CLASS =
  'size-full min-h-0 min-w-0 scroll-fade-b scrollbar-thin scrollbar-gutter-stable overflow-y-auto overscroll-contain contain-content [overflow-anchor:none]'

const SCROLLER_CONTENT_CLASS = 'flex h-max min-h-full flex-col gap-6'

const SCROLLER_ITEM_CLASS =
  'min-w-0 shrink-0 [contain-intrinsic-size:auto_10rem] [content-visibility:auto]'

const SCROLLER_BUTTON_CLASS =
  'absolute inset-s-1/2 -translate-x-1/2 border-border bg-background text-foreground transition-[translate,scale,opacity] duration-200 motion-reduce:transition-none hover:bg-muted hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=false]:duration-150 data-[active=false]:ease-ui-out data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 data-[active=true]:ease-ui-out data-[direction=end]:bottom-4 data-[direction=end]:data-[active=false]:translate-y-full data-[direction=start]:top-4 data-[direction=start]:data-[active=false]:-translate-y-full rtl:translate-x-1/2 data-[direction=start]:[&_svg]:rotate-180'

function MessageScrollerProvider(props: MessageScrollerProviderProps) {
  return <MessageScrollerProviderPrimitive {...props} />
}

function MessageScroller({ className, ...props }: MessageScrollerProps) {
  return (
    <MessageScrollerRootPrimitive
      data-slot="message-scroller"
      className={className ? cn(SCROLLER_ROOT_CLASS, className) : SCROLLER_ROOT_CLASS}
      {...props}
    />
  )
}

function MessageScrollerViewport({ className, ...props }: MessageScrollerViewportProps) {
  return (
    <MessageScrollerViewportPrimitive
      data-slot="message-scroller-viewport"
      className={className ? cn(SCROLLER_VIEWPORT_CLASS, className) : SCROLLER_VIEWPORT_CLASS}
      {...props}
    />
  )
}

function MessageScrollerContent({ className, ...props }: MessageScrollerContentProps) {
  return (
    <MessageScrollerContentPrimitive
      data-slot="message-scroller-content"
      className={className ? cn(SCROLLER_CONTENT_CLASS, className) : SCROLLER_CONTENT_CLASS}
      {...props}
    />
  )
}

const MessageScrollerItem = React.memo(function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: MessageScrollerItemProps) {
  return (
    <MessageScrollerItemPrimitive
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={className ? cn(SCROLLER_ITEM_CLASS, className) : SCROLLER_ITEM_CLASS}
      {...props}
    />
  )
})

const isReducedMotion = (element: Element): boolean =>
  (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false) ||
  document.documentElement.dataset.motion === 'reduced' ||
  Boolean(element.closest('[data-motion="reduced"]'))

function MessageScrollerButton({
  direction = 'end',
  className,
  children,
  render,
  onClick,
  variant = 'secondary',
  size = 'icon-sm',
  ...props
}: MessageScrollerButtonProps & Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  const { scrollToEnd, scrollToStart } = useMessageScroller()

  const handleClick: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    onClick?.(event)
    if (event.defaultPrevented || !isReducedMotion(event.currentTarget)) return

    // Read the current preference on interaction, including changes while mounted.
    // Cancel the primitive's smooth default without bypassing its follow-state owner.
    event.preventDefault()
    event.currentTarget.blur()
    const scroll = direction === 'start' ? scrollToStart : scrollToEnd
    scroll({ behavior: 'instant' })
  }

  return (
    <MessageScrollerButtonPrimitive
      data-slot="message-scroller-button"
      data-direction={direction}
      data-variant={variant}
      data-size={size}
      direction={direction}
      onClick={handleClick}
      className={className ? cn(SCROLLER_BUTTON_CLASS, className) : SCROLLER_BUTTON_CLASS}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? (
        <>
          <ArrowDownIcon />
          <span className="sr-only">
            {direction === 'end' ? 'Scroll to end' : 'Scroll to start'}
          </span>
        </>
      )}
    </MessageScrollerButtonPrimitive>
  )
}

export {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility
}
