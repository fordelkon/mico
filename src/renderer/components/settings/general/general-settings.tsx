import { Badge, Button, RadioSelect, Spinner, Textarea, Toggle } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { ModelProvider } from '@shared/data/schemas/provider'
import { Coffee, Monitor, PanelBottomClose, Power, Settings2, Sparkles } from 'lucide-react'
import * as React from 'react'

import { settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAlert,
  SettingsDetails,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'

const MAX_TITLE_INSTRUCTIONS_LENGTH = 500

function getProviderLabel(
  customProviders: ReadonlyArray<{ id: ModelProvider; name: string }>,
  providerId: ModelProvider
): string {
  const custom = customProviders.find((provider) => provider.id === providerId)
  if (custom) return custom.name
  if (providerId === 'ollama') return 'Ollama'
  return providerId
}

function GeneralSettings(): React.JSX.Element {
  const { value, saving, error, update, reload } = usePreferences('desktop')
  const { isLoaded: isLibraryLoaded, library } = useProviderLibraryState()
  const [instructionsDraft, setInstructionsDraft] = React.useState<string | null>(null)
  const [instructionsSaved, setInstructionsSaved] = React.useState(false)

  const enabledModels = React.useMemo(() => {
    const enabledProviderIds = new Set(library.enabledProviderIds)
    return library.models
      .filter((model) => model.enabled && enabledProviderIds.has(model.providerId))
      .map((model) => ({
        id: model.id,
        name: model.name,
        providerLabel: getProviderLabel(library.customProviders, model.providerId)
      }))
  }, [library.customProviders, library.enabledProviderIds, library.models])

  const savedTitleModel = value?.titleModel ?? ''

  const titleModelOptions = React.useMemo(() => {
    const options: Array<{ value: string; label: React.ReactNode }> = [
      { value: '', label: 'Follow conversation model' }
    ]

    if (savedTitleModel && !enabledModels.some((model) => model.id === savedTitleModel)) {
      const knownModel = library.models.find((model) => model.id === savedTitleModel)
      options.push({
        value: savedTitleModel,
        label: (
          <span className="inline-flex min-w-0 items-center gap-2">
            <span className="truncate">{knownModel?.name ?? savedTitleModel}</span>
            <Badge
              className="shrink-0"
              ink={false}
              size="sm"
              variant={isLibraryLoaded ? 'warning' : 'secondary'}
            >
              {isLibraryLoaded ? 'Unavailable' : 'Saved'}
            </Badge>
          </span>
        )
      })
    }

    for (const model of enabledModels) {
      options.push({
        value: model.id,
        label: (
          <span className="inline-flex min-w-0 items-center gap-2">
            <span className="truncate">{model.name}</span>
            <Badge
              className="shrink-0 font-normal text-text-secondary"
              ink={false}
              size="sm"
              variant="secondary"
            >
              {model.providerLabel}
            </Badge>
          </span>
        )
      })
    }

    return options
  }, [enabledModels, isLibraryLoaded, library.models, savedTitleModel])

  const currentInstructions = instructionsDraft ?? value?.titleInstructions ?? ''
  const isInstructionsDirty =
    value !== undefined &&
    instructionsDraft !== null &&
    instructionsDraft !== value.titleInstructions

  const handleSaveInstructions = async (): Promise<void> => {
    if (!value || !isInstructionsDirty || saving || !value.generateTitles) return
    const ok = await update({ ...value, titleInstructions: currentInstructions })
    if (ok) {
      setInstructionsDraft(null)
      setInstructionsSaved(true)
    }
  }

  const handleDiscardInstructions = (): void => {
    setInstructionsDraft(null)
    setInstructionsSaved(false)
  }

  return (
    <SettingsPageShell icon={<Settings2 />} title="General">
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
              help="Name new chats after the first reply."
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
                  void update({ ...value, generateTitles })
                }}
              />
            </SettingsRow>

            {value.generateTitles ? (
              <>
                <SettingsRow title="Title generation model">
                  <RadioSelect
                    align="end"
                    aria-label="Title generation model"
                    className="max-w-72"
                    contentClassName="max-h-72 overflow-y-auto"
                    disabled={saving}
                    onValueChange={(nextModel) => {
                      void update({ ...value, titleModel: nextModel || null })
                    }}
                    options={titleModelOptions}
                    value={savedTitleModel}
                  />
                </SettingsRow>

                <div className="px-5 py-2">
                  <SettingsDetails
                    title="Title instructions"
                    summary={
                      isInstructionsDirty
                        ? 'Unsaved changes'
                        : currentInstructions.trim()
                          ? 'Custom'
                          : 'Default'
                    }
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
                  </SettingsDetails>
                </div>
              </>
            ) : null}
          </SettingsSectionCard>

          <SettingsSectionCard
            contentClassName={settingsRowListClass}
            icon={<Monitor />}
            padded={false}
            title="Desktop behavior"
          >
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
                  void update({ ...value, closeToTray })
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
                  void update({ ...value, keepAwake })
                }}
              />
            </SettingsRow>

            <SettingsRow
              help="Ask before exiting Mico, even when no replies are running."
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
                  void update({ ...value, confirmQuit })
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
