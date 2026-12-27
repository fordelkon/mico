import type { SandboxNetworkPolicy } from '@mico/protocol'
import { Badge, Button, Input, Toggle } from '@mico/ui'
import { isWindowsPlatform } from '@renderer/api'
import { sandboxLabel, sandboxNetworkPolicy } from '@renderer/lib/permission-modes'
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
import { MxcGitAccess, MxcToolFolders } from './permissions-mxc-settings'
import { DetectedToolchains } from './permissions-toolchains'
import type { PolicyPatch } from './policy-page'

const SANDBOX_MODE_OPTIONS: readonly SegmentedOption<'auto' | 'none'>[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'none', label: 'Off' }
]

const WINDOWS_MODE_OPTIONS: readonly SegmentedOption<'auto' | 'mxc' | 'none'>[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'mxc', label: 'MXC' },
  { value: 'none', label: 'Off' }
]

const NETWORK_POLICY_OPTIONS: readonly SegmentedOption<SandboxNetworkPolicy>[] = [
  { value: 'deny', label: 'Deny all' },
  { value: 'allowlist-proxy', label: 'Allowlist only' },
  { value: 'unrestricted', label: 'Unrestricted' }
]

const MAX_ALLOWED_DOMAINS = 64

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
  const [newDomain, setNewDomain] = React.useState('')
  const [domainError, setDomainError] = React.useState<string>()
  const failClosedId = React.useId()
  const domainInputId = React.useId()
  const pathInputId = React.useId()
  const timeoutInputId = React.useId()

  const sandboxEnabled = sandbox.mode !== 'none'
  const requireMxc = sandbox.mode === 'mxc'
  const usesMxc = requireMxc || (sandbox.mode === 'auto' && detectedSandbox === 'mxc')
  const effectiveNetworkPolicy = sandboxNetworkPolicy(sandbox, detectedSandbox)
  const showMxc = requireMxc || detectedSandbox === 'mxc' || isWindowsPlatform()

  const changeSandbox = (delta: Partial<AgentSettings['sandbox']>): void => {
    void patch((current) => ({
      sandbox: { ...current.sandbox, ...delta }
    }))
  }

  const addAllowedDomain = (): void => {
    if (saving) return
    const trimmed = newDomain.trim().toLowerCase()
    if (!trimmed) return
    if (/[\s\0\r\n]/.test(trimmed) || trimmed.length > 253) {
      setDomainError('Enter a valid hostname or wildcard domain without spaces.')
      return
    }
    if (sandbox.allowedDomains.some((existing) => existing.toLowerCase() === trimmed)) {
      setDomainError('This domain is already allowed.')
      return
    }
    if (sandbox.allowedDomains.length >= MAX_ALLOWED_DOMAINS) {
      setDomainError(`Up to ${MAX_ALLOWED_DOMAINS} allowed domains are supported.`)
      return
    }
    setDomainError(undefined)
    setNewDomain('')
    void patch((current) => {
      if (
        current.sandbox.allowedDomains.some((existing) => existing.toLowerCase() === trimmed) ||
        current.sandbox.allowedDomains.length >= MAX_ALLOWED_DOMAINS
      ) {
        return { sandbox: current.sandbox }
      }
      return {
        sandbox: {
          ...current.sandbox,
          allowedDomains: [...current.sandbox.allowedDomains, trimmed]
        }
      }
    })
  }

  const removeAllowedDomain = (target: string): void => {
    if (saving) return
    setDomainError(undefined)
    void patch((current) => ({
      sandbox: {
        ...current.sandbox,
        allowedDomains: current.sandbox.allowedDomains.filter((item) => item !== target)
      }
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
    (sandbox.macToolBins?.length ? 1 : 0) +
    (sandboxEnabled && showMxc && sandbox.mxcToolRoots?.length ? 1 : 0) +
    (usesMxc && sandbox.mxcReadGitMetadata ? 1 : 0) +
    (sandboxEnabled && sandbox.deniedReadPaths.length > 0 ? 1 : 0) +
    (bashTimeoutSeconds !== defaultBashTimeout ? 1 : 0)

  return (
    <SettingsSectionCard
      anchorId="settings-permissions-sandbox"
      contentClassName={settingsRowListClass}
      padded={false}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>Command sandbox</span>
          {detectedSandbox && sandboxEnabled ? (
            <Badge
              ink={false}
              size="sm"
              variant={detectedSandbox === 'none' ? 'warning' : 'secondary'}
            >
              {sandboxLabel(detectedSandbox)}
            </Badge>
          ) : null}
        </span>
      }
    >
      <SettingsRow
        help={
          usesMxc
            ? 'Microsoft MXC runs cmd.exe with selected tool directories for Read-only and Workspace access. Check a tool inside the sandbox with a command like cargo --version. A failed launch blocks the command.'
            : 'Applies to Read-only and Workspace access.'
        }
        title="OS isolation"
      >
        <SettingsSegmentedControl
          aria-label="OS isolation"
          disabled={saving}
          onValueChange={(mode: BashSandboxModeSetting) =>
            changeSandbox(
              mode === 'mxc'
                ? { mode, networkPolicy: 'deny', denyNetwork: true, failClosed: true }
                : { mode }
            )
          }
          options={showMxc ? WINDOWS_MODE_OPTIONS : SANDBOX_MODE_OPTIONS}
          value={requireMxc ? 'mxc' : sandboxEnabled ? 'auto' : 'none'}
        />
      </SettingsRow>

      {sandboxEnabled ? (
        <>
          <SettingsRow
            htmlFor={failClosedId}
            title="Block commands if isolation fails"
            help={
              usesMxc
                ? requireMxc
                  ? 'Sandboxed commands require a successful MXC runtime check.'
                  : 'Block commands if Automatic cannot find a sandbox.'
                : undefined
            }
          >
            <Toggle
              aria-label="Block commands if isolation fails"
              checked={requireMxc || sandbox.failClosed}
              disabled={saving || requireMxc}
              id={failClosedId}
              ink={false}
              onCheckedChange={(failClosed) => changeSandbox({ failClosed })}
            />
          </SettingsRow>
          <SettingsRow
            help={
              usesMxc
                ? 'MXC always blocks network access for sandboxed commands.'
                : 'For sandboxed commands only.'
            }
            title="Network access"
          >
            <SettingsSegmentedControl
              aria-label="Network access"
              disabled={saving || usesMxc}
              onValueChange={(networkPolicy: SandboxNetworkPolicy) => {
                setDomainError(undefined)
                changeSandbox({ networkPolicy, denyNetwork: networkPolicy === 'deny' })
              }}
              options={NETWORK_POLICY_OPTIONS}
              value={effectiveNetworkPolicy}
            />
          </SettingsRow>
          {effectiveNetworkPolicy === 'allowlist-proxy' ? (
            <div className="space-y-2.5 px-4">
              <div className="flex items-center gap-1.5">
                <label
                  className="text-[13px] font-medium text-text-primary"
                  htmlFor={domainInputId}
                >
                  Allowed network domains
                </label>
                <SettingsHelpTip
                  content="Allow outbound proxy access only to these hostnames or wildcard domains (up to 64)."
                  label="About allowed network domains"
                />
              </div>
              {sandbox.allowedDomains.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {sandbox.allowedDomains.map((domain) => (
                    <Badge
                      className="gap-1 border-border-default bg-surface-primary font-mono text-[11px] text-text-primary"
                      ink={false}
                      key={domain}
                      size="sm"
                      variant="outline"
                    >
                      <span className="max-w-64 truncate">{domain}</span>
                      <button
                        aria-label={`Remove allowed domain ${domain}`}
                        className="ml-0.5 inline-flex cursor-pointer items-center rounded text-text-tertiary hover:text-danger focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                        disabled={saving}
                        onClick={() => removeAllowedDomain(domain)}
                        type="button"
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </button>
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-text-secondary" role="status">
                  The sandbox proxy blocks all domains until you add one.
                </p>
              )}
              <div className="flex items-center gap-2">
                <Input
                  aria-invalid={Boolean(domainError) || undefined}
                  className="h-8 flex-1 font-mono text-xs"
                  disabled={saving}
                  id={domainInputId}
                  ink={false}
                  maxLength={253}
                  onChange={(event) => {
                    setDomainError(undefined)
                    setNewDomain(event.target.value)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      addAllowedDomain()
                    }
                  }}
                  placeholder="registry.npmjs.org or *.github.com"
                  value={newDomain}
                />
                <Button
                  disabled={saving || !newDomain.trim()}
                  ink={false}
                  onClick={addAllowedDomain}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <PlusIcon aria-hidden="true" />
                  Add domain
                </Button>
              </div>
              {domainError ? (
                <p className="text-xs text-danger" role="alert">
                  {domainError}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      <SettingsAdvancedDisclosure
        revealFor={['permissions-sandbox']}
        customizedCount={sandboxAdvancedCount}
        onReset={() => {
          onPathErrorChange(undefined)
          void patch((current) => ({
            sandbox: {
              ...current.sandbox,
              deniedReadPaths: [],
              mxcToolRoots: [],
              macToolBins: [],
              mxcReadGitMetadata: false
            },
            bashTimeoutSeconds: defaultBashTimeout
          }))
        }}
        resetDisabled={saving}
        resetLabel="Reset sandbox advanced"
        title="Advanced"
      >
        {usesMxc || (sandboxEnabled && detectedSandbox === 'seatbelt') ? (
          <DetectedToolchains
            key={JSON.stringify([
              usesMxc,
              sandbox.mxcToolRoots,
              sandbox.macToolBins,
              sandbox.deniedReadPaths
            ])}
            windows={usesMxc}
            preferred={(usesMxc ? sandbox.mxcToolRoots : sandbox.macToolBins) ?? []}
            saving={saving}
            patch={patch}
          />
        ) : null}
        {sandboxEnabled && showMxc ? (
          <MxcToolFolders roots={sandbox.mxcToolRoots ?? []} saving={saving} patch={patch} />
        ) : null}
        {usesMxc ? (
          <MxcGitAccess
            enabled={sandbox.mxcReadGitMetadata === true}
            saving={saving}
            patch={patch}
          />
        ) : null}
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
