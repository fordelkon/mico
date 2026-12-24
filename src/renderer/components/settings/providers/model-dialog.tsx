import { resolveModelInputLimit } from '@mico/coding-agent/contracts'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input
} from '@mico/ui'
import {
  type CatalogModel,
  useProviderLibraryActions
} from '@renderer/components/providers/provider-library'
import { ModelParametersSchema, type ProviderConfiguration } from '@shared/data/schemas/provider'
import { Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import '../settings-controls.css'

const contextPresets = [
  ['8K', 8_192],
  ['32K', 32_768],
  ['128K', 131_072],
  ['200K', 200_000],
  ['256K', 262_144],
  ['400K', 400_000],
  ['1M', 1_000_000]
] as const

type ModelEditor = {
  model?: CatalogModel
  trigger?: HTMLButtonElement
}

function ModelDialog({
  editor: { model, trigger },
  models,
  providerId,
  providerLabel,
  protocol,
  onClose,
  onSaved
}: {
  editor: ModelEditor
  models: CatalogModel[]
  providerId: string
  providerLabel: string
  protocol: ProviderConfiguration['provider']
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const { addModel, removeModel, updateModel } = useProviderLibraryActions()
  const [modelId, setModelId] = React.useState(model?.modelId ?? '')
  const [displayName, setDisplayName] = React.useState(model?.name ?? '')
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [confirmingDelete, setConfirmingDelete] = React.useState(false)
  const [context, setContext] = React.useState(String(model?.parameters?.contextWindow ?? ''))
  const [output, setOutput] = React.useState(String(model?.parameters?.maxTokens ?? ''))
  const windowTokens = Number(context)
  const outputTokens = output ? Number(output) : undefined
  const validLimits = ModelParametersSchema.safeParse({
    contextWindow: windowTokens,
    maxTokens: outputTokens
  })
  const inputTokens = validLimits.success
    ? resolveModelInputLimit(windowTokens, outputTokens)
    : undefined
  const maxTemperature = protocol === 'anthropic-compatible' ? 1 : 2

  async function save(form: HTMLFormElement): Promise<void> {
    const id = modelId.trim()
    if (saving || !id) return
    if (!model && models.some((item) => item.modelId === id)) {
      setError('This model already exists. Edit it in the model list.')
      return
    }
    const data = new FormData(form)
    const overrides = Object.fromEntries(
      ['contextWindow', 'maxTokens', 'temperature']
        .filter((field) => data.get(field) !== '')
        .map((field) => [field, Number(data.get(field))])
    )
    const result = ModelParametersSchema.safeParse(overrides)
    if (!result.success) {
      setError(result.error.issues[0].message)
      return
    }
    if (result.data.temperature !== undefined && result.data.temperature > maxTemperature) {
      setError(
        protocol === 'anthropic-compatible'
          ? 'Anthropic-compatible models require temperature between 0 and 1.'
          : `Temperature must be between 0 and ${maxTemperature}.`
      )
      return
    }
    const parameters = Object.keys(result.data).length ? result.data : undefined
    setSaving(true)
    try {
      if (model) await updateModel(model.id, { displayName: displayName.trim() || id, parameters })
      else
        await addModel({
          modelId: id,
          provider: providerId,
          displayName: displayName.trim() || undefined,
          parameters
        })
      onSaved()
    } catch {
      setError('Could not save this model. Check your provider settings and try again.')
      setSaving(false)
    }
  }

  async function deleteModel(): Promise<void> {
    if (!model || saving) return
    setSaving(true)
    setError(null)
    try {
      await removeModel(model.id)
      onSaved()
    } catch {
      setError('Could not delete this model. Try again.')
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] font-sans sm:max-w-120"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger?.focus()
        }}
      >
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {model ? 'Edit model' : 'Add model'}
          </DialogTitle>
          <DialogDescription className="truncate text-[13px] text-text-secondary">
            {providerLabel}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onChange={() => setError(null)}
          onSubmit={(event) => {
            event.preventDefault()
            void save(event.currentTarget)
          }}
        >
          <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
            <fieldset disabled={saving} className="min-w-0 space-y-4">
              <Field>
                <FieldLabel htmlFor="model-id">Model ID</FieldLabel>
                <Input
                  id="model-id"
                  className="font-mono"
                  ink={false}
                  placeholder="e.g. gpt-4o"
                  readOnly={Boolean(model)}
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="model-name">Display name</FieldLabel>
                <Input
                  id="model-name"
                  ink={false}
                  name="displayName"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder={modelId.trim() || 'Optional'}
                />
              </Field>
              <div className="space-y-2 border-t border-border-hairline pt-4">
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel htmlFor="model-context">Context window</FieldLabel>
                    <Input
                      className="settings-number-bare tabular-nums"
                      id="model-context"
                      ink={false}
                      name="contextWindow"
                      type="number"
                      min={2}
                      placeholder="Auto"
                      value={context}
                      onChange={(event) => setContext(event.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="model-output">Max output</FieldLabel>
                    <Input
                      className="settings-number-bare tabular-nums"
                      id="model-output"
                      ink={false}
                      name="maxTokens"
                      type="number"
                      min={1}
                      placeholder="Auto"
                      value={output}
                      onChange={(event) => setOutput(event.target.value)}
                    />
                  </Field>
                </div>
                <div
                  role="group"
                  aria-label="Context window presets"
                  className="flex flex-wrap gap-1.5"
                >
                  {contextPresets.map(([label, size]) => (
                    <Button
                      key={size}
                      type="button"
                      aria-label={`Context window ${label}`}
                      title={`${size.toLocaleString('en-US')} tokens`}
                      aria-pressed={windowTokens === size}
                      size="sm"
                      ink={false}
                      variant={windowTokens === size ? 'secondary' : 'outline'}
                      className="h-6 rounded-full px-2.5 text-xs tabular-nums"
                      onClick={() => {
                        setContext(String(size))
                        setError(null)
                      }}
                    >
                      {label}
                    </Button>
                  ))}
                  {context || output ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      ink={false}
                      className="h-6 text-xs"
                      onClick={() => {
                        setContext('')
                        setOutput('')
                        setError(null)
                      }}
                    >
                      Reset limits
                    </Button>
                  ) : null}
                </div>
                {inputTokens !== undefined || context ? (
                  <p
                    aria-live="polite"
                    className="text-xs leading-relaxed text-text-secondary tabular-nums"
                  >
                    {inputTokens !== undefined
                      ? `${inputTokens.toLocaleString('en-US')} input tokens, ${(windowTokens - inputTokens).toLocaleString('en-US')} reserved for output`
                      : 'Enter a valid context window larger than the output limit.'}
                  </p>
                ) : null}
              </div>
              <Field>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="model-temperature">Temperature</FieldLabel>
                  <SettingsHelpTip
                    content={
                      protocol !== 'ollama'
                        ? 'Lower values give more consistent answers. Set Thinking depth to Off in Chat to send temperature with your request.'
                        : 'Lower values give more consistent answers.'
                    }
                    label="About temperature"
                  />
                </div>
                <Input
                  className="settings-number-bare tabular-nums"
                  id="model-temperature"
                  name="temperature"
                  type="number"
                  min={0}
                  max={maxTemperature}
                  step="any"
                  ink={false}
                  placeholder={`Default (0–${maxTemperature})`}
                  defaultValue={model?.parameters?.temperature}
                />
              </Field>
            </fieldset>
          </DialogBody>
          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}
          <DialogFooter className="mt-4">
            {model?.manual ? (
              confirmingDelete ? (
                <Button
                  className="mr-auto"
                  disabled={saving}
                  ink={false}
                  onClick={() => void deleteModel()}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  Confirm delete
                </Button>
              ) : (
                <Button
                  className="mr-auto text-danger hover:bg-danger-surface hover:text-danger"
                  disabled={saving}
                  ink={false}
                  onClick={() => setConfirmingDelete(true)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon />
                  Delete model
                </Button>
              )
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ink={false}
              disabled={saving}
              onClick={() => {
                if (confirmingDelete) setConfirmingDelete(false)
                else onClose()
              }}
            >
              {confirmingDelete ? 'Back' : 'Cancel'}
            </Button>
            {!confirmingDelete ? (
              <Button type="submit" size="sm" disabled={saving || !modelId.trim()} ink={true}>
                {saving ? 'Saving…' : model ? 'Save model' : 'Add model'}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { ModelDialog, type ModelEditor }
