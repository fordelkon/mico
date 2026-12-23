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
import { SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

interface TimeoutFieldSpec {
  key: keyof NetworkPreferences
  title: string
  description: string
  icon: React.ReactNode
}

const fields: readonly TimeoutFieldSpec[] = [
  {
    key: 'discovery',
    title: 'Model discovery',
    description: 'Time to fetch the model list from a provider.',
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

function TimeoutForm({
  saved,
  busy,
  save
}: {
  saved: NetworkPreferences
  busy: boolean
  save: (settings: NetworkPreferences) => void
}): React.JSX.Element {
  const [values, setValues] =
    React.useState<Record<keyof NetworkPreferences, number | string>>(saved)

  const parsed = NetworkSettingsSchema.safeParse(values)
  const invalidKeys = new Set(
    parsed.success ? [] : parsed.error.issues.map((issue) => String(issue.path[0]))
  )
  const changed = fields.some(({ key }) => values[key] !== saved[key])
  const atDefaults = fields.every(({ key }) => values[key] === DEFAULT_TIMEOUTS[key])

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
        title="Provider timeouts"
      >
        {fields.map(({ key, title, description, icon }) => {
          const inputId = `network-timeout-${key}`
          const currentValue = values[key]
          const invalid = invalidKeys.has(key)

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
      description="Control how long Mico waits for providers. Changes apply to new requests."
      icon={<GlobeIcon />}
      title="Network"
    >
      <SystemFeedback state={state} />
      {state.data?.kind === 'network' ? (
        <TimeoutForm
          busy={state.busy}
          key={`${state.data.settings.discovery}-${state.data.settings.firstResponse}-${state.data.settings.idle}`}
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
