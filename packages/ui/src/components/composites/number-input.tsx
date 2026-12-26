import { NumberField } from '@mico/ui/components/composites/number-field'
import * as React from 'react'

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

interface NumberInputProps {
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
  invalidMessage?: string
  disabled?: boolean
  className?: string
  onCommit: (value: number | null) => void | Promise<boolean>
}

/** A validated integer stepper that manages draft editing and optimistic async commits. */
function NumberInput({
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
  invalidMessage,
  disabled = false,
  className,
  onCommit
}: NumberInputProps): React.JSX.Element {
  const [draft, setDraft] = React.useState<string | null>(null)
  const [pendingValue, setPendingValue] = React.useState<number | null | undefined>(undefined)
  const inFlightRef = React.useRef(0)
  const mountedRef = React.useRef(true)
  const errorId = React.useId()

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

  const field = (
    <NumberField
      aria-describedby={invalid && invalidMessage ? errorId : undefined}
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

  if (!invalidMessage) return field
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      {field}
      {invalid ? (
        <p className="max-w-40 text-xs text-danger" id={errorId} role="alert">
          {invalidMessage}
        </p>
      ) : null}
    </div>
  )
}

export { NumberInput, type NumberInputProps }
