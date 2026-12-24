import { Button } from '@mico/ui'
import { DEFAULT_TIMEOUTS, type NetworkPreferences } from '@shared/ipc/schemas/system-settings'
import { RotateCcwIcon } from 'lucide-react'
import type * as React from 'react'
import { SettingsNumberInput, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

type TimeoutKey = 'discovery' | 'firstResponse' | 'idle'

interface TimeoutFieldSpec {
  key: TimeoutKey
  title: string
  tooltip: string
  emptyStartValue: number
}

const fields: readonly TimeoutFieldSpec[] = [
  {
    key: 'discovery',
    title: 'Model discovery',
    tooltip: 'Maximum time to fetch available models and provider capabilities (1–3,600 seconds).',
    emptyStartValue: 30
  },
  {
    key: 'firstResponse',
    title: 'First response',
    tooltip:
      'Time from sending a request to receiving the first part of a reply (1–3,600 seconds).',
    emptyStartValue: 60
  },
  {
    key: 'idle',
    title: 'Stream idle',
    tooltip: 'Maximum gap between parts of a streaming reply (1–3,600 seconds).',
    emptyStartValue: 60
  }
]

function NetworkForm({
  saved,
  busy,
  save
}: {
  saved: NetworkPreferences
  busy: boolean
  save: (settings: NetworkPreferences, notice?: string) => Promise<void>
}): React.JSX.Element {
  const atDefaults =
    fields.every(({ key }) => saved[key] === DEFAULT_TIMEOUTS[key]) &&
    saved.retry.maxAttempts === DEFAULT_TIMEOUTS.retry.maxAttempts &&
    saved.retry.retryDelayMs === DEFAULT_TIMEOUTS.retry.retryDelayMs

  const retryCustomizedCount =
    (saved.retry.maxAttempts !== DEFAULT_TIMEOUTS.retry.maxAttempts ? 1 : 0) +
    (saved.retry.maxAttempts > 1 && saved.retry.retryDelayMs !== DEFAULT_TIMEOUTS.retry.retryDelayMs
      ? 1
      : 0)

  const commit = async (next: NetworkPreferences, notice?: string): Promise<boolean> => {
    await save(next, notice)
    return true
  }

  return (
    <div className="space-y-4">
      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        padded={false}
        title="Provider timeouts & retries"
        tooltip="Leave a timeout empty to use provider and system defaults. Changes apply to new requests."
      >
        {fields.map(({ key, title, tooltip, emptyStartValue }) => {
          const inputId = `network-timeout-${key}`
          const currentValue = saved[key]

          return (
            <SettingsRow htmlFor={inputId} key={key} title={title} tooltip={tooltip}>
              <SettingsNumberInput
                aria-label={`${title} in seconds`}
                clearLabel={`Reset ${title.toLowerCase()} timeout to default`}
                coarseStep={30}
                disabled={busy}
                emptyStartValue={emptyStartValue}
                id={inputId}
                max={3600}
                min={1}
                nullable
                onCommit={(next) => commit({ ...saved, [key]: next ?? 0 })}
                placeholder="Default"
                step={5}
                unit="sec"
                value={currentValue === 0 ? null : currentValue}
              />
            </SettingsRow>
          )
        })}

        <SettingsAdvancedDisclosure
          customizedCount={retryCustomizedCount}
          onReset={() => void commit({ ...saved, retry: { ...DEFAULT_TIMEOUTS.retry } })}
          resetDisabled={busy}
          resetLabel="Reset retries"
          title="Retries"
        >
          <SettingsRow
            htmlFor="network-retry-attempts"
            title="Max attempts"
            tooltip="Total attempts per model step (1–10) for transient network, timeout, and rate-limit errors. Set to 1 to disable retries."
          >
            <SettingsNumberInput
              aria-label="Max attempts"
              coarseStep={5}
              disabled={busy}
              id="network-retry-attempts"
              max={10}
              min={1}
              onCommit={(next) => {
                if (next === null) return undefined
                return commit({ ...saved, retry: { ...saved.retry, maxAttempts: next } })
              }}
              step={1}
              unit="tries"
              value={saved.retry.maxAttempts}
            />
          </SettingsRow>

          {saved.retry.maxAttempts > 1 ? (
            <SettingsRow
              htmlFor="network-retry-delay"
              title="Initial retry delay"
              tooltip="Initial wait (0–30,000 ms) before retrying transient network or rate-limit errors; subsequent retries back off exponentially."
            >
              <SettingsNumberInput
                aria-label="Initial retry delay in milliseconds"
                coarseStep={1000}
                disabled={busy}
                id="network-retry-delay"
                max={30_000}
                min={0}
                onCommit={(next) => {
                  if (next === null) return undefined
                  return commit({ ...saved, retry: { ...saved.retry, retryDelayMs: next } })
                }}
                step={100}
                unit="ms"
                value={saved.retry.retryDelayMs}
              />
            </SettingsRow>
          ) : null}
        </SettingsAdvancedDisclosure>
      </SettingsSectionCard>

      <div className="flex justify-end px-0.5">
        <Button
          disabled={busy || atDefaults}
          ink={false}
          onClick={() => void commit(DEFAULT_TIMEOUTS, 'Network defaults restored.')}
          size="sm"
          type="button"
          variant="outline"
        >
          <RotateCcwIcon />
          Restore defaults
        </Button>
      </div>
    </div>
  )
}

function NetworkSettings(): React.JSX.Element {
  const state = useSystemSettings('network')
  return (
    <SettingsPageShell title="Network">
      <SystemFeedback state={state} />
      {state.data?.kind === 'network' ? (
        <NetworkForm
          busy={state.busy}
          save={(settings, notice = '') => state.run({ action: 'save-network', settings }, notice)}
          saved={state.data.settings}
        />
      ) : null}
    </SettingsPageShell>
  )
}

export { NetworkSettings }
