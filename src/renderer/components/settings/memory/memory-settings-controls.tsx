import type { MemoryTaskPhase } from '@mico/protocol'
import { Button, InputGroup, InputGroupAddon, InputGroupInput, RadioSelect, Toggle } from '@mico/ui'
import {
  MAX_RECALLED_TOPICS,
  type MemorySettings as MemoryPreferences,
  type MemoryPreviewItem
} from '@shared/ipc/schemas/memory'
import { Pin, Search } from 'lucide-react'
import * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAdvancedDisclosure, SettingsSectionCard } from '../settings-shell'
import { taskPhaseOptions, topicOptions } from './memory-constants'
import { formatProvenance } from './memory-evidence'
import { MemoryConditions } from './memory-record-card'

interface MemorySettingsControlsProps {
  settings: MemoryPreferences
  busy: boolean
  prompt: string
  taskPhase: MemoryTaskPhase
  preview: MemoryPreviewItem[] | undefined
  onConfigure: (patch: Partial<MemoryPreferences>) => void
  onPromptChange: (value: string) => void
  onTaskPhaseChange: (value: MemoryTaskPhase) => void
  onTestRecall: () => void
}

function MemorySettingsControls({
  settings,
  busy,
  prompt,
  taskPhase,
  preview,
  onConfigure,
  onPromptChange,
  onTaskPhaseChange,
  onTestRecall
}: MemorySettingsControlsProps): React.JSX.Element {
  const autoRecallId = React.useId()
  const projectMemoriesId = React.useId()
  const fileRemindersId = React.useId()

  const recallAdvancedCount =
    (settings.fileReminders !== true ? 1 : 0) + (settings.topics !== MAX_RECALLED_TOPICS ? 1 : 0)

  return (
    <>
      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        description="Applies across all workspaces. Explicit memory tools remain available."
        padded={false}
        title="Automatic recall"
      >
        <SettingsRow
          help="Automatically include relevant user preferences and rules at the start of a new turn."
          htmlFor={autoRecallId}
          searchHit="memory-recall"
          title="Include memories in new turns"
        >
          <Toggle
            aria-label="Include memories in new turns"
            checked={settings.automatic}
            disabled={busy}
            id={autoRecallId}
            ink={false}
            onCheckedChange={(automatic) => onConfigure({ automatic })}
          />
        </SettingsRow>
        {settings.automatic ? (
          <>
            <SettingsRow
              help="Include workspace-specific notes alongside your user memories."
              htmlFor={projectMemoriesId}
              title="Include project memories"
            >
              <Toggle
                aria-label="Include project memories"
                checked={settings.project}
                disabled={busy}
                id={projectMemoriesId}
                ink={false}
                onCheckedChange={(project) => onConfigure({ project })}
              />
            </SettingsRow>
            <SettingsAdvancedDisclosure
              revealFor={['memory-recall']}
              customizedCount={recallAdvancedCount}
              onReset={() => onConfigure({ fileReminders: true, topics: MAX_RECALLED_TOPICS })}
              resetDisabled={busy}
              resetLabel="Reset recall tuning"
              title="Recall tuning"
            >
              {settings.project ? (
                <SettingsRow
                  help="Surface linked memory reminders when reading or editing matching files."
                  htmlFor={fileRemindersId}
                  title="File-targeted reminders"
                >
                  <Toggle
                    aria-label="File-targeted reminders"
                    checked={settings.fileReminders}
                    disabled={busy}
                    id={fileRemindersId}
                    ink={false}
                    onCheckedChange={(fileReminders) => onConfigure({ fileReminders })}
                  />
                </SettingsRow>
              ) : null}
              <SettingsRow
                help="Pinned rules and preferences are included separately."
                title="Maximum related topics"
              >
                <RadioSelect
                  align="end"
                  aria-label="Maximum related topics"
                  disabled={busy}
                  ink={false}
                  onValueChange={(value) => onConfigure({ topics: Number(value) })}
                  options={topicOptions}
                  value={String(settings.topics)}
                />
              </SettingsRow>
            </SettingsAdvancedDisclosure>
          </>
        ) : null}
      </SettingsSectionCard>

      <SettingsSectionCard
        contentClassName="space-y-3.5"
        description="Check which memories match a sample message and task phase without changing recall counts."
        title="Test recall"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">Task phase</span>
          <SettingsSegmentedControl
            aria-label="Test recall task phase"
            disabled={busy}
            onValueChange={onTaskPhaseChange}
            options={taskPhaseOptions}
            value={taskPhase}
          />
        </div>
        <form
          className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy) onTestRecall()
          }}
        >
          <InputGroup
            className="min-w-0 flex-1 border-border-subtle bg-surface-primary shadow-none"
            ink={false}
          >
            <InputGroupAddon>
              <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Sample message"
              disabled={busy}
              maxLength={4096}
              onChange={(event) => onPromptChange(event.target.value)}
              placeholder="How do I build this project?"
              value={prompt}
            />
          </InputGroup>
          <Button
            className="h-8 shrink-0"
            disabled={busy}
            ink={false}
            size="sm"
            type="submit"
            variant="outline"
          >
            Test recall
          </Button>
        </form>
        {preview ? (
          <div className="border-t border-border-hairline pt-3" role="status">
            {preview.length === 0 ? (
              <p className="text-sm text-text-secondary">
                {settings.automatic ? 'No memories matched.' : 'Automatic recall is off.'}
              </p>
            ) : (
              <ul className="divide-y divide-border-hairline">
                {preview.map((item) => (
                  <li
                    className="flex flex-wrap items-center gap-x-2.5 gap-y-1 py-2 first:pt-0 last:pb-0"
                    key={`${item.scope}:${item.key}`}
                  >
                    {item.pinned ? (
                      <Pin aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
                    ) : null}
                    <span className="font-mono text-xs text-text-tertiary">
                      {item.scope}/{item.key}
                    </span>
                    <span className="min-w-0 flex-1 text-sm text-text-primary wrap-anywhere">
                      {item.summary}
                    </span>
                    <div className="w-full space-y-0.5 text-xs text-text-secondary">
                      <p>
                        {formatProvenance(item.sourceKind)}
                        {item.revision !== undefined && ` · Version ${item.revision}`}
                        {item.hasSource ? ' · Source recorded' : ''}
                        {item.hasEvidence ? ` · Files ${item.driftState ?? 'unchecked'}` : ''}
                        {item.verificationState
                          ? ` · Recorded status ${item.verificationState}`
                          : ''}
                        {item.taintLevel === 'untrusted_context' ? ' · Untrusted context' : ''}
                      </p>
                      <MemoryConditions record={item} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </SettingsSectionCard>
    </>
  )
}

export { MemorySettingsControls }
