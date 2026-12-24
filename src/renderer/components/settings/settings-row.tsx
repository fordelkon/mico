import type * as React from 'react'
import { SettingsHelpTip } from './settings-shell'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

const INTERACTIVE_ROW_TARGET_SELECTOR =
  'button, input, select, textarea, a, label, [role="switch"], [role="combobox"], [role="slider"], [role="button"], [role="checkbox"], [role="radio"], [role="spinbutton"], [contenteditable="true"]'

interface SettingsRowProps {
  title: React.ReactNode
  tooltip?: React.ReactNode
  tooltipLabel?: string
  help?: React.ReactNode
  badge?: React.ReactNode
  htmlFor?: string
  align?: 'center' | 'start'
  className?: string
  children: React.ReactNode
}

function SettingsRow({
  title,
  tooltip,
  tooltipLabel,
  help,
  badge,
  htmlFor,
  align = 'center',
  className,
  children
}: SettingsRowProps): React.JSX.Element {
  const titleNode = htmlFor ? (
    <label
      className="cursor-pointer text-[13.5px] leading-snug font-medium text-text-primary"
      htmlFor={htmlFor}
    >
      {title}
    </label>
  ) : (
    <div className="text-[13.5px] leading-snug font-medium text-text-primary">{title}</div>
  )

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
        'flex flex-wrap justify-between gap-x-5 gap-y-2 px-4 py-3',
        align === 'start' ? 'items-start' : 'items-center',
        htmlFor &&
          'cursor-pointer transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none',
        className
      )}
      onClick={handleRowClick}
    >
      <div className="min-w-0 flex-[1_1_14rem] wrap-anywhere">
        <div className="flex flex-wrap items-center gap-1.5">
          {titleNode}
          {tooltip ? <SettingsHelpTip content={tooltip} label={tooltipLabel} /> : null}
          {badge}
        </div>
        {help ? (
          <div className="mt-0.5 text-xs leading-relaxed text-text-tertiary">{help}</div>
        ) : null}
      </div>
      <div className="flex min-w-0 max-w-full shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export { SettingsRow, type SettingsRowProps }
