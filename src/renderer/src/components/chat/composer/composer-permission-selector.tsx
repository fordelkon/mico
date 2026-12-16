import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  IconTooltipButton
} from '@mico/ui'
import type { PermissionMode } from '@mico/coding-agent/contracts'
import { ShieldCheckIcon, ShieldIcon } from 'lucide-react'
import * as React from 'react'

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
  const [open, setOpen] = React.useState(false)
  const modeLabel = mode === 'acceptEdits' ? 'Accept edits' : 'Manual'

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconTooltipButton
          className="size-7 shrink-0"
          disabled={disabled}
          icon={
            mode === 'acceptEdits' ? (
              <ShieldCheckIcon aria-hidden="true" />
            ) : (
              <ShieldIcon aria-hidden="true" />
            )
          }
          label={`Tool permissions: ${modeLabel}`}
          // The menu opens above the trigger, so the tooltip reads
          // below it and stays hidden while the menu is open.
          tooltip={`Permissions: ${modeLabel}`}
          tooltipDisabled={open}
          tooltipSide="bottom"
          tooltipAlign="start"
          size="icon-sm"
          type="button"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={8} className="min-w-40">
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(value) => {
            if (!disabled && (value === 'default' || value === 'acceptEdits')) onChange(value)
          }}
        >
          <DropdownMenuRadioItem disabled={disabled} value="default">
            Manual
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem disabled={disabled} value="acceptEdits">
            Accept edits
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { ComposerPermissionSelector }
