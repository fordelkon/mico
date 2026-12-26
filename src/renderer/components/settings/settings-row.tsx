import { IconTooltipButton } from '@mico/ui'
import { RotateCcwIcon } from 'lucide-react'
import type * as React from 'react'
import type { SettingsDeepHit } from './settings-catalog'
import { SettingsHelpTip } from './settings-shell'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

const INTERACTIVE_ROW_TARGET_SELECTOR =
  'button, input, select, textarea, a, label, [role="switch"], [role="combobox"], [role="slider"], [role="button"], [role="checkbox"], [role="radio"], [role="spinbutton"], [contenteditable="true"]'

interface SettingsRowProps {
  searchHit?: SettingsDeepHit['id']
  title: string
  tooltip?: React.ReactNode
  tooltipLabel?: string
  description?: React.ReactNode
  help?: React.ReactNode
  badge?: React.ReactNode
  htmlFor?: string
  align?: 'center' | 'start'
  onReset?: () => void
  resetLabel?: string
  resetDisabled?: boolean
  className?: string
  children: React.ReactNode
}

function SettingsRow({
  searchHit,
  title,
  tooltip,
  tooltipLabel,
  description,
  help,
  badge,
  htmlFor,
  align = 'center',
  onReset,
  resetLabel = `Reset ${title} to default`,
  resetDisabled = false,
  className,
  children
}: SettingsRowProps): React.JSX.Element {
  const titleNode = htmlFor ? (
    <label
      className="cursor-pointer text-[13px] leading-snug font-medium text-text-primary"
      htmlFor={htmlFor}
    >
      {title}
    </label>
  ) : (
    <div className="text-[13px] leading-snug font-medium text-text-primary">{title}</div>
  )

  const descriptionNode = description ?? help
  const secondaryHelpNode = description && help && help !== description ? help : null

  const handleRowClick: React.MouseEventHandler<HTMLDivElement> | undefined = htmlFor
    ? (event) => {
        if (window.getSelection()?.toString()) return
        if (
          event.target instanceof Element &&
          event.target.closest(INTERACTIVE_ROW_TARGET_SELECTOR)
        )
          return

        const target = document.getElementById(htmlFor)
        if (!target) return
        const isDisabledTarget =
          ((target instanceof HTMLButtonElement ||
            target instanceof HTMLInputElement ||
            target instanceof HTMLSelectElement ||
            target instanceof HTMLTextAreaElement) &&
            target.disabled) ||
          target.getAttribute('aria-disabled') === 'true'
        if (isDisabledTarget) {
          return
        }

        const role = target.getAttribute('role')
        const isToggleControl =
          role === 'switch' ||
          role === 'checkbox' ||
          (target instanceof HTMLInputElement &&
            (target.type === 'checkbox' || target.type === 'radio'))

        if (isToggleControl) {
          target.click()
        } else {
          target.focus()
        }
      }
    : undefined

  return (
    <div
      className={joinClasses(
        'settings-row flex flex-wrap justify-between gap-x-5 gap-y-2 px-4',
        align === 'start' ? 'items-start' : 'items-center',
        htmlFor &&
          '-my-1.5 cursor-pointer py-1.5 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 has-[:focus-visible]:bg-surface-hover/60 motion-reduce:transition-none',
        className
      )}
      onClick={handleRowClick}
    >
      <div className="min-w-0 flex-[1_1_14rem] wrap-anywhere">
        <div className="flex flex-wrap items-center gap-1.5">
          {titleNode}
          {tooltip ? (
            <SettingsHelpTip content={tooltip} label={tooltipLabel ?? `About ${title}`} />
          ) : null}
          {badge}
        </div>
        {descriptionNode ? (
          <div className="mt-1 max-w-[55ch] text-[12.5px] leading-relaxed text-pretty text-text-secondary">
            {descriptionNode}
          </div>
        ) : null}
        {secondaryHelpNode ? (
          <div className="mt-1 max-w-[46ch] text-[12px] leading-[1.45] text-text-tertiary">
            {secondaryHelpNode}
          </div>
        ) : null}
      </div>
      <div
        className="flex min-w-0 max-w-full flex-wrap items-center gap-2"
        data-settings-hit={searchHit}
      >
        {onReset ? (
          <IconTooltipButton
            className="size-6 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-text-primary active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3"
            disabled={resetDisabled}
            icon={<RotateCcwIcon aria-hidden="true" />}
            ink={false}
            label={resetLabel}
            onClick={onReset}
            size="icon-xs"
            tooltip={resetLabel}
            type="button"
            variant="ghost"
          />
        ) : null}
        {children}
      </div>
    </div>
  )
}

export { SettingsRow, type SettingsRowProps }
