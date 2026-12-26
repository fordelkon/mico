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
import type * as React from 'react'
import './settings-controls.css'

const settingsRowListClass =
  'settings-rows flex flex-col gap-5 py-4 has-[>[data-slot=settings-advanced-footer]:first-child]:pt-0 has-[>[data-slot=settings-advanced-footer]:last-child]:pb-0 has-[>[data-slot=settings-card-alert]:first-child]:pt-0 has-[>[data-slot=settings-card-alert]:last-child]:pb-0 has-[>[data-slot=settings-card-footer]:last-child]:pb-0 [&>[data-slot=settings-advanced-footer]]:border-t [&>[data-slot=settings-advanced-footer]]:border-border-hairline'
const settingsEntityListClass = 'divide-y divide-border-hairline'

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
    <div className={cn('flex max-w-full items-center gap-3', className)}>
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
