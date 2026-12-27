import {
  type ApprovalMode,
  SANDBOX_MODES,
  type SandboxMode,
  type SessionExecutionModes
} from '@mico/protocol'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { useSandboxBackend } from '@renderer/hooks/use-sandbox-backend'
import {
  ACCESS_LABELS,
  approvalModeDescription,
  approvalModeLabel,
  NETWORK_LABELS,
  PRIMARY_APPROVAL_MODES,
  sandboxLabel,
  sandboxNetworkPolicy,
  sandboxNotice
} from '@renderer/lib/permission-modes'
import {
  CompassIcon,
  LockIcon,
  ShieldAlertIcon,
  ShieldIcon,
  SparklesIcon,
  ZapIcon
} from 'lucide-react'
import * as React from 'react'
import {
  EnsureComposerTooltipProvider,
  useMenuTooltipSuppression
} from './composer-tooltip-context'

type ComposerPermissionSelectorProps = {
  disabled: boolean
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
  onChange: (patch: Partial<SessionExecutionModes>) => void
}

const APPROVAL_ICONS = {
  ask: ShieldIcon,
  auto: SparklesIcon,
  turbo: ZapIcon,
  plan: CompassIcon,
  'dont-ask': LockIcon
}

function PermissionMenu({
  disabled,
  sandboxMode,
  approvalMode,
  onChange
}: ComposerPermissionSelectorProps): React.JSX.Element {
  const { value: settings } = usePreferences('agents')
  const detected = useSandboxBackend()
  const id = React.useId()

  const notice = sandboxNotice(sandboxMode, approvalMode, settings?.sandbox, detected)
  const network =
    settings && detected && !notice ? sandboxNetworkPolicy(settings.sandbox, detected) : undefined
  const modes =
    approvalMode === 'dont-ask' ? [...PRIMARY_APPROVAL_MODES, approvalMode] : PRIMARY_APPROVAL_MODES
  return (
    <>
      <DropdownMenuRadioGroup
        aria-label="Approval"
        value={approvalMode}
        onValueChange={(value) => {
          const next =
            value === 'plan' ? value : PRIMARY_APPROVAL_MODES.find((mode) => mode === value)
          if (!disabled && next) onChange({ approvalMode: next })
        }}
      >
        {modes.map((mode) => {
          const Icon = APPROVAL_ICONS[mode]
          const descriptionId = `${id}-${mode}`
          return (
            <DropdownMenuRadioItem
              aria-describedby={descriptionId}
              aria-label={approvalModeLabel(mode)}
              className="items-start gap-2.5 py-2"
              disabled={disabled || mode === 'dont-ask'}
              key={mode}
              value={mode}
            >
              <Icon
                aria-hidden="true"
                className={mode === 'auto' ? 'mt-0.5 text-brand' : 'mt-0.5 text-text-secondary'}
              />
              <span className="min-w-0">
                <span className="block font-medium">{approvalModeLabel(mode)}</span>
                <span
                  className="mt-0.5 block text-xs leading-snug text-text-secondary"
                  id={descriptionId}
                >
                  {approvalModeDescription(mode)}
                </span>
              </span>
            </DropdownMenuRadioItem>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuRadioItem disabled={disabled} value="plan" className="gap-2.5 py-1.5">
          <CompassIcon aria-hidden="true" className="text-text-secondary" />
          Plan
        </DropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="px-2 py-1 text-xs text-text-secondary">
        Access
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup
        aria-label="Access"
        className="flex gap-0.5 rounded-lg bg-surface-well p-0.5"
        value={sandboxMode}
        onValueChange={(value) => {
          const next = SANDBOX_MODES.find((mode) => mode === value)
          if (!disabled && next) onChange({ sandboxMode: next })
        }}
      >
        {SANDBOX_MODES.map((value) => (
          <DropdownMenuRadioItem
            className="flex-1 justify-center whitespace-nowrap px-1.5 py-1.5 text-xs font-medium text-text-secondary data-[state=checked]:bg-surface-primary data-[state=checked]:text-text-primary data-[state=checked]:shadow-xs focus-visible:ring-1 focus-visible:ring-ring [&_[data-slot=dropdown-menu-radio-item-indicator]]:hidden"
            disabled={disabled}
            key={value}
            value={value}
          >
            <span className={value === 'full-access' ? 'text-warning' : undefined}>
              {ACCESS_LABELS[value]}
            </span>
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      {notice ? (
        <p className="px-2 pt-2 pb-1 text-xs leading-snug text-warning" role="status">
          {notice}
        </p>
      ) : detected && network ? (
        <p
          className="flex items-center gap-1.5 px-2 pt-2 pb-1 text-xs leading-snug text-text-secondary"
          role="status"
        >
          <ShieldIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>
            {sandboxLabel(detected)} ·{' '}
            <span className={network === 'unrestricted' ? 'text-warning' : undefined}>
              {NETWORK_LABELS[network]}
            </span>
          </span>
        </p>
      ) : null}
    </>
  )
}

const ComposerPermissionSelector = React.memo(function ComposerPermissionSelector(
  props: ComposerPermissionSelectorProps
): React.JSX.Element {
  const { disabled, sandboxMode, approvalMode } = props
  const {
    menuOpen: open,
    onMenuOpenChange: handleOpenChange,
    tooltipOpen,
    onTooltipOpenChange
  } = useMenuTooltipSuppression()

  const sandboxLabel = ACCESS_LABELS[sandboxMode]
  const pairLabel = `${sandboxLabel} · ${approvalModeLabel(approvalMode)}`
  const isFullAccess = sandboxMode === 'full-access'
  const Icon = isFullAccess ? ShieldAlertIcon : APPROVAL_ICONS[approvalMode]
  const tone = isFullAccess
    ? 'border-warning/30 bg-warning-surface text-warning hover:bg-warning-surface/85 hover:text-warning'
    : approvalMode === 'auto' || approvalMode === 'turbo'
      ? 'border-border-default bg-surface-well/80 text-text-primary hover:bg-surface-hover'
      : 'border-transparent bg-transparent text-text-secondary hover:bg-surface-hover hover:text-text-primary'

  return (
    <EnsureComposerTooltipProvider>
      <DropdownMenu open={open} onOpenChange={handleOpenChange}>
        <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={`Tool permissions: ${pairLabel}`}
                data-approval-mode={approvalMode}
                data-sandbox-mode={sandboxMode}
                className={`chat-permission-selector__trigger h-7 min-w-0 shrink-0 gap-1.5 rounded-lg border px-2 text-xs font-medium data-[state=open]:bg-surface-active ${tone}`}
                disabled={disabled}
                ink={false}
                size="sm"
                type="button"
                variant="ghost"
              >
                <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="chat-permission-selector__text inline-flex min-w-0 items-baseline">
                  <span className="chat-permission-selector__scope inline-flex min-w-0 items-baseline">
                    <span className="chat-permission-selector__scope-name min-w-0">
                      {sandboxLabel}
                    </span>
                    <span className="shrink-0 whitespace-pre"> · </span>
                  </span>
                  <span className="shrink-0">{approvalModeLabel(approvalMode)}</span>
                </span>
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {open ? null : (
            <TooltipContent align="start" side="top" sideOffset={6}>
              Change permissions
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={8}
          seed="composer-permission-selector"
          className="w-80 p-1.5"
        >
          <PermissionMenu {...props} />
        </DropdownMenuContent>
      </DropdownMenu>
    </EnsureComposerTooltipProvider>
  )
})

export { ComposerPermissionSelector, type ComposerPermissionSelectorProps }
