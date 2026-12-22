import { Button, Toggle } from '@mico/ui'
import { KeyboardIcon, MessageCircleIcon, PanelsTopLeftIcon, Volume2Icon } from 'lucide-react'
import type * as React from 'react'

import { defaultChat, useReadingEditor } from '../appearances/reading-preferences'
import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { SpeechSettings } from './speech'

function ChatSettings(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  const shortcut = window.api?.windowControls?.platform === 'darwin' ? '⌘ Enter' : 'Ctrl + Enter'

  return (
    <SettingsPageShell
      actions={
        <Button ink={false} onClick={() => save(defaultChat)} size="sm" variant="outline">
          Reset chat defaults
        </Button>
      }
      description="Customize the composer, message display, and agent activity."
      icon={<MessageCircleIcon />}
      title="Chat"
    >
      {error ? <SettingsAlert>{error}</SettingsAlert> : null}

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
          help={`${shortcut} can queue a new turn or guide the current reply. Both buttons remain available when supported.`}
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
        title="Messages"
      >
        <SettingsRow
          help="Turn off to read the original message text."
          htmlFor="chat-render-markdown"
          title="Render Markdown"
        >
          <Toggle
            aria-label="Render Markdown"
            checked={preferences.markdown}
            id="chat-render-markdown"
            ink={false}
            onCheckedChange={(markdown) => save({ markdown })}
          />
        </SettingsRow>

        <SettingsRow
          help="The context breakdown stays available above the composer."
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
      </SettingsSectionCard>

      <SettingsSectionCard
        contentClassName={settingsRowListClass}
        icon={<PanelsTopLeftIcon />}
        padded={false}
        title="Agent activity"
      >
        <SettingsRow
          help="Choose when to expand reasoning supplied by the model."
          title="Reasoning"
        >
          <SettingsSegmentedControl
            aria-label="Reasoning"
            onValueChange={(reasoning) => save({ reasoning })}
            options={[
              { value: 'collapsed', label: 'Collapsed' },
              { value: 'streaming', label: 'While thinking' },
              { value: 'expanded', label: 'Expanded' }
            ]}
            value={preferences.reasoning}
          />
        </SettingsRow>

        <SettingsRow
          help="You can open or close any step while reading."
          title="Expand tool details"
        >
          <SettingsSegmentedControl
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
          help="Collapse long, successful runs into one summary unless you inspected a step."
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
