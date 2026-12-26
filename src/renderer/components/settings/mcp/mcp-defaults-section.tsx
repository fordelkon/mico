import { Toggle } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import * as React from 'react'

import { SettingsNumberInput } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure } from '../settings-shell'
import { DEFAULT_MCP_POLICY } from './mcp-validation'

function GlobalMcpDefaults(): React.JSX.Element | null {
  const { value: agents, saving, patch } = usePreferences('agents')
  const timeoutId = React.useId()
  const ttlId = React.useId()
  const onlineId = React.useId()

  if (!agents) return null
  const { mcp } = agents

  const customizedCount =
    (mcp.includeOnline ? 0 : 1) +
    (mcp.defaultTimeoutSeconds !== DEFAULT_MCP_POLICY.defaultTimeoutSeconds ? 1 : 0) +
    (mcp.catalogTtlSeconds !== DEFAULT_MCP_POLICY.catalogTtlSeconds ? 1 : 0)

  return (
    <div data-settings-anchor="settings-mcp-defaults" id="settings-mcp-defaults">
      <SettingsAdvancedDisclosure
        revealFor={['mcp-defaults']}
        customizedCount={customizedCount}
        onReset={() => {
          void patch({ mcp: DEFAULT_MCP_POLICY })
        }}
        placement="standalone"
        resetDisabled={saving}
        resetLabel="Reset MCP defaults"
        title="Global MCP defaults"
      >
        <SettingsRow
          help="Turn off to browse only built-in presets without contacting the marketplace."
          htmlFor={onlineId}
          title="Include online servers"
        >
          <Toggle
            aria-label="Include online servers"
            checked={mcp.includeOnline}
            disabled={saving}
            id={onlineId}
            ink={false}
            onCheckedChange={(includeOnline) => void patch({ mcp: { ...mcp, includeOnline } })}
          />
        </SettingsRow>
        <SettingsRow
          help="Default timeout for discovery and tool calls unless overridden per server (5–120 sec)."
          htmlFor={timeoutId}
          searchHit="mcp-defaults"
          title="Default request timeout"
        >
          <SettingsNumberInput
            aria-label="Default MCP request timeout (seconds)"
            coarseStep={15}
            id={timeoutId}
            max={120}
            min={5}
            onCommit={(next) => {
              if (next === null) return undefined
              return patch((current) => ({
                mcp: { ...current.mcp, defaultTimeoutSeconds: next }
              }))
            }}
            step={5}
            unit="sec"
            value={mcp.defaultTimeoutSeconds}
          />
        </SettingsRow>
        <SettingsRow
          help="How long a verified tool list is trusted before re-checking. Leave empty to check every call."
          htmlFor={ttlId}
          title="Re-verify tool list after"
        >
          <SettingsNumberInput
            aria-label="Re-verify tool list after (seconds)"
            clearLabel="Verify tool list on every call"
            coarseStep={60}
            emptyStartValue={30}
            id={ttlId}
            max={300}
            min={1}
            nullable
            onCommit={(next) =>
              patch((current) => ({
                mcp: { ...current.mcp, catalogTtlSeconds: next ?? 0 }
              }))
            }
            placeholder="Every call"
            step={10}
            unit="sec"
            value={mcp.catalogTtlSeconds === 0 ? null : mcp.catalogTtlSeconds}
          />
        </SettingsRow>
      </SettingsAdvancedDisclosure>
    </div>
  )
}

export { GlobalMcpDefaults }
