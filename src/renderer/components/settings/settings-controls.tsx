import { Button } from '@mico/ui'
import { MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import './settings-controls.css'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

const settingsRowListClass =
  'flex flex-col gap-5 py-4 has-[>[data-slot=settings-advanced-footer]:first-child]:pt-0 has-[>[data-slot=settings-advanced-footer]:last-child]:pb-0 has-[>[data-slot=settings-card-alert]:first-child]:pt-0 has-[>[data-slot=settings-card-alert]:last-child]:pb-0 has-[>[data-slot=settings-card-footer]:last-child]:pb-0 [&>[data-slot=settings-advanced-footer]]:border-t [&>[data-slot=settings-advanced-footer]]:border-border-hairline'
const settingsEntityListClass = 'divide-y divide-border-hairline'

const HOLD_INITIAL_DELAY_MS = 400
const HOLD_REPEAT_INTERVAL_MS = 65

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

interface SettingsSegmentedControlProps<T extends string> {
  'aria-label': string
  value: T
  options: readonly SegmentedOption<T>[]
  onValueChange: (value: T) => void
  disabled?: boolean
  className?: string
}

function SettingsSegmentedControl<T extends string>({
  'aria-label': ariaLabel,
  value,
  options,
  onValueChange,
  disabled = false,
  className
}: SettingsSegmentedControlProps<T>): React.JSX.Element {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const buttonRefs = React.useRef(new Map<string, HTMLButtonElement>())
  const hasMeasuredRef = React.useRef(false)
  const [thumb, setThumb] = React.useState<{ rect: ThumbRect; animate: boolean } | null>(null)

  const measureThumb = React.useCallback(
    (allowAnimation: boolean): void => {
      const activeButton = buttonRefs.current.get(value)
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
    [value]
  )

  const optionsKey = options.map((option) => option.value).join('\0')

  React.useLayoutEffect(() => {
    measureThumb(true)
  }, [measureThumb, optionsKey])

  React.useEffect(() => {
    const ResizeObserverClass = window.ResizeObserver
    const container = containerRef.current
    if (!ResizeObserverClass || !container) return

    const observer = new ResizeObserverClass(() => measureThumb(false))
    observer.observe(container)
    for (const button of buttonRefs.current.values()) {
      observer.observe(button)
    }
    return () => observer.disconnect()
  }, [measureThumb, optionsKey])

  const hasThumb = thumb !== null

  return (
    <div
      aria-label={ariaLabel}
      className={joinClasses(
        'settings-segmented inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-surface-well-strong p-0.5',
        disabled && 'opacity-60',
        className
      )}
      ref={containerRef}
      role="group"
    >
      {thumb ? (
        <span
          aria-hidden="true"
          className="settings-segmented__thumb"
          data-animate={thumb.animate ? 'true' : 'false'}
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
            className={joinClasses(
              'relative z-10 h-7 gap-1.5 rounded-[6px] px-2.5 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-ll-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100',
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
            ref={(node) => {
              if (node) buttonRefs.current.set(option.value, node)
              else buttonRefs.current.delete(option.value)
            }}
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

type ParsedIntDraft = { valid: true; value: number | null } | { valid: false; value: null }

function parseIntegerDraft(
  raw: string,
  min: number,
  max: number,
  nullable: boolean
): ParsedIntDraft {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return nullable ? { valid: true, value: null } : { valid: false, value: null }
  }
  const pattern = min < 0 ? /^-?\d+$/ : /^\d+$/
  if (!pattern.test(trimmed)) return { valid: false, value: null }
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return { valid: false, value: null }
  return { valid: true, value: num }
}

function parseLooseInt(raw: string, min: number): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const pattern = min < 0 ? /^-?\d+$/ : /^\d+$/
  if (!pattern.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(num) ? num : null
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function computeSteppedValue(
  raw: string,
  direction: 1 | -1,
  delta: number,
  min: number,
  max: number,
  emptyStartValue?: number
): number | null {
  const current = parseLooseInt(raw, min)
  if (current === null) {
    if (direction === 1) {
      return clampInt(emptyStartValue ?? min, min, max)
    }
    return null
  }
  if (current < min && direction === 1) return min
  if (current > max && direction === -1) return max
  return clampInt(current + direction * delta, min, max)
}

interface SettingsNumberFieldProps {
  'aria-label': string
  id?: string
  value: string
  min: number
  max: number
  step?: number
  coarseStep?: number
  unit?: string
  placeholder?: string
  nullable?: boolean
  emptyStartValue?: number
  clearLabel?: string
  invalid?: boolean
  disabled?: boolean
  className?: string
  onValueChange: (raw: string) => void
  onStep?: (next: number, repeating: boolean) => void
  onStepEnd?: (finalValue: number) => void
  onClear?: () => void
  onBlur?: React.FocusEventHandler<HTMLInputElement>
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>
}

function SettingsNumberField({
  'aria-label': ariaLabel,
  id,
  value,
  min,
  max,
  step = 1,
  coarseStep,
  unit,
  placeholder,
  nullable = false,
  emptyStartValue,
  clearLabel,
  invalid = false,
  disabled = false,
  className,
  onValueChange,
  onStep,
  onStepEnd,
  onClear,
  onBlur,
  onKeyDown
}: SettingsNumberFieldProps): React.JSX.Element {
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const latestRawRef = React.useRef(value)
  const holdDelayTimerRef = React.useRef<number | null>(null)
  const holdIntervalRef = React.useRef<number | null>(null)
  const didRepeatRef = React.useRef(false)
  const suppressNextClickRef = React.useRef(false)
  const repeatValueRef = React.useRef<number | null>(null)
  const keyRepeatValueRef = React.useRef<number | null>(null)
  const onStepEndRef = React.useRef(onStepEnd)

  React.useEffect(() => {
    latestRawRef.current = value
  }, [value])

  React.useEffect(() => {
    onStepEndRef.current = onStepEnd
  }, [onStepEnd])

  const clearTimers = React.useCallback((): void => {
    if (holdDelayTimerRef.current !== null) {
      window.clearTimeout(holdDelayTimerRef.current)
      holdDelayTimerRef.current = null
    }
    if (holdIntervalRef.current !== null) {
      window.clearInterval(holdIntervalRef.current)
      holdIntervalRef.current = null
    }
  }, [])

  const finishHold = React.useCallback(
    (preserveClickSuppression: boolean): void => {
      clearTimers()
      const repeated = didRepeatRef.current
      const finalValue = repeatValueRef.current
      didRepeatRef.current = false
      repeatValueRef.current = null
      suppressNextClickRef.current = preserveClickSuppression && repeated
      if (repeated && finalValue !== null) {
        onStepEndRef.current?.(finalValue)
      }
    },
    [clearTimers]
  )

  React.useEffect(() => {
    return () => {
      clearTimers()
      if (repeatValueRef.current !== null) {
        onStepEndRef.current?.(repeatValueRef.current)
        repeatValueRef.current = null
      }
      if (keyRepeatValueRef.current !== null) {
        onStepEndRef.current?.(keyRepeatValueRef.current)
        keyRepeatValueRef.current = null
      }
    }
  }, [clearTimers])

  const resolvedCoarseStep = coarseStep ?? Math.max(step, step * 10)
  const parsedCurrent = parseLooseInt(value, min)
  const isEmpty = value.trim() === ''
  const atMin = parsedCurrent === null ? true : parsedCurrent <= min
  const atMax = parsedCurrent !== null && parsedCurrent >= max
  const decDisabled = disabled || atMin
  const incDisabled = disabled || atMax
  const showClear = Boolean(nullable && !isEmpty && !disabled)

  const applyStep = React.useCallback(
    (direction: 1 | -1, useCoarse: boolean, repeating: boolean): number | null => {
      const delta = useCoarse ? resolvedCoarseStep : step
      const next = computeSteppedValue(
        latestRawRef.current,
        direction,
        delta,
        min,
        max,
        emptyStartValue
      )
      if (next === null) return null
      latestRawRef.current = String(next)
      if (onStep) {
        onStep(next, repeating)
      } else {
        onValueChange(String(next))
      }
      return next
    },
    [emptyStartValue, max, min, onStep, onValueChange, resolvedCoarseStep, step]
  )

  const startHold = (direction: 1 | -1, event: React.PointerEvent<HTMLButtonElement>): void => {
    if ((event.button !== undefined && event.button !== 0) || disabled) return
    clearTimers()
    didRepeatRef.current = false
    repeatValueRef.current = null
    suppressNextClickRef.current = false
    const useCoarse = event.shiftKey

    const runRepeatTick = (): void => {
      const next = applyStep(direction, useCoarse, true)
      if (next === null) {
        finishHold(false)
        return
      }
      didRepeatRef.current = true
      repeatValueRef.current = next
      if ((direction === -1 && next <= min) || (direction === 1 && next >= max)) {
        clearTimers()
      }
    }

    holdDelayTimerRef.current = window.setTimeout(() => {
      holdDelayTimerRef.current = null
      runRepeatTick()
      if (repeatValueRef.current !== null) {
        const hitBound =
          (direction === -1 && repeatValueRef.current <= min) ||
          (direction === 1 && repeatValueRef.current >= max)
        if (!hitBound) {
          holdIntervalRef.current = window.setInterval(runRepeatTick, HOLD_REPEAT_INTERVAL_MS)
        }
      }
    }, HOLD_INITIAL_DELAY_MS)
  }

  const handleStepClick = (direction: 1 | -1, event: React.MouseEvent<HTMLButtonElement>): void => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false
      return
    }
    if (disabled) return
    applyStep(direction, event.shiftKey, false)
  }

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (!disabled && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault()
      const direction: 1 | -1 = event.key === 'ArrowUp' ? 1 : -1
      const next = applyStep(direction, event.shiftKey, event.repeat)
      if (event.repeat && next !== null) {
        keyRepeatValueRef.current = next
      } else {
        keyRepeatValueRef.current = null
      }
      return
    }
    onKeyDown?.(event)
  }

  const handleInputKeyUp = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      keyRepeatValueRef.current !== null
    ) {
      const finalValue = keyRepeatValueRef.current
      keyRepeatValueRef.current = null
      onStepEnd?.(finalValue)
    }
  }

  const valueText =
    parsedCurrent !== null && unit ? `${parsedCurrent.toLocaleString('en-US')} ${unit}` : undefined

  return (
    <div
      className={joinClasses('settings-number w-40', className)}
      data-disabled={disabled ? 'true' : undefined}
      data-invalid={invalid ? 'true' : undefined}
      data-slot="settings-number"
    >
      <button
        aria-label={`Decrease ${ariaLabel}`}
        className="settings-number__step settings-number__step--dec"
        disabled={decDisabled}
        onClick={(event) => handleStepClick(-1, event)}
        onMouseDown={(event) => event.preventDefault()}
        onPointerCancel={() => finishHold(false)}
        onPointerDown={(event) => startHold(-1, event)}
        onPointerLeave={() => finishHold(false)}
        onPointerUp={() => finishHold(true)}
        tabIndex={-1}
        type="button"
      >
        <MinusIcon aria-hidden="true" strokeWidth={2} />
      </button>

      <div
        className="settings-number__field"
        onClick={(event) => {
          if (disabled) return
          if (event.target instanceof HTMLElement && event.target.closest('button')) return
          inputRef.current?.focus()
        }}
      >
        {showClear ? (
          <button
            aria-label={clearLabel ?? `Clear ${ariaLabel}`}
            className="settings-number__clear"
            onClick={() => {
              if (onClear) onClear()
              else onValueChange('')
            }}
            onMouseDown={(event) => event.preventDefault()}
            tabIndex={0}
            title={clearLabel ?? `Reset to ${placeholder ?? 'default'}`}
            type="button"
          >
            <XIcon aria-hidden="true" strokeWidth={2} />
          </button>
        ) : null}
        <input
          aria-invalid={invalid || undefined}
          aria-label={ariaLabel}
          aria-valuemax={max}
          aria-valuemin={min}
          aria-valuenow={parsedCurrent ?? undefined}
          aria-valuetext={valueText}
          autoComplete="off"
          className="settings-number__input"
          disabled={disabled}
          id={id}
          inputMode="numeric"
          onBlur={(event) => {
            if (keyRepeatValueRef.current !== null) {
              const finalValue = keyRepeatValueRef.current
              keyRepeatValueRef.current = null
              onStepEnd?.(finalValue)
            }
            onBlur?.(event)
          }}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={handleInputKeyDown}
          onKeyUp={handleInputKeyUp}
          placeholder={placeholder}
          ref={inputRef}
          role="spinbutton"
          spellCheck={false}
          type="text"
          value={value}
        />
        {unit && !(isEmpty && placeholder) ? (
          <span className="settings-number__unit">{unit}</span>
        ) : null}
      </div>

      <button
        aria-label={`Increase ${ariaLabel}`}
        className="settings-number__step settings-number__step--inc"
        disabled={incDisabled}
        onClick={(event) => handleStepClick(1, event)}
        onMouseDown={(event) => event.preventDefault()}
        onPointerCancel={() => finishHold(false)}
        onPointerDown={(event) => startHold(1, event)}
        onPointerLeave={() => finishHold(false)}
        onPointerUp={() => finishHold(true)}
        tabIndex={-1}
        type="button"
      >
        <PlusIcon aria-hidden="true" strokeWidth={2} />
      </button>
    </div>
  )
}

interface SettingsNumberInputProps {
  'aria-label': string
  id?: string
  value: number | null
  min: number
  max: number
  step?: number
  coarseStep?: number
  unit?: string
  placeholder?: string
  nullable?: boolean
  emptyStartValue?: number
  clearLabel?: string
  disabled?: boolean
  className?: string
  onCommit: (value: number | null) => void | Promise<boolean>
}

function SettingsNumberInput({
  'aria-label': ariaLabel,
  id,
  value,
  min,
  max,
  step = 1,
  coarseStep,
  unit,
  placeholder,
  nullable = false,
  emptyStartValue,
  clearLabel,
  disabled = false,
  className,
  onCommit
}: SettingsNumberInputProps): React.JSX.Element {
  const [draft, setDraft] = React.useState<string | null>(null)
  const [pendingValue, setPendingValue] = React.useState<number | null | undefined>(undefined)
  const inFlightRef = React.useRef(0)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const effectiveValue = pendingValue !== undefined ? pendingValue : value
  const displayRaw = draft ?? (effectiveValue === null ? '' : String(effectiveValue))
  const parsed = parseIntegerDraft(displayRaw, min, max, nullable)
  const invalid = draft !== null && !parsed.valid

  const commit = React.useCallback(
    (next: number | null): void => {
      setDraft(null)
      if (next === effectiveValue) return
      inFlightRef.current += 1
      setPendingValue(next)
      void Promise.resolve(onCommit(next))
        .catch(() => undefined)
        .finally(() => {
          inFlightRef.current = Math.max(0, inFlightRef.current - 1)
          if (mountedRef.current && inFlightRef.current === 0) {
            setPendingValue(undefined)
          }
        })
    },
    [effectiveValue, onCommit]
  )

  return (
    <SettingsNumberField
      aria-label={ariaLabel}
      className={className}
      clearLabel={clearLabel}
      coarseStep={coarseStep}
      disabled={disabled}
      emptyStartValue={emptyStartValue}
      id={id}
      invalid={invalid}
      max={max}
      min={min}
      nullable={nullable}
      onBlur={() => {
        if (draft === null) return
        if (parsed.valid) {
          commit(parsed.value)
        } else {
          setDraft(null)
        }
      }}
      onClear={() => commit(null)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          if (parsed.valid) commit(parsed.value)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          setDraft(null)
        }
      }}
      onStep={(next, repeating) => {
        if (repeating) {
          setDraft(String(next))
        } else {
          commit(next)
        }
      }}
      onStepEnd={(finalValue) => commit(finalValue)}
      onValueChange={(nextRaw) => setDraft(nextRaw)}
      placeholder={placeholder}
      step={step}
      unit={unit}
      value={displayRaw}
    />
  )
}

interface SettingsRangeSliderProps {
  'aria-label': string
  'aria-valuetext'?: string
  min: number
  max: number
  step?: number
  value: number
  valueLabel: React.ReactNode
  disabled?: boolean
  className?: string
  onValueChange: (value: number) => void
}

type RangeFillStyle = React.CSSProperties & {
  '--settings-range-fill': string
}

function SettingsRangeSlider({
  'aria-label': ariaLabel,
  'aria-valuetext': ariaValueText,
  min,
  max,
  step = 1,
  value,
  valueLabel,
  disabled = false,
  className,
  onValueChange
}: SettingsRangeSliderProps): React.JSX.Element {
  const ratio = max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0
  const fillStyle: RangeFillStyle = {
    '--settings-range-fill': `${ratio}%`
  }

  return (
    <div className={joinClasses('flex max-w-full items-center gap-3', className)}>
      <input
        aria-label={ariaLabel}
        aria-valuetext={ariaValueText}
        className="settings-range min-w-0"
        disabled={disabled}
        max={max}
        min={min}
        onChange={(event) => onValueChange(event.currentTarget.valueAsNumber)}
        step={step}
        style={fillStyle}
        type="range"
        value={value}
      />
      <span className="min-w-12 shrink-0 text-right text-xs text-text-secondary tabular-nums">
        {valueLabel}
      </span>
    </div>
  )
}

export {
  type SegmentedOption,
  SettingsNumberField,
  type SettingsNumberFieldProps,
  SettingsNumberInput,
  type SettingsNumberInputProps,
  SettingsRangeSlider,
  type SettingsRangeSliderProps,
  SettingsSegmentedControl,
  type SettingsSegmentedControlProps,
  settingsEntityListClass,
  settingsRowListClass
}
