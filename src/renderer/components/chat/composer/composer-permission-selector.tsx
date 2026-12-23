import type { PermissionMode } from '@mico/coding-agent/contracts'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { ShieldCheckIcon, ShieldIcon } from 'lucide-react'
import * as React from 'react'

import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type ComposerPermissionSelectorProps = {
  disabled: boolean
  mode: PermissionMode
  onChange: (mode: PermissionMode) => void
}

function ComposerPermissionSelector({
  disabled,
  mode,
  onChange
}: ComposerPermissionSelectorProps): React.JSX.Element {
  const {
    menuOpen: open,
    onMenuOpenChange: handleOpenChange,
    tooltipOpen,
    onTooltipOpenChange
  } = useMenuTooltipSuppression()
  const isAcceptEdits = mode === 'acceptEdits'
  const modeLabel = isAcceptEdits ? 'Accept edits' : 'Manual'

  return (
    <EnsureComposerTooltipProvider>
      <DropdownMenu open={open} onOpenChange={handleOpenChange}>
        <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={`Tool permissions: ${modeLabel}`}
                data-permission-mode={mode}
                className={
                  isAcceptEdits
                    ? 'relative size-7 shrink-0 rounded-lg border-0 bg-warning-surface text-warning transition-colors duration-150 hover:bg-warning-surface/85 hover:text-warning'
                    : 'relative size-7 shrink-0 rounded-lg border-0 bg-transparent text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'
                }
                disabled={disabled}
                ink={false}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                {isAcceptEdits ? (
                  <>
                    <ShieldCheckIcon aria-hidden="true" />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-warning"
                    />
                  </>
                ) : (
                  <ShieldIcon aria-hidden="true" />
                )}
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {/* Hide the tooltip while the menu is open so floating layers never stack. */}
          {open ? null : (
            <TooltipContent align="start" side="top">
              Permissions: {modeLabel}
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={8}
          seed="composer-permission-selector"
          className="min-w-44 p-1.5"
        >
          <DropdownMenuRadioGroup
            value={mode}
            onValueChange={(value) => {
              if (!disabled && (value === 'default' || value === 'acceptEdits')) onChange(value)
            }}
          >
            <DropdownMenuRadioItem disabled={disabled} value="default">
              <ShieldIcon aria-hidden="true" className="text-text-secondary" />
              Manual
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="acceptEdits">
              <ShieldCheckIcon aria-hidden="true" className="text-warning" />
              Accept edits
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </EnsureComposerTooltipProvider>
  )
}

export { ComposerPermissionSelector }
