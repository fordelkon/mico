import { Badge, Button, Input, Toggle } from '@mico/ui'
import type { AgentSettings, BashSandboxModeSetting } from '@shared/ipc/schemas/agent-settings'
import type { BashSandboxStatus } from '@shared/ipc/schemas/system-settings'
import { PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import {
  type SegmentedOption,
  SettingsNumberInput,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsHelpTip, SettingsSectionCard } from '../settings-shell'
import type { PolicyPatch } from './policy-page'

const SANDBOX_MODE_OPTIONS: readonly SegmentedOption<'auto' | 'none'>[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'none', label: 'Off' }
]

function formatSandboxEngine(status: BashSandboxStatus): string {
  switch (status) {
    case 'seatbelt':
      return 'macOS Seatbelt'
    case 'bwrap':
      return 'Linux bubblewrap'
    case 'none':
      return 'Unavailable'
  }
}

interface ExecutionSandboxSectionProps {
  sandbox: AgentSettings['sandbox']
  bashTimeoutSeconds: number
  defaultBashTimeout: number
  detectedSandbox: BashSandboxStatus | undefined
  saving: boolean
  pathError: string | undefined
  onPathErrorChange: (error: string | undefined) => void
  patch: PolicyPatch
}

function ExecutionSandboxSection({
  sandbox,
  bashTimeoutSeconds,
  defaultBashTimeout,
  detectedSandbox,
  saving,
  pathError,
  onPathErrorChange,
  patch
}: ExecutionSandboxSectionProps): React.JSX.Element {
  const [newPath, setNewPath] = React.useState('')
  const failClosedId = React.useId()
  const denyNetworkId = React.useId()
  const pathInputId = React.useId()
  const timeoutInputId = React.useId()

  const sandboxEnabled = sandbox.mode !== 'none'

  const changeSandbox = (delta: Partial<AgentSettings['sandbox']>): void => {
    void patch((current) => ({
      sandbox: { ...current.sandbox, ...delta }
    }))
  }

  const addDeniedPath = (): void => {
    if (saving) return
    const trimmed = newPath.trim()
    if (!trimmed) return
    if (/[\0\r\n]/.test(trimmed) || trimmed.length > 512) {
      onPathErrorChange('Enter a valid file or directory path without control characters.')
      return
    }
    if (sandbox.deniedReadPaths.includes(trimmed)) {
      onPathErrorChange('This path is already listed.')
      return
    }
    if (sandbox.deniedReadPaths.length >= 64) {
      onPathErrorChange('Up to 64 custom blocked paths are supported.')
      return
    }
    onPathErrorChange(undefined)
    setNewPath('')
    void patch((current) => {
      if (
        current.sandbox.deniedReadPaths.includes(trimmed) ||
        current.sandbox.deniedReadPaths.length >= 64
      ) {
        return { sandbox: current.sandbox }
      }
      return {
        sandbox: {
          ...current.sandbox,
          deniedReadPaths: [...current.sandbox.deniedReadPaths, trimmed]
        }
      }
    })
  }

  const removeDeniedPath = (target: string): void => {
    if (saving) return
    void patch((current) => ({
      sandbox: {
        ...current.sandbox,
        deniedReadPaths: current.sandbox.deniedReadPaths.filter((item) => item !== target)
      }
    }))
  }

  const sandboxAdvancedCount =
    (sandboxEnabled && sandbox.deniedReadPaths.length > 0 ? 1 : 0) +
    (bashTimeoutSeconds !== defaultBashTimeout ? 1 : 0)

  return (
    <SettingsSectionCard
      anchorId="settings-permissions-sandbox"
      contentClassName={settingsRowListClass}
      padded={false}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>Execution sandbox</span>
          {detectedSandbox ? (
            <Badge
              ink={false}
              size="sm"
              variant={detectedSandbox === 'none' ? 'warning' : 'secondary'}
            >
              {formatSandboxEngine(detectedSandbox)}
            </Badge>
          ) : null}
        </span>
      }
    >
      <SettingsRow
        help="Uses the built-in operating system sandbox to isolate shell commands."
        title="OS command sandbox"
      >
        <SettingsSegmentedControl
          aria-label="OS command sandbox"
          disabled={saving}
          onValueChange={(mode: BashSandboxModeSetting) => changeSandbox({ mode })}
          options={SANDBOX_MODE_OPTIONS}
          value={sandboxEnabled ? 'auto' : 'none'}
        />
      </SettingsRow>

      {sandboxEnabled ? (
        <>
          <SettingsRow
            help="Refuse to run shell commands if the operating system sandbox cannot start."
            htmlFor={failClosedId}
            title="Block shell commands when sandbox is unavailable"
          >
            <Toggle
              aria-label="Block shell commands when sandbox is unavailable"
              checked={sandbox.failClosed}
              disabled={saving}
              id={failClosedId}
              ink={false}
              onCheckedChange={(failClosed) => changeSandbox({ failClosed })}
            />
          </SettingsRow>
          <SettingsRow
            help="Deny outbound network access for sandboxed shell commands."
            htmlFor={denyNetworkId}
            title="Block network in sandbox"
          >
            <Toggle
              aria-label="Block network in sandbox"
              checked={sandbox.denyNetwork}
              disabled={saving}
              id={denyNetworkId}
              ink={false}
              onCheckedChange={(denyNetwork) => changeSandbox({ denyNetwork })}
            />
          </SettingsRow>
        </>
      ) : null}

      <SettingsAdvancedDisclosure
        customizedCount={sandboxAdvancedCount}
        onReset={() => {
          onPathErrorChange(undefined)
          void patch((current) => ({
            sandbox: { ...current.sandbox, deniedReadPaths: [] },
            bashTimeoutSeconds: defaultBashTimeout
          }))
        }}
        resetDisabled={saving}
        resetLabel="Reset sandbox advanced"
        title="Advanced"
      >
        {sandboxEnabled ? (
          <div className="space-y-2.5 px-4">
            <div className="flex items-center gap-1.5">
              <label className="text-[13px] font-medium text-text-primary" htmlFor={pathInputId}>
                Blocked read paths
              </label>
              <SettingsHelpTip
                content="Mico app data is always protected. Add extra paths to block inside the sandbox."
                label="About blocked read paths"
              />
            </div>
            {sandbox.deniedReadPaths.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {sandbox.deniedReadPaths.map((customPath) => (
                  <Badge
                    className="gap-1 border-border-default bg-surface-primary font-mono text-[11px] text-text-primary"
                    ink={false}
                    key={customPath}
                    size="sm"
                    variant="outline"
                  >
                    <span className="max-w-64 truncate">{customPath}</span>
                    <button
                      aria-label={`Remove blocked path ${customPath}`}
                      className="ml-0.5 inline-flex cursor-pointer items-center rounded text-text-tertiary hover:text-danger focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                      disabled={saving}
                      onClick={() => removeDeniedPath(customPath)}
                      type="button"
                    >
                      <XIcon aria-hidden="true" className="size-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-2">
              <Input
                aria-invalid={Boolean(pathError) || undefined}
                className="h-8 flex-1 font-mono text-xs"
                disabled={saving}
                id={pathInputId}
                ink={false}
                maxLength={512}
                onChange={(event) => {
                  onPathErrorChange(undefined)
                  setNewPath(event.target.value)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addDeniedPath()
                  }
                }}
                placeholder="~/.ssh or /path/to/secrets"
                value={newPath}
              />
              <Button
                disabled={saving || !newPath.trim()}
                ink={false}
                onClick={addDeniedPath}
                size="sm"
                type="button"
                variant="outline"
              >
                <PlusIcon aria-hidden="true" />
                Add path
              </Button>
            </div>
            {pathError ? (
              <p className="text-xs text-danger" role="alert">
                {pathError}
              </p>
            ) : null}
          </div>
        ) : null}

        <SettingsRow
          help="Default timeout when a command does not set its own (5–600 seconds)."
          htmlFor={timeoutInputId}
          title="Default shell timeout"
        >
          <SettingsNumberInput
            aria-label="Default shell timeout (seconds)"
            coarseStep={30}
            disabled={saving}
            id={timeoutInputId}
            max={600}
            min={5}
            onCommit={(next) => {
              if (next !== null) return patch({ bashTimeoutSeconds: next })
              return undefined
            }}
            step={5}
            unit="sec"
            value={bashTimeoutSeconds}
          />
        </SettingsRow>
      </SettingsAdvancedDisclosure>
    </SettingsSectionCard>
  )
}

export { ExecutionSandboxSection }
