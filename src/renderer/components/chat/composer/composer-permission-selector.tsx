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
import { ShieldIcon, ZapIcon } from 'lucide-react'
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
  const modeLabel = isAcceptEdits ? 'Auto-edit' : 'Ask'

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
                    ? 'chat-permission-selector__trigger h-7 shrink-0 gap-1.5 rounded-full border border-warning/25 bg-warning-surface px-2.5 text-xs font-medium text-warning hover:bg-warning-surface/85 hover:text-warning'
                    : 'chat-permission-selector__trigger h-7 shrink-0 gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'
                }
                disabled={disabled}
                ink={false}
                size="sm"
                type="button"
                variant="ghost"
              >
                {isAcceptEdits ? (
                  <ZapIcon aria-hidden="true" className="size-3.5 shrink-0" />
                ) : (
                  <ShieldIcon aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                <span className="chat-composer-footer__label">{modeLabel}</span>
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
              Ask
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="acceptEdits">
              <ZapIcon aria-hidden="true" className="text-warning" />
              Auto-edit
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </EnsureComposerTooltipProvider>
  )
}

export { ComposerPermissionSelector }
