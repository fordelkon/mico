import {
  Button,
  Field,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { EyeIcon, EyeOffIcon, KeyRoundIcon, PlusIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { validateMcpSecretName, validateMcpSecretValue } from './mcp-validation'

function InlineSecretCreator({
  defaultName = '',
  description = '',
  existingSecrets,
  disabled = false,
  onCreated
}: {
  defaultName?: string
  description?: string
  existingSecrets: readonly SecretEntry[]
  disabled?: boolean
  onCreated: (created: SecretEntry, allEntries: SecretEntry[]) => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState(defaultName)
  const [value, setValue] = React.useState('')
  const [visible, setVisible] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState('')
  const nameInputId = React.useId()
  const valueInputId = React.useId()

  const canCreate = Boolean(getDesktopApi()?.secrets?.manage)

  const handleSave = async (): Promise<void> => {
    const manageSecrets = getDesktopApi()?.secrets?.manage
    if (!manageSecrets) {
      setError('Secrets vault is unavailable.')
      return
    }
    const parsedName = validateMcpSecretName(name)
    if (!parsedName.ok) {
      setError(parsedName.error)
      return
    }
    const duplicate = existingSecrets.find(
      (entry) => entry.name.toLowerCase() === parsedName.data.toLowerCase()
    )
    if (duplicate) {
      setError(`A secret named “${parsedName.data}” already exists.`)
      return
    }
    const parsedValue = validateMcpSecretValue(value)
    if (!parsedValue.ok) {
      setError(parsedValue.error)
      return
    }

    setSaving(true)
    setError('')
    try {
      const result = await manageSecrets({
        action: 'save',
        name: parsedName.data,
        description: description.trim().slice(0, 160),
        value: parsedValue.data
      })
      const created = result.entries.find(
        (entry) => entry.name.toLowerCase() === parsedName.data.toLowerCase()
      )
      if (!created) {
        setError('Secret saved, but could not be selected automatically.')
        return
      }
      setValue('')
      setVisible(false)
      setOpen(false)
      onCreated(created, result.entries)
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not save secret.'))
    } finally {
      setSaving(false)
    }
  }

  if (!canCreate) return <></>

  if (!open) {
    return (
      <Button
        disabled={disabled}
        ink={false}
        onClick={() => {
          setError('')
          setName(defaultName)
          setValue('')
          setOpen(true)
        }}
        size="xs"
        type="button"
        variant="outline"
      >
        <KeyRoundIcon aria-hidden="true" className="size-3" />
        New secret
      </Button>
    )
  }

  return (
    <div className="mt-2 space-y-2.5 rounded-lg border border-border-subtle bg-surface-well p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-text-primary">Save new secret to vault</span>
        <Button
          aria-label="Cancel new secret"
          disabled={saving}
          ink={false}
          onClick={() => {
            setOpen(false)
            setError('')
            setValue('')
          }}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field className="gap-1">
          <FieldLabel className="text-xs" htmlFor={nameInputId}>
            Secret name
          </FieldLabel>
          <Input
            className="h-8 font-mono text-xs"
            disabled={saving}
            id={nameInputId}
            ink={false}
            maxLength={64}
            onChange={(event) => {
              setError('')
              setName(event.target.value)
            }}
            placeholder="GITHUB_TOKEN"
            value={name}
          />
        </Field>
        <Field className="gap-1">
          <FieldLabel className="text-xs" htmlFor={valueInputId}>
            Secret value
          </FieldLabel>
          <InputGroup
            className="h-8 border-border-subtle bg-surface-primary shadow-none"
            ink={false}
          >
            <InputGroupInput
              className="font-mono text-xs"
              disabled={saving}
              id={valueInputId}
              onChange={(event) => {
                setError('')
                setValue(event.target.value)
              }}
              placeholder="Paste token or API key"
              type={visible ? 'text' : 'password'}
              value={value}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label={visible ? 'Hide secret value' : 'Show secret value'}
                onClick={() => setVisible((prev) => !prev)}
                size="icon-xs"
              >
                {visible ? (
                  <EyeOffIcon aria-hidden="true" className="size-3" />
                ) : (
                  <EyeIcon aria-hidden="true" className="size-3" />
                )}
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </Field>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <Button
          disabled={saving}
          ink={false}
          onClick={() => {
            setOpen(false)
            setError('')
            setValue('')
          }}
          size="xs"
          type="button"
          variant="ghost"
        >
          Cancel
        </Button>
        <Button
          disabled={saving || !name.trim() || !value}
          ink={false}
          onClick={() => void handleSave()}
          size="xs"
          type="button"
          variant="default"
        >
          {saving ? <Spinner /> : <PlusIcon aria-hidden="true" className="size-3" />}
          Save secret
        </Button>
      </div>
    </div>
  )
}

export { InlineSecretCreator }
