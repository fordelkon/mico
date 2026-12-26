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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import { MAX_SECRETS } from '@shared/ipc/schemas/secrets'
import {
  ChevronRightIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  XIcon
} from 'lucide-react'
import type * as React from 'react'

import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { SecretEditorDialog } from './secret-editor-dialog'
import { useSecretsSettings } from './use-secrets-settings'

const SECRETS_VISIBLE_CAP = 10

function SecretsSettings(): React.JSX.Element {
  const {
    view,
    busy,
    error,
    notice,
    query,
    setQuery,
    showAllSecrets,
    toggleShowAllSecrets,
    editor,
    dialogError,
    removing,
    setRemoving,
    refresh,
    openAddDialog,
    openEditDialog,
    closeEditor,
    handleSave,
    handleRemove
  } = useSecretsSettings()

  const entries = view?.entries ?? []
  const encryptionAvailable = view?.encryptionAvailable ?? false
  const canAdd = Boolean(view && encryptionAvailable && entries.length < MAX_SECRETS)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredEntries = normalizedQuery
    ? entries.filter((entry) =>
        `${entry.name} ${entry.description}`.toLocaleLowerCase().includes(normalizedQuery)
      )
    : entries
  const visibleEntries = showAllSecrets
    ? filteredEntries
    : filteredEntries.slice(0, SECRETS_VISIBLE_CAP)
  const hiddenEntriesCount = filteredEntries.length - visibleEntries.length

  return (
    <SettingsPageShell
      actions={
        <>
          {view && !encryptionAvailable ? (
            <Badge ink={false} variant="warning">
              Encryption unavailable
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
      description="Store encrypted API keys and tokens in your operating system keychain."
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
        <SettingsSectionCard aria-label="Loading secrets" padded={false}>
          <SettingsRowsSkeleton label="Loading secrets" />
        </SettingsSectionCard>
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
          anchorId="settings-secrets-list"
          aria-label="Stored secrets"
          contentClassName="overflow-hidden rounded-xl"
          padded={false}
        >
          {entries.length > 0 ? (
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
                  placeholder="Filter secrets…"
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
          ) : null}

          {entries.length === 0 ? (
            <Empty className="border-0 py-10" ink={false}>
              <EmptyHeader>
                <EmptyTitle>No secrets stored</EmptyTitle>
                <EmptyDescription>
                  Save API tokens and credentials to reuse them in providers and MCP servers.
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
              {visibleEntries.map((entry) => {
                const canEdit = !busy && encryptionAvailable
                const consumers =
                  entry.usedBy && entry.usedBy.length > 0
                    ? entry.usedBy
                        .map(
                          (consumer) =>
                            `${consumer.kind === 'provider' ? 'Provider' : 'MCP'}: ${consumer.name}`
                        )
                        .join(', ')
                    : null

                return (
                  <li
                    className={
                      canEdit
                        ? 'group/secret-row flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 ease-ll-out hover:bg-surface-hover/60 motion-reduce:transition-none'
                        : 'flex items-center justify-between gap-3 px-4 py-3'
                    }
                    key={entry.id}
                    onClick={(event) => {
                      if (event.target instanceof Element && event.target.closest('button')) return
                      if (canEdit) openEditDialog(entry)
                    }}
                  >
                    <button
                      aria-label={`Edit ${entry.name}`}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default"
                      disabled={!canEdit}
                      onClick={() => openEditDialog(entry)}
                      type="button"
                    >
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                          <span className="font-mono text-[13px] font-medium text-text-primary wrap-anywhere">
                            {entry.name}
                          </span>
                          <span className="font-mono text-xs text-text-tertiary tabular-nums">
                            {entry.hint || '••••'}
                          </span>
                        </span>
                        {entry.description ? (
                          <span className="block text-xs leading-relaxed text-text-secondary wrap-anywhere">
                            {entry.description}
                          </span>
                        ) : null}
                        {consumers ? (
                          <span className="block text-xs text-text-tertiary wrap-anywhere">
                            Used by {consumers}
                          </span>
                        ) : null}
                      </span>
                      {canEdit ? (
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary transition-colors duration-150 ease-ll-out group-hover/secret-row:text-text-secondary motion-reduce:transition-none"
                        />
                      ) : null}
                    </button>
                    <div className="flex shrink-0 items-center">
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
                )
              })}
              {filteredEntries.length > SECRETS_VISIBLE_CAP ? (
                <li className="flex justify-center px-4 py-2">
                  <Button
                    ink={false}
                    onClick={toggleShowAllSecrets}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {showAllSecrets ? 'Show less' : `Show more (${hiddenEntriesCount})`}
                  </Button>
                </li>
              ) : null}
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
                from your keychain on this device.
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
            {dialogError ? <SettingsAlert>{dialogError}</SettingsAlert> : null}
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
