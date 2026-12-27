import {
  NumberField,
  type NumberFieldProps,
  NumberInput,
  type NumberInputProps,
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedOption
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'
import './settings-controls.css'

const settingsRowListClass =
  'settings-rows flex flex-col [&>[data-slot=settings-advanced-footer]]:border-t [&>[data-slot=settings-advanced-footer]]:border-border-hairline'
const settingsEntityListClass = 'divide-y divide-border-hairline'

interface SettingsRangeSliderProps {
  id?: string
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
  id,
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
    <div className={cn('flex max-w-full items-center gap-3', className)}>
      <input
        aria-label={ariaLabel}
        aria-valuetext={ariaValueText}
        className="settings-range min-w-0"
        disabled={disabled}
        id={id}
        max={max}
        min={min}
        onChange={(event) => onValueChange(event.currentTarget.valueAsNumber)}
        step={step}
        style={fillStyle}
        type="range"
        value={value}
      />
      {React.isValidElement(valueLabel) ? (
        <div className="flex shrink-0 items-center">{valueLabel}</div>
      ) : (
        <span className="min-w-12 shrink-0 text-right text-xs text-text-secondary tabular-nums">
          {valueLabel}
        </span>
      )}
    </div>
  )
}

export {
  type SegmentedOption,
  NumberField as SettingsNumberField,
  type NumberFieldProps as SettingsNumberFieldProps,
  NumberInput as SettingsNumberInput,
  type NumberInputProps as SettingsNumberInputProps,
  SettingsRangeSlider,
  type SettingsRangeSliderProps,
  SegmentedControl as SettingsSegmentedControl,
  type SegmentedControlProps as SettingsSegmentedControlProps,
  settingsEntityListClass,
  settingsRowListClass
}
