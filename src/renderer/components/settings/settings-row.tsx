import type * as React from 'react'

function joinClasses(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

interface SettingsRowProps {
  title: React.ReactNode
  help?: React.ReactNode
  icon?: React.ReactNode
  badge?: React.ReactNode
  htmlFor?: string
  align?: 'center' | 'start'
  className?: string
  children: React.ReactNode
}

function SettingsRow({
  title,
  help,
  icon,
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

  return (
    <div
      className={joinClasses(
        'flex flex-wrap justify-between gap-x-5 gap-y-2 px-4 py-3',
        align === 'start' ? 'items-start' : 'items-center',
        className
      )}
    >
      <div className="flex min-w-0 flex-[1_1_14rem] items-start gap-3">
        {icon ? (
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border-hairline bg-surface-well text-text-secondary [&_svg]:size-3.5"
          >
            {icon}
          </span>
        ) : null}
        <div className="min-w-0 flex-1 wrap-anywhere">
          <div className="flex flex-wrap items-center gap-2">
            {titleNode}
            {badge}
          </div>
          {help ? (
            <div className="mt-0.5 text-xs leading-relaxed text-text-tertiary">{help}</div>
          ) : null}
        </div>
      </div>
      <div className="flex min-w-0 max-w-full shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export { SettingsRow, type SettingsRowProps }
