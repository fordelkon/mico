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
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import {
  SecretDescriptionSchema,
  type SecretEntry,
  SecretNameSchema,
  type SecretRequest,
  SecretValueSchema
} from '@shared/ipc/schemas/secrets'
import { EyeIcon, EyeOffIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import type { SecretEditorState } from './use-secrets-settings'

interface SecretEditorDialogProps {
  editor: SecretEditorState
  existingEntries: readonly SecretEntry[]
  saving: boolean
  error: string
  onClose: () => void
  onSave: (request: Extract<SecretRequest, { action: 'save' }>) => Promise<void>
}

function SecretEditorDialog({
  editor,
  existingEntries,
  saving,
  error,
  onClose,
  onSave
}: SecretEditorDialogProps): React.JSX.Element {
  const isEditing = editor.mode === 'edit'
  const editingEntry = isEditing ? editor.entry : undefined

  const [name, setName] = React.useState(editingEntry?.name ?? '')
  const [description, setDescription] = React.useState(editingEntry?.description ?? '')
  const [value, setValue] = React.useState('')
  const [visible, setVisible] = React.useState(false)
  const [submitted, setSubmitted] = React.useState(false)

  const parsedName = SecretNameSchema.safeParse(name)
  const parsedDescription = SecretDescriptionSchema.safeParse(description)
  const parsedValue = SecretValueSchema.safeParse(value)

  const normalizedName = name.trim().toLowerCase()
  const duplicateEntry =
    normalizedName.length > 0
      ? existingEntries.find(
          (entry) => entry.name.toLowerCase() === normalizedName && entry.id !== editingEntry?.id
        )
      : undefined

  const nameError = submitted
    ? !parsedName.success
      ? parsedName.error.issues[0]?.message
      : duplicateEntry
        ? `A secret named “${name.trim()}” already exists.`
        : undefined
    : undefined

  const descriptionError =
    submitted && !parsedDescription.success ? parsedDescription.error.issues[0]?.message : undefined

  const valueError =
    submitted && !parsedValue.success ? parsedValue.error.issues[0]?.message : undefined

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setSubmitted(true)
    if (
      saving ||
      !parsedName.success ||
      !parsedDescription.success ||
      !parsedValue.success ||
      duplicateEntry
    ) {
      return
    }
    const request: Extract<SecretRequest, { action: 'save' }> = {
      action: 'save',
      name: parsedName.data,
      description: parsedDescription.data,
      value: parsedValue.data
    }
    if (editingEntry) {
      request.id = editingEntry.id
    }
    void onSave(request)
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-md">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {isEditing ? 'Edit secret' : 'Add secret'}
          </DialogTitle>
          <DialogDescription>
            Stored encrypted in your operating system keychain. Values cannot be viewed again after
            saving.
          </DialogDescription>
        </DialogHeader>

        <form className="flex min-h-0 flex-1 flex-col" noValidate onSubmit={handleSubmit}>
          <DialogBody className="-mx-(--dialog-p) space-y-4 px-(--dialog-p) py-1">
            <Field invalid={Boolean(nameError)}>
              <div className="flex items-center gap-1.5">
                <FieldLabel htmlFor="secret-name">Name</FieldLabel>
                <SettingsHelpTip
                  content="Start with a letter or underscore. Use letters, numbers, periods, hyphens, or underscores."
                  label="About secret name"
                />
              </div>
              <Input
                aria-invalid={Boolean(nameError) || undefined}
                autoComplete="off"
                className="font-mono"
                disabled={saving}
                id="secret-name"
                ink={false}
                maxLength={64}
                onChange={(event) => setName(event.target.value)}
                placeholder="GITHUB_TOKEN"
                spellCheck={false}
                value={name}
              />
              <FieldError ink={false}>{nameError}</FieldError>
            </Field>

            <Field invalid={Boolean(descriptionError)}>
              <FieldLabel htmlFor="secret-description">Description (optional)</FieldLabel>
              <Input
                aria-invalid={Boolean(descriptionError) || undefined}
                disabled={saving}
                id="secret-description"
                ink={false}
                maxLength={160}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Personal access token for repository workflows"
                value={description}
              />
              <FieldError ink={false}>{descriptionError}</FieldError>
            </Field>

            <Field invalid={Boolean(valueError)}>
              <FieldLabel htmlFor="secret-value">Secret value</FieldLabel>
              <InputGroup
                aria-invalid={Boolean(valueError) || undefined}
                className="border-border-subtle bg-surface-primary shadow-none"
                ink={false}
              >
                <InputGroupInput
                  aria-describedby={isEditing ? 'secret-value-rotation-help' : undefined}
                  aria-invalid={Boolean(valueError) || undefined}
                  autoComplete="off"
                  className="font-mono"
                  disabled={saving}
                  id="secret-value"
                  maxLength={8192}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder={
                    isEditing ? 'Enter new value to rotate secret' : 'Paste secret value'
                  }
                  spellCheck={false}
                  type={visible ? 'text' : 'password'}
                  value={value}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    aria-label={visible ? 'Hide secret value' : 'Show secret value'}
                    aria-pressed={visible}
                    disabled={saving}
                    ink={false}
                    onClick={() => setVisible((current) => !current)}
                    size="icon-xs"
                  >
                    {visible ? <EyeOffIcon /> : <EyeIcon />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
              {isEditing ? (
                <p
                  className="text-[12px] leading-[1.45] text-text-tertiary"
                  id="secret-value-rotation-help"
                >
                  {editingEntry?.hint
                    ? `Stored value (${editingEntry.hint}) cannot be read back. Re-enter or paste a new value to save changes.`
                    : 'Stored values cannot be read back. Re-enter or paste a new value to save changes.'}
                </p>
              ) : null}
              <FieldError ink={false}>{valueError}</FieldError>
            </Field>
          </DialogBody>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

          <DialogFooter className="mt-4">
            <Button
              disabled={saving}
              ink={false}
              onClick={onClose}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            <Button disabled={saving} ink={true} size="sm" type="submit">
              {saving ? <Spinner /> : null}
              {isEditing ? 'Update secret' : 'Save secret'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { SecretEditorDialog }
