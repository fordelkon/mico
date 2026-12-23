import { Badge, Button, InputGroup, InputGroupAddon, InputGroupInput, Spinner } from '@mico/ui'
import {
  DEFAULT_TIMEOUTS,
  type NetworkPreferences,
  NetworkSettingsSchema
} from '@shared/ipc/schemas/system-settings'
import { GlobeIcon, ListFilterIcon, RadioIcon, RotateCcwIcon, TimerIcon } from 'lucide-react'
import * as React from 'react'
import { settingsRowListClass } from '../settings-controls'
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
  description: string
  icon: React.ReactNode
}

const fields: readonly TimeoutFieldSpec[] = [
  {
    key: 'discovery',
    title: 'Model discovery',
    description: 'Time to fetch the model list or probe Ollama capabilities.',
    icon: <ListFilterIcon />
  },
  {
    key: 'firstResponse',
    title: 'First response',
    description: 'Time from sending a request to receiving the first part of a reply.',
    icon: <TimerIcon />
  },
  {
    key: 'idle',
    title: 'Stream idle',
    description: 'Maximum gap between parts of a streaming reply.',
    icon: <RadioIcon />
  }
]

type NetworkDraft = {
  discovery: number | string
  firstResponse: number | string
  idle: number | string
  retry: {
    maxAttempts: number | string
    retryDelayMs: number | string
  }
}

