import {
  type ApprovalMode,
  type SandboxMode,
  type SessionExecutionModes,
  toLegacyPermissionMode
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
import {
  CompassIcon,
  FolderLockIcon,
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

const SANDBOX_LABELS = {
  'workspace-write': 'Workspace',
  'read-only': 'Read-only',
  'full-access': 'Full'
} as const satisfies Readonly<Record<SandboxMode, string>>

const APPROVAL_LABELS = {
  ask: 'Ask',
  'accept-edits': 'Auto-edit',
  auto: 'Auto',
  plan: 'Plan',
  'dont-ask': 'Deny'
} as const satisfies Readonly<Record<ApprovalMode, string>>

function isSelectableSandboxMode(value: string): value is SandboxMode {
  return value === 'workspace-write' || value === 'read-only' || value === 'full-access'
}

function isSelectableApprovalMode(value: string): value is ApprovalMode {
  return value === 'ask' || value === 'accept-edits' || value === 'auto' || value === 'plan'
}

function TriggerIcon({
  sandboxMode,
  approvalMode
}: {
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
}): React.JSX.Element {
  if (sandboxMode === 'full-access') {
    return <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
  }
  if (approvalMode === 'auto') {
    return <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0" />
  }
  if (approvalMode === 'accept-edits') {
    return <ZapIcon aria-hidden="true" className="size-3.5 shrink-0" />
  }
  if (approvalMode === 'plan') {
    return <CompassIcon aria-hidden="true" className="size-3.5 shrink-0" />
  }
  if (sandboxMode === 'read-only') {
    return <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
  }
  return <ShieldIcon aria-hidden="true" className="size-3.5 shrink-0" />
}

function ComposerPermissionSelector({
  disabled,
  sandboxMode,
  approvalMode,
  onChange
}: ComposerPermissionSelectorProps): React.JSX.Element {
  const {
    menuOpen: open,
    onMenuOpenChange: handleOpenChange,
    tooltipOpen,
    onTooltipOpenChange
  } = useMenuTooltipSuppression()

  const sandboxLabel = SANDBOX_LABELS[sandboxMode]
  const approvalLabel = APPROVAL_LABELS[approvalMode]
  const pairLabel = `${sandboxLabel} · ${approvalLabel}`
  const isFullAccess = sandboxMode === 'full-access'
  const isElevatedApproval = approvalMode === 'accept-edits' || approvalMode === 'auto'
  const legacyPermissionMode = toLegacyPermissionMode({ sandboxMode, approvalMode })

  const triggerClassName = isFullAccess
    ? 'chat-permission-selector__trigger h-7 shrink-0 gap-1.5 rounded-full border border-warning/30 bg-warning-surface px-2.5 text-xs font-medium text-warning hover:bg-warning-surface/85 hover:text-warning'
    : isElevatedApproval
      ? 'chat-permission-selector__trigger h-7 shrink-0 gap-1.5 rounded-full border border-border-default bg-surface-well/80 px-2.5 text-xs font-medium text-text-primary hover:bg-surface-hover'
      : 'chat-permission-selector__trigger h-7 shrink-0 gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary'

  return (
    <EnsureComposerTooltipProvider>
      <DropdownMenu open={open} onOpenChange={handleOpenChange}>
        <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
          <DropdownMenuTrigger asChild>
            <TooltipTrigger asChild>
              <Button
                aria-label={`Tool permissions: ${pairLabel}`}
                data-approval-mode={approvalMode}
                data-permission-mode={legacyPermissionMode}
                data-sandbox-mode={sandboxMode}
                className={triggerClassName}
                disabled={disabled}
                ink={false}
                size="sm"
                type="button"
                variant="ghost"
              >
                <TriggerIcon approvalMode={approvalMode} sandboxMode={sandboxMode} />
                <span className="chat-composer-footer__label">{pairLabel}</span>
              </Button>
            </TooltipTrigger>
          </DropdownMenuTrigger>
          {/* Hide the tooltip while the menu is open so floating layers never stack. */}
          {open ? null : (
            <TooltipContent align="start" side="top">
              Containment: {sandboxLabel} · Approval: {approvalLabel}
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={8}
          seed="composer-permission-selector"
          className="min-w-52 p-1.5"
        >
          <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium tracking-wide text-text-tertiary uppercase">
            Containment
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            aria-label="Containment"
            value={sandboxMode}
            onValueChange={(value) => {
              if (!disabled && isSelectableSandboxMode(value)) {
                onChange({ sandboxMode: value })
              }
            }}
          >
            <DropdownMenuRadioItem disabled={disabled} value="workspace-write">
              <FolderLockIcon aria-hidden="true" className="text-text-secondary" />
              Workspace
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="read-only">
              <LockIcon aria-hidden="true" className="text-text-secondary" />
              Read-only
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              className="text-warning focus:text-warning"
              disabled={disabled}
              value="full-access"
            >
              <ShieldAlertIcon aria-hidden="true" className="text-warning" />
              Full
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>

          <DropdownMenuSeparator />

          <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium tracking-wide text-text-tertiary uppercase">
            Approval
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            aria-label="Approval"
            value={approvalMode}
            onValueChange={(value) => {
              if (!disabled && isSelectableApprovalMode(value)) {
                onChange({ approvalMode: value })
              }
            }}
          >
            <DropdownMenuRadioItem disabled={disabled} value="ask">
              <ShieldIcon aria-hidden="true" className="text-text-secondary" />
              Ask
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="accept-edits">
              <ZapIcon aria-hidden="true" className="text-warning" />
              Auto-edit
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="auto">
              <SparklesIcon aria-hidden="true" className="text-brand" />
              Auto
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem disabled={disabled} value="plan">
              <CompassIcon aria-hidden="true" className="text-text-secondary" />
              Plan
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>

          {isFullAccess && approvalMode === 'auto' ? (
            <>
              <DropdownMenuSeparator />
              <p className="px-2 py-1 text-[11px] leading-snug text-warning">
                Auto requires sandbox containment and falls back to Ask under Full access.
              </p>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </EnsureComposerTooltipProvider>
  )
}

export { ComposerPermissionSelector, type ComposerPermissionSelectorProps }
