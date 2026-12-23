import { Button } from '@mico/ui'
import * as React from 'react'
import './settings-controls.css'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

const settingsRowListClass = 'divide-y divide-border-hairline'

interface SegmentedOption<T extends string> {
  value: T
  label: React.ReactNode
  icon?: React.ReactNode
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
  return (
    <div
      aria-label={ariaLabel}
      className={joinClasses(
        'inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border-hairline bg-surface-well-strong p-0.5',
        disabled && 'opacity-60',
        className
      )}
      role="group"
    >
      {options.map((option) => {
        const selected = option.value === value
        return (
          <Button
            aria-pressed={selected}
            className={joinClasses(
              'h-7 gap-1.5 rounded-[6px] px-2.5 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-ll-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100',
              selected
                ? 'bg-surface-primary text-text-primary shadow-xs hover:bg-surface-primary'
                : 'bg-transparent text-text-secondary hover:bg-surface-hover hover:text-text-primary'
            )}
            disabled={disabled || option.disabled}
            ink={false}
            key={option.value}
            onClick={() => {
              if (!selected) onValueChange(option.value)
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {option.icon ? (
              <span aria-hidden="true" className="[&_svg]:size-3.5">
                {option.icon}
              </span>
            ) : null}
            <span>{option.label}</span>
          </Button>
        )
      })}
    </div>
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
      <span className="min-w-14 shrink-0 rounded-md border border-border-hairline bg-surface-well px-2 py-1 text-center font-mono text-[11px] font-medium text-text-primary tabular-nums">
        {valueLabel}
      </span>
    </div>
  )
}

interface MetricTileProps {
  label: string
  value: React.ReactNode
  caption?: string
  icon?: React.ReactNode
  tone?: 'default' | 'brand' | 'success' | 'warning' | 'danger'
}

const toneIconClasses = {
  default: 'bg-surface-well-strong text-text-secondary',
  brand: 'bg-brand-surface text-brand',
  success: 'bg-success-surface text-success',
  warning: 'bg-warning-surface text-warning',
  danger: 'bg-danger-surface text-danger'
} as const satisfies Record<NonNullable<MetricTileProps['tone']>, string>

function MetricTile({
  label,
  value,
  caption,
  icon,
  tone = 'default'
}: MetricTileProps): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border-hairline bg-surface-well p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium text-text-tertiary">{label}</span>
        {icon ? (
          <span
            aria-hidden="true"
            className={joinClasses(
              'flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5',
              toneIconClasses[tone]
            )}
          >
            {icon}
          </span>
        ) : null}
      </div>
      <div className="min-w-0">
        <div className="font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary wrap-anywhere tabular-nums">
          {value}
        </div>
        {caption ? <p className="mt-1 truncate text-[11px] text-text-tertiary">{caption}</p> : null}
      </div>
    </div>
  )
}

interface SegmentedBarItem {
  id: string
  label: string
  value: number
  colorVar: string
  formattedValue?: string
}

const MIN_SEGMENT_PCT = 1.5

function computeSegmentWidths(values: readonly number[], denominator: number): number[] {
  if (values.length === 0 || denominator <= 0) return []

  const raw = values.map((value) => (Math.max(0, value) / denominator) * 100)
  const rawSum = raw.reduce((acc, pct) => acc + pct, 0)
  if (rawSum <= 0) return values.map(() => 0)

  const normalizedRaw = rawSum > 100 ? raw.map((pct) => (pct / rawSum) * 100) : raw
  const targetTotal = Math.min(100, rawSum)
  const clamped = normalizedRaw.map((pct) => Math.max(MIN_SEGMENT_PCT, pct))
  const clampedSum = clamped.reduce((acc, pct) => acc + pct, 0)

  if (values.length * MIN_SEGMENT_PCT <= targetTotal) {
    const excess = clampedSum - targetTotal
    if (excess <= 0) return clamped

    const slack = clampedSum - values.length * MIN_SEGMENT_PCT
    const ratio = slack > 0 ? Math.min(1, excess / slack) : 0
    return clamped.map((pct) =>
      pct > MIN_SEGMENT_PCT ? pct - (pct - MIN_SEGMENT_PCT) * ratio : pct
    )
  }

  if (clampedSum <= 100) return clamped
  return clamped.map((pct) => (pct / clampedSum) * 100)
}

function SegmentedBar({
  items,
  total,
  'aria-label': ariaLabel
}: {
  items: readonly SegmentedBarItem[]
  total?: number
  'aria-label': string
}): React.JSX.Element {
  const sum = items.reduce((acc, item) => acc + Math.max(0, item.value), 0)
  const denominator = Math.max(1, total ?? sum)
  const visible = items.filter((item) => item.value > 0)
  const widths = computeSegmentWidths(
    visible.map((item) => item.value),
    denominator
  )

  return (
    <div className="space-y-2.5">
      <div
        aria-label={ariaLabel}
        className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-well-strong"
        role="img"
      >
        {visible.map((item, index) => {
          const pct = widths[index] ?? 0
          return (
            <span
              className="h-full transition-[width] duration-200 ease-ll-out first:rounded-l-full last:rounded-r-full motion-reduce:transition-none"
              key={item.id}
              style={{ width: `${pct}%`, backgroundColor: item.colorVar }}
              title={`${item.label}: ${item.formattedValue ?? item.value.toLocaleString()}`}
            />
          )
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-text-secondary">
        {items.map((item) => (
          <span className="inline-flex items-center gap-1.5" key={item.id}>
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: item.colorVar }}
            />
            <span className="text-text-secondary">{item.label}</span>
            <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
              {item.formattedValue ?? item.value.toLocaleString()}
            </span>
          </span>
        ))}
      </div>
    </div>
  )
}

export {
  MetricTile,
  SegmentedBar,
  SettingsRangeSlider,
  SettingsSegmentedControl,
  settingsRowListClass,
  type MetricTileProps,
  type SegmentedBarItem,
  type SegmentedOption,
  type SettingsRangeSliderProps,
  type SettingsSegmentedControlProps
}