function TimeoutForm({
  saved,
  busy,
  save
}: {
  saved: NetworkPreferences
  busy: boolean
  save: (settings: NetworkPreferences) => void
}): React.JSX.Element {
  const [values, setValues] = React.useState<NetworkDraft>({
    discovery: saved.discovery,
    firstResponse: saved.firstResponse,
    idle: saved.idle,
    retry: {
      maxAttempts: saved.retry.maxAttempts,
      retryDelayMs: saved.retry.retryDelayMs
    }
  })

  const parsed = NetworkSettingsSchema.safeParse(values)
  const invalidPaths = new Set(
    parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'))
  )
  const changed =
    fields.some(({ key }) => values[key] !== saved[key]) ||
    values.retry.maxAttempts !== saved.retry.maxAttempts ||
    values.retry.retryDelayMs !== saved.retry.retryDelayMs
  const atDefaults =
    fields.every(({ key }) => values[key] === DEFAULT_TIMEOUTS[key]) &&
    values.retry.maxAttempts === DEFAULT_TIMEOUTS.retry.maxAttempts &&
    values.retry.retryDelayMs === DEFAULT_TIMEOUTS.retry.retryDelayMs
  const retryCustomizedCount =
    (values.retry.maxAttempts !== DEFAULT_TIMEOUTS.retry.maxAttempts ? 1 : 0) +
    (values.retry.retryDelayMs !== DEFAULT_TIMEOUTS.retry.retryDelayMs ? 1 : 0)

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (parsed.success && changed && !busy) save(parsed.data)
      }}
    >
      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        description="Choose 0–3,600 seconds. Zero leaves the provider and system defaults in effect."
        icon={<TimerIcon />}
        padded={false}
        title="Provider timeouts & retries"
      >
        {fields.map(({ key, title, description, icon }) => {
          const inputId = `network-timeout-${key}`
          const currentValue = values[key]
          const invalid = invalidPaths.has(key)

          return (
            <SettingsRow
              badge={
                currentValue === 0 ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Default
                  </Badge>
                ) : undefined
              }
              help={description}
              htmlFor={inputId}
              icon={icon}
              key={key}
              title={title}
            >
              <InputGroup aria-invalid={invalid || undefined} className="w-36" ink={false}>
                <InputGroupInput
                  aria-invalid={invalid || undefined}
                  aria-label={`${title} in seconds`}
                  className="text-right font-mono text-xs tabular-nums"
                  disabled={busy}
                  id={inputId}
                  max={3600}
                  min={0}
                  onChange={(event) => {
                    const raw = event.target.value
                    const nextValue =
                      raw === '' || Number.isNaN(event.target.valueAsNumber)
                        ? ''
                        : event.target.valueAsNumber
                    setValues({ ...values, [key]: nextValue })
                  }}
                  required
                  step={1}
                  type="number"
                  value={currentValue}
                />
                <InputGroupAddon
                  align="inline-end"
                  className="font-mono text-[11px] font-normal text-text-tertiary"
                >
                  sec
                </InputGroupAddon>
              </InputGroup>
            </SettingsRow>
          )
        })}

        <SettingsAdvancedDisclosure
          title="Retries"
          customizedCount={retryCustomizedCount}
          resetDisabled={busy}
          onReset={() =>
            setValues({
              ...values,
              retry: { ...DEFAULT_TIMEOUTS.retry }
            })
          }
        >
          <SettingsRow
            badge={
              values.retry.maxAttempts === 1 ? (
                <Badge ink={false} size="sm" variant="secondary">
                  No retries
                </Badge>
              ) : undefined
            }
            help="Total attempts per model step (1–10) for transient network, timeout, and rate-limit errors. Set 1 to disable automatic retries."
            htmlFor="network-retry-attempts"
            title="Max attempts"
          >
            <InputGroup
              aria-invalid={invalidPaths.has('retry.maxAttempts') || undefined}
              className="w-36"
              ink={false}
            >
              <InputGroupInput
                aria-invalid={invalidPaths.has('retry.maxAttempts') || undefined}
                aria-label="Max attempts"
                className="text-right font-mono text-xs tabular-nums"
                disabled={busy}
                id="network-retry-attempts"
                max={10}
                min={1}
                onChange={(event) => {
                  const raw = event.target.value
                  const nextValue =
                    raw === '' || Number.isNaN(event.target.valueAsNumber)
                      ? ''
                      : event.target.valueAsNumber
                  setValues({
                    ...values,
                    retry: { ...values.retry, maxAttempts: nextValue }
                  })
                }}
                required
                step={1}
                type="number"
                value={values.retry.maxAttempts}
              />
              <InputGroupAddon
                align="inline-end"
                className="font-mono text-[11px] font-normal text-text-tertiary"
              >
                tries
              </InputGroupAddon>
            </InputGroup>
          </SettingsRow>

          <SettingsRow
            help="Initial delay (0–30,000 ms) before retrying transient network or rate-limit errors; subsequent retries back off exponentially."
            htmlFor="network-retry-delay"
            title="Base retry backoff"
          >
            <InputGroup
              aria-invalid={invalidPaths.has('retry.retryDelayMs') || undefined}
              className="w-36"
              ink={false}
            >
              <InputGroupInput
                aria-invalid={invalidPaths.has('retry.retryDelayMs') || undefined}
                aria-label="Base retry backoff in milliseconds"
                className="text-right font-mono text-xs tabular-nums"
                disabled={busy || values.retry.maxAttempts === 1}
                id="network-retry-delay"
                max={30_000}
                min={0}
                onChange={(event) => {
                  const raw = event.target.value
                  const nextValue =
                    raw === '' || Number.isNaN(event.target.valueAsNumber)
                      ? ''
                      : event.target.valueAsNumber
                  setValues({
                    ...values,
                    retry: { ...values.retry, retryDelayMs: nextValue }
                  })
                }}
                required
                step={100}
                type="number"
                value={values.retry.retryDelayMs}
              />
              <InputGroupAddon
                align="inline-end"
                className="font-mono text-[11px] font-normal text-text-tertiary"
              >
                ms
              </InputGroupAddon>
            </InputGroup>
          </SettingsRow>
        </SettingsAdvancedDisclosure>
      </SettingsSectionCard>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          disabled={busy || atDefaults}
          ink={false}
          onClick={() => setValues(DEFAULT_TIMEOUTS)}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RotateCcwIcon />
          Restore defaults
        </Button>
        <Button disabled={busy || !changed || !parsed.success} ink={true} size="sm" type="submit">
          {busy ? <Spinner /> : null}
          Save changes
        </Button>
      </div>
    </form>
  )
}

function NetworkSettings(): React.JSX.Element {
  const state = useSystemSettings('network')
  return (
    <SettingsPageShell
      description="Control provider timeouts and automatic retry policy. Changes apply to new requests."
      icon={<GlobeIcon />}
      title="Network"
    >
      <SystemFeedback state={state} />
      {state.data?.kind === 'network' ? (
        <TimeoutForm
          busy={state.busy}
          key={`${state.data.settings.discovery}-${state.data.settings.firstResponse}-${state.data.settings.idle}-${state.data.settings.retry.maxAttempts}-${state.data.settings.retry.retryDelayMs}`}
          save={(settings) =>
            void state.run({ action: 'save-network', settings }, 'Network settings saved.')
          }
          saved={state.data.settings}
        />
      ) : null}
    </SettingsPageShell>
  )
}

export { NetworkSettings }
