import { Button, RadioSelect, Spinner, Textarea, Toggle } from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import { usePreferences } from '@renderer/hooks/use-preferences'
import * as React from 'react'

import { BackgroundModel } from '../background-model'
import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsPageSkeleton,
  SettingsSectionCard
} from '../settings-shell'

const MAX_TITLE_INSTRUCTIONS_LENGTH = 500

function GeneralSettings(): React.JSX.Element {
  const { value, saving, error, patch, reload } = usePreferences('desktop')
  const [instructionsDraft, setInstructionsDraft] = React.useState<string | null>(null)
  const [instructionsSaved, setInstructionsSaved] = React.useState(false)
  const pendingDraftRef = React.useRef<string | null>(null)

  const isMac = isMacPlatform()
  const closeToTrayTitle = isMac ? 'Keep running in menu bar' : 'Close to system tray'
  const closeToTrayHelp = isMac
    ? 'Keep Mico running in the menu bar when you close the window.'
    : 'Keep Mico running in the system tray when you close the window.'

  const currentInstructions = instructionsDraft ?? value?.titleInstructions ?? ''
  const isInstructionsDirty =
    value !== undefined &&
    instructionsDraft !== null &&
    instructionsDraft !== value.titleInstructions

  React.useEffect(() => {
    pendingDraftRef.current =
      isInstructionsDirty &&
      value?.generateTitles &&
      currentInstructions.length <= MAX_TITLE_INSTRUCTIONS_LENGTH
        ? currentInstructions
        : null
  }, [currentInstructions, isInstructionsDirty, value?.generateTitles])

  React.useEffect(() => {
    return () => {
      if (pendingDraftRef.current !== null) {
        void patch({ titleInstructions: pendingDraftRef.current })
      }
    }
  }, [patch])

  const handleSaveInstructions = async (): Promise<void> => {
    if (!value || !isInstructionsDirty || saving || !value.generateTitles) return
    const nextInstructions = currentInstructions
    pendingDraftRef.current = null
    const ok = await patch({ titleInstructions: nextInstructions })
    if (ok) {
      setInstructionsDraft(null)
      setInstructionsSaved(true)
    } else {
      pendingDraftRef.current = nextInstructions
    }
  }

  const handleDiscardInstructions = (): void => {
    pendingDraftRef.current = null
    setInstructionsDraft(null)
    setInstructionsSaved(false)
  }

  const hasCustomInstructions = Boolean(value?.titleInstructions.trim())

  if (!value && !error) {
    return <SettingsPageSkeleton label="Loading general settings" />
  }

  return (
    <SettingsPageShell
      description="Configure chat title generation and desktop window behavior."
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

      {value ? (
        <>
          <SettingsSectionCard
            anchorId="settings-general-titles"
            contentClassName={settingsRowListClass}
            padded={false}
            title="Chat titles"
          >
            <SettingsRow htmlFor="general-generate-titles" title="Auto-generate chat titles">
              <Toggle
                aria-label="Auto-generate chat titles"
                data-settings-hit={
                  value.generateTitles ? 'general-titles' : 'general-title-instructions'
                }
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
                  help="Names new chats from the first message. Falls back to the chat model if unavailable."
                  disabled={saving}
                  value={value.titleModel}
                  onChange={(titleModel) => void patch({ titleModel })}
                />
                <SettingsRow
                  help="Applies only to title generation. Unsupported levels use the model default."
                  title="Title thinking depth"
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
                  revealFor={['general-title-instructions']}
                  title="Title instructions"
                  customizedCount={hasCustomInstructions ? 1 : 0}
                  summary={isInstructionsDirty ? 'Unsaved changes' : undefined}
                  onReset={() => {
                    setInstructionsDraft(null)
                    setInstructionsSaved(false)
                    void patch({ titleInstructions: '' })
                  }}
                  resetDisabled={saving}
                  contentClassName="p-4"
                >
                  <div
                    className="flex w-full min-w-0 flex-col gap-2"
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget))
                        void handleSaveInstructions()
                    }}
                  >
                    <Textarea
                      className="min-h-20 resize-y text-xs leading-relaxed"
                      disabled={saving}
                      aria-label="Title instructions"
                      data-settings-hit="general-title-instructions"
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
                    <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        {currentInstructions.length >= 400 ? (
                          <span className="text-xs text-text-tertiary tabular-nums">
                            {currentInstructions.length} / {MAX_TITLE_INSTRUCTIONS_LENGTH}
                          </span>
                        ) : null}
                        {instructionsSaved && !isInstructionsDirty ? (
                          <span className="text-xs text-text-tertiary" role="status">
                            Instructions saved.
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          disabled={saving || !isInstructionsDirty}
                          ink={false}
                          onClick={handleDiscardInstructions}
                          onMouseDown={(event) => event.preventDefault()}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          Discard
                        </Button>
                        <Button
                          disabled={saving || !isInstructionsDirty}
                          ink={isInstructionsDirty}
                          onClick={() => void handleSaveInstructions()}
                          onMouseDown={(event) => event.preventDefault()}
                          size="xs"
                          type="button"
                        >
                          {saving ? <Spinner className="size-3" /> : null}
                          Save instructions
                        </Button>
                      </div>
                    </div>
                  </div>
                </SettingsAdvancedDisclosure>
              </>
            ) : null}
          </SettingsSectionCard>

          <SettingsSectionCard
            anchorId="settings-general-behavior"
            contentClassName={settingsRowListClass}
            padded={false}
            title="Behavior"
          >
            <SettingsRow
              help={closeToTrayHelp}
              htmlFor="general-close-to-tray"
              title={closeToTrayTitle}
            >
              <Toggle
                aria-label={closeToTrayTitle}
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
              help="Prevents system sleep while a reply is running."
              htmlFor="general-keep-awake"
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
              help="Always ask before quitting. Active replies still prompt when off."
              htmlFor="general-confirm-quit"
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
