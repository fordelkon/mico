import { Button, Field, FieldLabel, Input } from '@mico/ui'
import { MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import type * as React from 'react'

import { SettingsRangeSlider } from '../settings-controls'
import { SettingsHelpTip } from '../settings-shell'
import { parseOptionalNumber } from './model-validation'

/**
 * Stepper input styled identically to SettingsNumberField while preserving a native
 * `type="number"` input for existing numeric limit forms and accessibility expectations.
 */
function NumericStepperField({
  id,
  label,
  controlLabel,
  value,
  min,
  max,
  step,
  placeholder = 'Auto',
  unit = 'tok',
  disabled,
  onChange
}: {
  id: string
  label: string
  controlLabel?: string
  value: string
  min: number
  max: number
  step: number
  placeholder?: string
  unit?: string
  disabled?: boolean
  onChange: (next: string) => void
}): React.JSX.Element {
  const actionNoun = controlLabel ?? label
  const trimmed = value.trim()
  const numeric = trimmed ? Number(trimmed) : undefined
  const validInt = numeric !== undefined && Number.isFinite(numeric) ? Math.trunc(numeric) : null
  const decDisabled = disabled || validInt === null || validInt <= min
  const incDisabled = disabled || (validInt !== null && validInt >= max)

  const adjust = (delta: number): void => {
    const base = validInt ?? (delta > 0 ? Math.max(min, step) - step : min)
    const next = Math.min(max, Math.max(min, base + delta))
    onChange(String(next))
  }

  return (
    <div
      className="settings-number w-full"
      data-disabled={disabled ? 'true' : undefined}
      data-slot="settings-number"
    >
      <button
        aria-label={`Decrease ${actionNoun}`}
        className="settings-number__step settings-number__step--dec"
        disabled={decDisabled}
        onClick={() => adjust(-step)}
        tabIndex={-1}
        type="button"
      >
        <MinusIcon aria-hidden="true" strokeWidth={2} />
      </button>
      <div className="settings-number__field">
        {trimmed && !disabled ? (
          <button
            aria-label={`Clear ${actionNoun}`}
            className="settings-number__clear"
            onClick={() => onChange('')}
            title={`Reset ${label} to Auto`}
            type="button"
          >
            <XIcon aria-hidden="true" strokeWidth={2} />
          </button>
        ) : null}
        <input
          className="settings-number__input settings-number-bare"
          disabled={disabled}
          id={id}
          max={max}
          min={min}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          type="number"
          value={value}
        />
        {unit && trimmed ? <span className="settings-number__unit">{unit}</span> : null}
      </div>
      <button
        aria-label={`Increase ${actionNoun}`}
        className="settings-number__step settings-number__step--inc"
        disabled={incDisabled}
        onClick={() => adjust(step)}
        tabIndex={-1}
        type="button"
      >
        <PlusIcon aria-hidden="true" strokeWidth={2} />
      </button>
    </div>
  )
}

function SamplingSliderRow({
  id,
  label,
  sliderLabel,
  tooltip,
  value,
  min,
  max,
  step,
  sliderDefault,
  disabled,
  onChange,
  note
}: {
  id: string
  label: string
  sliderLabel: string
  tooltip?: string
  value: string
  min: number
  max: number
  step: number
  sliderDefault: number
  disabled?: boolean
  onChange: (next: string) => void
  note?: string
}): React.JSX.Element {
  const parsed = parseOptionalNumber(value)
  const hasValue = value.trim() !== ''
  const clampedSlider =
    parsed !== undefined && Number.isFinite(parsed)
      ? Math.min(max, Math.max(min, parsed))
      : sliderDefault

  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          {tooltip ? <SettingsHelpTip content={tooltip} label="More information" /> : null}
        </div>
        {hasValue ? (
          <Button
            className="h-5 px-1.5 text-[11px] text-text-tertiary hover:text-text-primary"
            disabled={disabled}
            ink={false}
            onClick={() => onChange('')}
            size="xs"
            title={`Reset ${label} to Auto`}
            type="button"
            variant="ghost"
          >
            Auto
          </Button>
        ) : (
          <span className="text-[11px] text-text-tertiary">Auto</span>
        )}
      </div>
      <div className="flex items-center gap-3">
        <SettingsRangeSlider
          aria-label={sliderLabel}
          aria-valuetext={hasValue ? value : 'Auto'}
          className="min-w-0 flex-1 [&_input]:w-full"
          disabled={disabled}
          max={max}
          min={min}
          onValueChange={(next) => {
            const rounded = Math.round(next * 100) / 100
            onChange(String(rounded))
          }}
          step={step}
          value={clampedSlider}
          valueLabel={
            <Input
              className="settings-number-bare h-7 w-18 px-2 text-right font-mono text-xs tabular-nums"
              disabled={disabled}
              id={id}
              ink={false}
              max={max}
              min={min}
              onChange={(event) => onChange(event.target.value)}
              placeholder="Auto"
              step="any"
              type="number"
              value={value}
            />
          }
        />
      </div>
      {note ? <p className="text-[11px] leading-relaxed text-warning">{note}</p> : null}
    </Field>
  )
}

export { NumericStepperField, SamplingSliderRow }
