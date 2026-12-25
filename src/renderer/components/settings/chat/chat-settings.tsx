import { Button, RadioSelect, Toggle } from '@mico/ui'
import type * as React from 'react'

import { defaultChat, useReadingEditor } from '../appearances/reading-preferences'
import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { ContextSettings } from './context-settings'
import { NewChatSettings } from './new-chat-settings'
import { SpeechSettings } from './speech'
import { ToolSettings } from './tool-settings'

function ChatSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const shortcut = window.api?.windowControls?.platform === 'darwin' ? '⌘ Enter' : 'Ctrl + Enter'

  const composerCustomized =
    preferences.sendKey !== defaultChat.sendKey || preferences.followUp !== defaultChat.followUp

  const activityCustomizedCount =
    (preferences.reasoning !== defaultChat.reasoning ? 1 : 0) +
    (preferences.tools !== defaultChat.tools ? 1 : 0) +
    (preferences.foldTimeline !== defaultChat.foldTimeline ? 1 : 0)

  const responsesCustomized =
    preferences.markdown !== defaultChat.markdown || activityCustomizedCount > 0

  const speechCustomized =
    preferences.readAloud !== defaultChat.readAloud ||
    preferences.voice !== defaultChat.voice ||
    preferences.rate !== defaultChat.rate

  return (
    <SettingsPageShell
      description="Set default models, context budgets, tool access, and composer shortcuts."
      title="Chat"
    >
      {error ? <SettingsAlert>{error}</SettingsAlert> : null}
      <NewChatSettings />
      <ContextSettings />
      <ToolSettings />

      <SettingsSectionCard
        action={
          composerCustomized ? (
            <Button
              ink={false}
              onClick={() => save({ sendKey: defaultChat.sendKey, followUp: defaultChat.followUp })}
              size="sm"
              type="button"
              variant="ghost"
            >
              Reset defaults
            </Button>
          ) : undefined
        }
        contentClassName={settingsRowListClass}
        padded={false}
        title="Composer"
      >
        <SettingsRow help="Shift + Enter always starts a new line." title="Send message">
          <SettingsSegmentedControl
            aria-label="Send message shortcut"
            onValueChange={(sendKey) => save({ sendKey })}
            options={[
              { value: 'enter', label: 'Enter' },
              { value: 'modified', label: shortcut }
            ]}
            value={preferences.sendKey}
          />
        </SettingsRow>

        <SettingsRow
          help={
            preferences.followUp === 'queue'
              ? `${shortcut} queues your message for the next turn.`
              : `${shortcut} sends a correction to the current reply.`
          }
          title="Follow-up while replying"
        >
          <SettingsSegmentedControl
            aria-label="Follow-up while replying"
            onValueChange={(followUp) => save({ followUp })}
            options={[
              { value: 'queue', label: 'Queue' },
              { value: 'steer', label: 'Steer' }
            ]}
            value={preferences.followUp}
          />
        </SettingsRow>
      </SettingsSectionCard>

      <SettingsSectionCard
        action={
          responsesCustomized ? (
            <Button
              ink={false}
              onClick={() =>
                save({
                  markdown: defaultChat.markdown,
                  reasoning: defaultChat.reasoning,
                  tools: defaultChat.tools,
                  foldTimeline: defaultChat.foldTimeline
                })
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              Reset defaults
            </Button>
          ) : undefined
        }
        contentClassName={settingsRowListClass}
        padded={false}
        title="Responses"
      >
        <SettingsRow htmlFor="chat-render-markdown" title="Render Markdown">
          <Toggle
            aria-label="Render Markdown"
            checked={preferences.markdown}
            id="chat-render-markdown"
            ink={false}
            onCheckedChange={(markdown) => save({ markdown })}
          />
        </SettingsRow>

        <SettingsAdvancedDisclosure
          title="Agent activity"
          customizedCount={activityCustomizedCount}
          onReset={() =>
            save({
              reasoning: defaultChat.reasoning,
              tools: defaultChat.tools,
              foldTimeline: defaultChat.foldTimeline
            })
          }
        >
          <SettingsRow title="Show reasoning">
            <RadioSelect
              align="end"
              aria-label="Show reasoning"
              ink={false}
              onValueChange={(reasoning) => save({ reasoning })}
              options={[
                { value: 'collapsed', label: 'Collapsed' },
                { value: 'streaming', label: 'While thinking' },
                { value: 'expanded', label: 'Expanded' }
              ]}
              value={preferences.reasoning}
            />
          </SettingsRow>

          <SettingsRow title="Expand tool details">
            <RadioSelect
              align="end"
              aria-label="Expand tool details"
              ink={false}
              onValueChange={(tools) => save({ tools })}
              options={[
                { value: 'errors', label: 'Failures only' },
                { value: 'edits', label: 'Edits and failures' },
                { value: 'all', label: 'All tools' }
              ]}
              value={preferences.tools}
            />
          </SettingsRow>

          <SettingsRow
            help="Summarizes long, successful runs unless you opened a step."
            htmlFor="chat-fold-timeline"
            title="Fold completed activity"
          >
            <Toggle
              aria-label="Fold completed activity"
              checked={preferences.foldTimeline}
              id="chat-fold-timeline"
              ink={false}
              onCheckedChange={(foldTimeline) => save({ foldTimeline })}
            />
          </SettingsRow>
        </SettingsAdvancedDisclosure>
      </SettingsSectionCard>

      <SettingsSectionCard
        action={
          speechCustomized ? (
            <Button
              ink={false}
              onClick={() =>
                save({
                  readAloud: defaultChat.readAloud,
                  voice: defaultChat.voice,
                  rate: defaultChat.rate
                })
              }
              size="sm"
              type="button"
              variant="ghost"
            >
              Reset defaults
            </Button>
          ) : undefined
        }
        contentClassName={settingsRowListClass}
        padded={false}
        title="Read aloud"
      >
        <SpeechSettings />
      </SettingsSectionCard>
    </SettingsPageShell>
  )
}

export { ChatSettings }
