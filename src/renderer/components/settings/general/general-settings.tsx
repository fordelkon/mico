import { Button, RadioSelect, Spinner, Textarea, Toggle } from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { Coffee, Monitor, PanelBottomClose, Power, Settings2, Sparkles } from 'lucide-react'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { DefaultPermissionSetting } from './default-permission'
import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'

const MAX_TITLE_INSTRUCTIONS_LENGTH = 500

function GeneralSettings(): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('desktop')
  const [instructionsDraft, setInstructionsDraft] = React.useState<string | null>(null)
  const [instructionsSaved, setInstructionsSaved] = React.useState(false)

  const currentInstructions = instructionsDraft ?? value?.titleInstructions ?? ''
  const isInstructionsDirty =
    value !== undefined &&
    instructionsDraft !== null &&
    instructionsDraft !== value.titleInstructions

  const handleSaveInstructions = async (): Promise<void> => {
    if (!value || !isInstructionsDirty || saving || !value.generateTitles) return
    const ok = await patch({ titleInstructions: currentInstructions })
    if (ok) {
      setInstructionsDraft(null)
      setInstructionsSaved(true)
    }
  }

  const handleDiscardInstructions = (): void => {
    setInstructionsDraft(null)
    setInstructionsSaved(false)
  }

  const hasCustomInstructions = Boolean(value?.titleInstructions.trim())

  return (
    <SettingsPageShell
      description="Configure chat title generation and desktop window behavior."
      icon={<Settings2 />}
      title="General"
    >
      {error ? (
        <SettingsAlert
          action={
            !value ? (
              <Button ink={false} onClick={reload} size="sm" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}

      {!value && !error ? (
        <div className="flex items-center justify-center gap-2.5 py-12 text-xs text-text-tertiary">
          <Spinner aria-label="Loading general settings" />
          <span>Loading general settings…</span>
        </div>
      ) : value ? (
        <>
          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            icon={<Sparkles />}
            padded={false}
            title="Chat titles"
          >
            <SettingsRow
              help="Name new chats using the first message."
              htmlFor="general-generate-titles"
              title="Auto-generate chat titles"
            >
              <Toggle
                aria-label="Auto-generate chat titles"
                checked={value.generateTitles}
                disabled={saving}
                id="general-generate-titles"
                ink={false}
                onCheckedChange={(generateTitles) => {
                  void patch({ generateTitles })
                }}
              />
            </SettingsRow>

            {value.generateTitles ? (
              <>
                <BackgroundModel
                  key={value.titleModel}
                  title="Title generation model"
                  help="This model receives the first message to name the chat. Unavailable models automatically fall back to your conversation model."
                  disabled={saving}
                  value={value.titleModel}
                  onChange={(titleModel) => void patch({ titleModel })}
                />
                <SettingsRow
                  title="Title thinking depth"
                  help="Applies only to title generation. Unsupported levels use the model default."
                >
                  <RadioSelect
                    align="end"
                    aria-label="Title thinking depth"
                    disabled={saving}
                    ink={false}
                    value={value.titleThinking}
                    options={[
                      { value: 'none', label: 'Off' },
                      { value: 'low', label: 'Low' },
                      { value: 'medium', label: 'Medium' },
                      { value: 'high', label: 'High' },
                      { value: 'default', label: 'Model default' }
                    ]}
                    onValueChange={(titleThinking) => void patch({ titleThinking })}
                  />
                </SettingsRow>

                <SettingsAdvancedDisclosure
                  title="Title instructions"
                  customizedCount={hasCustomInstructions ? 1 : 0}
                  summary={isInstructionsDirty ? 'Unsaved changes' : 'Default'}
                  onReset={() => {
                    setInstructionsDraft(null)
                    setInstructionsSaved(false)
                    void patch({ titleInstructions: '' })
                  }}
                  resetDisabled={saving}
                  contentClassName="divide-y-0 p-4"
                >
                  <div className="flex w-full min-w-0 flex-col gap-2">
                    <Textarea
                      className="min-h-20 resize-y text-xs leading-relaxed"
                      disabled={saving}
                      aria-label="Title instructions"
                      id="general-title-instructions"
                      ink={false}
                      maxLength={MAX_TITLE_INSTRUCTIONS_LENGTH}
                      onChange={(event) => {
                        setInstructionsDraft(event.target.value)
                        setInstructionsSaved(false)
                      }}
                      placeholder="Keep titles concise, use sentence case, and preserve technical terms."
                      rows={3}
                      value={currentInstructions}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
                          {currentInstructions.length} / {MAX_TITLE_INSTRUCTIONS_LENGTH}
                        </span>
                        {instructionsSaved && !isInstructionsDirty ? (
                          <span className="text-xs text-text-tertiary" role="status">
                            Instructions saved.
                          </span>
                        ) : null}
                      </div>
                      {isInstructionsDirty ? (
                        <div className="flex items-center gap-1.5">
                          <Button
                            disabled={saving}
                            ink={false}
                            onClick={handleDiscardInstructions}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            Discard
                          </Button>
                          <Button
                            disabled={saving}
                            ink={true}
                            onClick={() => void handleSaveInstructions()}
                            size="xs"
                            type="button"
                          >
                            {saving ? <Spinner className="size-3" /> : null}
                            Save instructions
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </SettingsAdvancedDisclosure>
              </>
            ) : null}
          </SettingsSectionCard>

          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            icon={<Monitor />}
            padded={false}
            title="Behavior"
          >
            <DefaultPermissionSetting />
            <SettingsRow
              help="Keep Mico running in the menu bar or tray when you close the window."
              htmlFor="general-close-to-tray"
              icon={<PanelBottomClose />}
              title="Close to system tray"
            >
              <Toggle
                aria-label="Close to system tray"
                checked={value.closeToTray}
                disabled={saving}
                id="general-close-to-tray"
                ink={false}
                onCheckedChange={(closeToTray) => {
                  void patch({ closeToTray })
                }}
              />
            </SettingsRow>

            <SettingsRow
              help="Prevent system sleep while an agent turn is running."
              htmlFor="general-keep-awake"
              icon={<Coffee />}
              title="Keep computer awake while working"
            >
              <Toggle
                aria-label="Keep computer awake while working"
                checked={value.keepAwake}
                disabled={saving}
                id="general-keep-awake"
                ink={false}
                onCheckedChange={(keepAwake) => {
                  void patch({ keepAwake })
                }}
              />
            </SettingsRow>

            <SettingsRow
              help="Always ask before quitting Mico. When off, Mico still asks if an agent turn or summary is actively running."
              htmlFor="general-confirm-quit"
              icon={<Power />}
              title="Confirm before quitting"
            >
              <Toggle
                aria-label="Confirm before quitting"
                checked={value.confirmQuit}
                disabled={saving}
                id="general-confirm-quit"
                ink={false}
                onCheckedChange={(confirmQuit) => {
                  void patch({ confirmQuit })
                }}
              />
            </SettingsRow>
          </SettingsSectionCard>
        </>
      ) : null}
    </SettingsPageShell>
  )
}

export { GeneralSettings }
