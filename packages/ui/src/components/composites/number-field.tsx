import { cn } from '@mico/ui/lib/utils'
import { MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

const HOLD_INITIAL_DELAY_MS = 400
const HOLD_REPEAT_INTERVAL_MS = 65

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

interface NumberFieldProps {
  'aria-label': string
  'aria-describedby'?: string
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

/** A raw string numeric spinbutton field with hold-to-repeat steppers and optional clear action. */
function NumberField({
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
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
}: NumberFieldProps): React.JSX.Element {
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
      className={cn('ui-number w-40', className)}
      data-disabled={disabled ? 'true' : undefined}
      data-invalid={invalid ? 'true' : undefined}
      data-slot="number-field"
    >
      <button
        aria-label={`Decrease ${ariaLabel}`}
        className="ui-number__step ui-number__step--dec"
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
        className="ui-number__field"
        onClick={(event) => {
          if (disabled) return
          if (event.target instanceof HTMLElement && event.target.closest('button')) return
          inputRef.current?.focus()
        }}
      >
        {showClear ? (
          <button
            aria-label={clearLabel ?? `Clear ${ariaLabel}`}
            className="ui-number__clear"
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
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          aria-label={ariaLabel}
          aria-valuemax={max}
          aria-valuemin={min}
          aria-valuenow={parsedCurrent ?? undefined}
          aria-valuetext={valueText}
          autoComplete="off"
          className="ui-number__input"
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
        {unit && !(isEmpty && placeholder) ? <span className="ui-number__unit">{unit}</span> : null}
      </div>

      <button
        aria-label={`Increase ${ariaLabel}`}
        className="ui-number__step ui-number__step--inc"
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

export { NumberField, type NumberFieldProps }
