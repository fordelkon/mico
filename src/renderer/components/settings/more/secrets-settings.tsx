import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconTooltipButton,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import {
  MAX_SECRETS,
  SecretDescriptionSchema,
  type SecretEntry,
  SecretNameSchema,
  type SecretRequest,
  SecretValueSchema,
  type SecretView
} from '@shared/ipc/schemas/secrets'
import {
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'

type EditorState = { mode: 'add' } | { mode: 'edit'; entry: SecretEntry }

function cleanIpcMessage(rawMessage: string, fallback: string): string {
  const cleaned = rawMessage.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
  return cleaned.trim() || fallback
}

function formatUpdatedDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

function SecretEditorDialog({
  editor,
  existingEntries,
  saving,
  error,
  onClose,
  onSave
}: {
  editor: EditorState
  existingEntries: readonly SecretEntry[]
  saving: boolean
  error: string
  onClose: () => void
  onSave: (request: Extract<SecretRequest, { action: 'save' }>) => Promise<void>
}): React.JSX.Element {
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
            {isEditing ? 'Rotate secret' : 'Add secret'}
          </DialogTitle>
          <DialogDescription>
            {isEditing
              ? `Update details or rotate the encrypted value for ${editingEntry?.name}.`
              : 'Save an encrypted credential in your operating system’s keychain.'}
          </DialogDescription>
        </DialogHeader>

        <form className="flex min-h-0 flex-1 flex-col" noValidate onSubmit={handleSubmit}>
          <DialogBody className="-mx-(--dialog-p) space-y-4 px-(--dialog-p) py-1">
            <Field invalid={Boolean(nameError)}>
              <FieldLabel htmlFor="secret-name">Name</FieldLabel>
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
              <FieldDescription>
                Start with a letter or underscore. Use letters, numbers, periods, hyphens, or
                underscores.
              </FieldDescription>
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
                  aria-invalid={Boolean(valueError) || undefined}
                  autoComplete="off"
                  className="font-mono"
                  disabled={saving}
                  id="secret-value"
                  maxLength={8192}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder={isEditing ? 'Enter a new secret value' : 'Paste secret value'}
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
              <FieldDescription>
                {isEditing
                  ? 'Enter a new value to rotate this secret.'
                  : 'Stored encrypted using OS credential storage; values cannot be viewed after saving.'}
              </FieldDescription>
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
              {isEditing ? 'Save changes' : 'Save secret'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function SecretsSettings(): React.JSX.Element {
  const [view, setView] = React.useState<SecretView>()
  const [busy, setBusy] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [editor, setEditor] = React.useState<EditorState | null>(null)
  const [dialogError, setDialogError] = React.useState('')
  const [removing, setRemoving] = React.useState<SecretEntry | null>(null)
  const [revision, reload] = React.useReducer((value: number) => value + 1, 0)

  React.useEffect(() => {
    let active = true
    void window.api.secrets
      .manage({ action: 'list' })
      .then(
        (result) => {
          if (active) setView(result)
        },
        (reason) => {
          if (active) {
            const fallback = 'Could not load secrets. Refresh to try again.'
            setError(reason instanceof Error ? cleanIpcMessage(reason.message, fallback) : fallback)
          }
        }
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [revision])

  const refresh = (): void => {
    setBusy(true)
    setError('')
    setNotice('')
    reload()
  }

  const runMutation = async (
    request: SecretRequest,
    successNotice: string,
    target: 'page' | 'dialog'
  ): Promise<boolean> => {
    setBusy(true)
    setNotice('')
    if (target === 'dialog') {
      setDialogError('')
    } else {
      setError('')
    }
    try {
      const next = await window.api.secrets.manage(request)
      setView(next)
      setNotice(successNotice)
      return true
    } catch (reason) {
      const fallback = 'Could not update the secrets vault. Check OS keychain access and try again.'
      const message = reason instanceof Error ? cleanIpcMessage(reason.message, fallback) : fallback
      if (target === 'dialog') {
        setDialogError(message)
      } else {
        setError(message)
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  const openAddDialog = (): void => {
    setDialogError('')
    setEditor({ mode: 'add' })
  }

  const openEditDialog = (entry: SecretEntry): void => {
    setDialogError('')
    setEditor({ mode: 'edit', entry })
  }

  const closeEditor = (): void => {
    setDialogError('')
    setEditor(null)
  }

  const handleSave = async (request: Extract<SecretRequest, { action: 'save' }>): Promise<void> => {
    const ok = await runMutation(
      request,
      request.id ? `Rotated secret “${request.name}”.` : `Saved secret “${request.name}”.`,
      'dialog'
    )
    if (ok) {
      setEditor(null)
      setDialogError('')
    }
  }

  const handleRemove = async (entry: SecretEntry): Promise<void> => {
    const ok = await runMutation(
      { action: 'remove', id: entry.id },
      `Removed secret “${entry.name}”.`,
      'page'
    )
    if (ok) {
      setRemoving(null)
    }
  }

  const entries = view?.entries ?? []
  const encryptionAvailable = view?.encryptionAvailable ?? false
  const canAdd = Boolean(view && encryptionAvailable && entries.length < MAX_SECRETS)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredEntries = normalizedQuery
    ? entries.filter((entry) =>
        `${entry.name} ${entry.description}`.toLocaleLowerCase().includes(normalizedQuery)
      )
    : entries

  return (
    <SettingsPageShell
      actions={
        <>
          {view ? (
            <Badge ink={false} variant={encryptionAvailable ? 'success' : 'warning'}>
              {encryptionAvailable ? <ShieldCheckIcon /> : <ShieldAlertIcon />}
              {encryptionAvailable ? 'Encrypted' : 'Encryption unavailable'}
            </Badge>
          ) : null}
          {!(view && entries.length === 0 && encryptionAvailable) ? (
            <Button
              disabled={busy || !canAdd}
              ink={true}
              onClick={openAddDialog}
              size="sm"
              type="button"
            >
              <PlusIcon />
              Add secret
            </Button>
          ) : null}
        </>
      }
      description="Store credentials encrypted with your operating system’s keychain. Values are never displayed in plain text after saving."
      icon={<KeyRoundIcon />}
      title="Secrets"
    >
      {error ? (
        <SettingsAlert
          action={
            !view ? (
              <Button ink={false} onClick={refresh} size="sm" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}

      {notice ? (
        <SettingsAlert role="status" variant="success">
          {notice}
        </SettingsAlert>
      ) : null}

      {busy && !view ? (
        <div className="flex justify-center py-12" role="status">
          <Spinner className="size-5 text-text-tertiary" />
          <span className="sr-only">Loading secrets</span>
        </div>
      ) : null}

      {view && !encryptionAvailable ? (
        <SettingsAlert title="Credential encryption unavailable" variant="warning">
          Operating system credential encryption is unavailable on this device. Mico never stores
          secrets in plain text, so new secrets cannot be saved until OS keychain encryption is
          available.
        </SettingsAlert>
      ) : null}

      {view ? (
        <SettingsSectionCard
          aria-label="Stored secrets"
          contentClassName="overflow-hidden rounded-xl"
          padded={false}
        >
          <div className="flex flex-wrap items-center gap-2.5 border-b border-border-hairline bg-surface-well px-4 py-3">
            <InputGroup
              className="min-w-44 flex-1 border-border-subtle bg-surface-primary shadow-none"
              ink={false}
            >
              <InputGroupAddon align="inline-start">
                <SearchIcon className="size-3.5 text-text-tertiary" />
              </InputGroupAddon>
              <InputGroupInput
                aria-label="Search secrets"
                className="[&::-webkit-search-cancel-button]:appearance-none"
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter secrets..."
                type="search"
                value={query}
              />
              {query ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    aria-label="Clear search"
                    onClick={() => setQuery('')}
                    size="icon-xs"
                  >
                    <XIcon aria-hidden="true" className="size-3" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            <Badge
              className="border-border-hairline bg-surface-primary font-mono text-[11px] text-text-secondary tabular-nums"
              ink={false}
              size="sm"
              variant="outline"
            >
              {entries.length} / {MAX_SECRETS} secrets
            </Badge>
            <IconTooltipButton
              className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              disabled={busy}
              icon={<RefreshCwIcon />}
              ink={false}
              label="Refresh secrets"
              onClick={refresh}
              size="icon-sm"
              variant="ghost"
            />
          </div>

          {entries.length === 0 ? (
            <Empty className="border-0 py-10" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <KeyRoundIcon />
                </EmptyMedia>
                <EmptyTitle>No secrets stored</EmptyTitle>
                <EmptyDescription>
                  Add API tokens or credentials to keep them encrypted in your system keychain.
                </EmptyDescription>
              </EmptyHeader>
              {encryptionAvailable ? (
                <EmptyContent>
                  <Button
                    disabled={busy}
                    ink={true}
                    onClick={openAddDialog}
                    size="sm"
                    type="button"
                  >
                    <PlusIcon />
                    Add secret
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : filteredEntries.length === 0 ? (
            <Empty className="border-0 py-8" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <SearchIcon />
                </EmptyMedia>
                <EmptyTitle>No matching secrets</EmptyTitle>
                <EmptyDescription>No stored credentials match “{query.trim()}”.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  ink={false}
                  onClick={() => setQuery('')}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Clear search
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <ul className="divide-y divide-border-hairline">
              {filteredEntries.map((entry) => (
                <li
                  className="flex items-start justify-between gap-4 px-4 py-3.5 transition-colors duration-150 ease-out hover:bg-surface-hover motion-reduce:transition-none"
                  key={entry.id}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span
                      aria-hidden="true"
                      className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-surface text-brand [&_svg]:size-4"
                    >
                      <KeyRoundIcon />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13px] font-medium text-text-primary wrap-anywhere">
                          {entry.name}
                        </span>
                        <Badge
                          className="font-mono text-[11px] text-text-secondary tabular-nums"
                          ink={false}
                          size="sm"
                          variant="secondary"
                        >
                          {entry.hint || '••••'}
                        </Badge>
                      </div>
                      {entry.description ? (
                        <p className="mt-0.5 text-xs leading-relaxed text-text-secondary wrap-anywhere">
                          {entry.description}
                        </p>
                      ) : null}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-text-tertiary tabular-nums">
                        <span>Updated {formatUpdatedDate(entry.updatedAt)}</span>
                        {entry.usedBy && entry.usedBy.length > 0 ? (
                          <>
                            <span aria-hidden="true">·</span>
                            {entry.usedBy.map((consumer) => (
                              <Badge
                                className="border-border-hairline bg-surface-well font-normal text-text-secondary"
                                ink={false}
                                key={`${consumer.kind}:${consumer.id}`}
                                size="sm"
                                variant="outline"
                              >
                                {consumer.kind === 'provider' ? 'Provider' : 'MCP'}: {consumer.name}
                              </Badge>
                            ))}
                          </>
                        ) : (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Unused</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <IconTooltipButton
                      className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                      disabled={busy || !encryptionAvailable}
                      icon={<PencilIcon />}
                      ink={false}
                      label={`Rotate or edit ${entry.name}`}
                      onClick={() => openEditDialog(entry)}
                      size="icon-sm"
                      tooltip="Rotate / Edit"
                    />
                    <IconTooltipButton
                      className="rounded-lg text-text-secondary hover:bg-danger-surface hover:text-danger"
                      disabled={busy}
                      icon={<Trash2Icon />}
                      ink={false}
                      label={`Remove ${entry.name}`}
                      onClick={() => setRemoving(entry)}
                      size="icon-sm"
                      tooltip="Remove"
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SettingsSectionCard>
      ) : null}

      {editor ? (
        <SecretEditorDialog
          editor={editor}
          error={dialogError}
          existingEntries={entries}
          key={editor.mode === 'edit' ? editor.entry.id : 'add'}
          onClose={closeEditor}
          onSave={handleSave}
          saving={busy}
        />
      ) : null}

      {removing ? (
        <AlertDialog
          onOpenChange={(open) => {
            if (!open && !busy) setRemoving(null)
          }}
          open
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove secret?</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                This permanently removes{' '}
                <span className="font-mono font-medium text-text-primary">{removing.name}</span>{' '}
                from your encrypted vault on this device.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {removing.usedBy && removing.usedBy.length > 0 ? (
              <SettingsAlert title="In use by active integrations" variant="warning">
                <p>
                  Removing this secret will break authentication for the following{' '}
                  {removing.usedBy.length === 1 ? 'integration' : 'integrations'}:
                </p>
                <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs">
                  {removing.usedBy.map((consumer) => (
                    <li key={`${consumer.kind}:${consumer.id}`}>
                      <span className="font-medium text-text-primary">
                        {consumer.kind === 'provider' ? 'Provider' : 'MCP'}: {consumer.name}
                      </span>
                    </li>
                  ))}
                </ul>
              </SettingsAlert>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} ink={false}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                ink={false}
                onClick={(event) => {
                  event.preventDefault()
                  void handleRemove(removing)
                }}
                variant="destructive"
              >
                {busy ? <Spinner /> : null}
                Remove secret
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </SettingsPageShell>
  )
}

export { SecretsSettings }
