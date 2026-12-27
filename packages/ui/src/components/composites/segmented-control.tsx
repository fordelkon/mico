import { Button } from '@mico/ui/components/primitives/button'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

type ThumbRect = {
  left: number
  top: number
  width: number
  height: number
}

interface SegmentedOption<T extends string> {
  value: T
  label: React.ReactNode
  disabled?: boolean
}

interface SegmentedControlProps<T extends string> {
  'aria-label': string
  value: T
  options: readonly SegmentedOption<T>[]
  onValueChange: (value: T) => void
  disabled?: boolean
  className?: string
}

/** A controlled multi-option segmented button group with a gliding active thumb. */
function SegmentedControl<T extends string>({
  'aria-label': ariaLabel,
  value,
  options,
  onValueChange,
  disabled = false,
  className
}: SegmentedControlProps<T>): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const [buttonMap] = React.useState(() => new Map<string, HTMLButtonElement>())
  const valueRef = React.useRef<T>(value)
  const hasMeasuredRef = React.useRef(false)
  const [thumb, setThumb] = React.useState<{ rect: ThumbRect; animate: boolean } | null>(null)

  const optionsKey = options.map((option) => option.value).join('\0')

  const optionRefs = React.useMemo(() => {
    const map = new Map<string, (node: HTMLButtonElement | null) => void>()
    for (const option of options) {
      const optionValue = option.value
      map.set(optionValue, (node: HTMLButtonElement | null) => {
        if (node) buttonMap.set(optionValue, node)
        else buttonMap.delete(optionValue)
      })
    }
    return map
    // optionsKey uniquely captures the current option values for stable ref callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buttonMap, optionsKey])

  const measureThumb = React.useCallback(
    (allowAnimation: boolean): void => {
      const activeButton = buttonMap.get(valueRef.current)
      if (!activeButton) {
        setThumb(null)
        return
      }
      const width = activeButton.offsetWidth
      const height = activeButton.offsetHeight
      if (width <= 0 || height <= 0) {
        setThumb(null)
        return
      }
      const nextRect: ThumbRect = {
        left: activeButton.offsetLeft,
        top: activeButton.offsetTop,
        width,
        height
      }
      const animate = allowAnimation && hasMeasuredRef.current
      hasMeasuredRef.current = true
      setThumb((current) => {
        if (
          current &&
          current.rect.left === nextRect.left &&
          current.rect.top === nextRect.top &&
          current.rect.width === nextRect.width &&
          current.rect.height === nextRect.height &&
          current.animate === animate
        ) {
          return current
        }
        return { rect: nextRect, animate }
      })
    },
    [buttonMap]
  )

  React.useLayoutEffect(() => {
    valueRef.current = value
    measureThumb(true)
  }, [value, measureThumb, optionsKey])

  React.useEffect(() => {
    const ResizeObserverClass = window.ResizeObserver
    const container = containerRef.current
    if (!ResizeObserverClass || !container) return

    const observer = new ResizeObserverClass(() => measureThumb(false))
    observer.observe(container)
    for (const button of buttonMap.values()) {
      observer.observe(button)
    }
    return () => observer.disconnect()
  }, [buttonMap, measureThumb, optionsKey])

  const hasThumb = thumb !== null

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        'ui-segmented inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border-hairline bg-surface-well-strong p-0.5',
        disabled && 'opacity-60',
        className
      )}
      data-slot="segmented-control"
      ref={containerRef}
      role="group"
    >
      {thumb ? (
        <span
          aria-hidden="true"
          className="ui-segmented__thumb"
          data-animate={thumb.animate ? 'true' : 'false'}
          data-slot="segmented-control-thumb"
          style={{
            width: thumb.rect.width,
            height: thumb.rect.height,
            transform: `translate3d(${thumb.rect.left}px, ${thumb.rect.top}px, 0)`
          }}
        />
      ) : null}
      {options.map((option) => {
        const selected = option.value === value
        return (
          <Button
            aria-pressed={selected}
            className={cn(
              'relative z-10 h-7 gap-1.5 rounded-[6px] px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-ll-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]',
              selected
                ? hasThumb
                  ? 'bg-transparent text-text-primary hover:bg-transparent'
                  : 'bg-surface-primary text-text-primary shadow-xs hover:bg-surface-primary'
                : 'bg-transparent text-text-secondary hover:bg-surface-hover hover:text-text-primary'
            )}
            disabled={disabled || option.disabled}
            ink={false}
            key={option.value}
            onClick={() => {
              if (!selected) onValueChange(option.value)
            }}
            ref={optionRefs.get(option.value)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <span>{option.label}</span>
          </Button>
        )
      })}
    </div>
  )
}

export { SegmentedControl, type SegmentedControlProps, type SegmentedOption }
