import { Button, RadioSelect, Toggle } from '@mico/ui'
import { KeyboardIcon, MessageCircleIcon, Volume2Icon } from 'lucide-react'
import type * as React from 'react'

import { defaultChat, useReadingEditor } from '../appearances/reading-preferences'
import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAlert,
  SettingsDetails,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { ContextSettings } from './context-settings'
import { ToolSettings } from './tool-settings'
import { NewChatSettings } from './new-chat-settings'
import { SpeechSettings } from './speech'

function ChatSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const shortcut = window.api?.windowControls?.platform === 'darwin' ? '⌘ Enter' : 'Ctrl + Enter'

  return (
    <SettingsPageShell
      actions={
        <Button
          ink={false}
          onClick={() => save(defaultChat)}
          size="sm"
          variant="outline"
          title="Reset thinking, composer, responses and read aloud. Keep model, context and tool access settings."
        >
          Reset chat preferences
        </Button>
      }
      description="Choose models, context limits, tools and reply preferences."
      icon={<MessageCircleIcon />}
      title="Chat"
    >
      {error ? <SettingsAlert>{error}</SettingsAlert> : null}
      <NewChatSettings />
      <ContextSettings />
      <ToolSettings />

      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        icon={<KeyboardIcon />}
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
          title="During a reply"
        >
          <SettingsSegmentedControl
            aria-label="During a reply"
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
        contentClassName={settingsRowListClass}
        icon={<MessageCircleIcon />}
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

        <SettingsRow
          help="See the estimated input size above the composer."
          htmlFor="chat-show-tokens"
          title="Show token estimate"
        >
          <Toggle
            aria-label="Show token estimate"
            checked={preferences.showTokens}
            id="chat-show-tokens"
            ink={false}
            onCheckedChange={(showTokens) => save({ showTokens })}
          />
        </SettingsRow>
        <div className="px-5 py-2.5">
          <SettingsDetails title="Agent activity" summary="Reasoning and tool details">
            <div className={`${settingsRowListClass} -mx-5`}>
              <SettingsRow title="Show reasoning">
                <RadioSelect
                  align="end"
                  aria-label="Show reasoning"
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
                help="Summarize long, successful runs unless you opened a step."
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
            </div>
          </SettingsDetails>
        </div>
      </SettingsSectionCard>

      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        icon={<Volume2Icon />}
        padded={false}
        title="Read aloud"
      >
        <SpeechSettings />
      </SettingsSectionCard>
    </SettingsPageShell>
  )
}

export { ChatSettings }
