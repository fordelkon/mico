import {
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
  EmptyTitle,
  Input,
  Textarea
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  MAX_REFERENCE_CHARS,
  MAX_REFERENCES,
  type PinnedReference
} from '@shared/ipc/schemas/workspace-settings'
import { FilePlus2, Plus, Trash2 } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsRowsSkeleton } from '../settings-shell'
import { withProjectSettings } from './project-options'

type KeyedReference = PinnedReference & {
  id: string
}

function withReferenceIds(references: readonly PinnedReference[]): KeyedReference[] {
  return references.map((reference) => ({
    ...reference,
    id: crypto.randomUUID()
  }))
}

function PinnedReferences({
  project,
  onClose
}: {
  project: WorkspaceProject
  onClose: () => void
}): React.JSX.Element {
  const { value, patch, saving, error, reload } = usePreferences('workspace')
  const [draft, setDraft] = React.useState<KeyedReference[]>()
  const [issue, setIssue] = React.useState<string>()
  const [picking, setPicking] = React.useState(false)

  const persistedReferences = React.useMemo(
    () => value?.projects.find(({ id }) => id === project.id)?.references ?? [],
    [project.id, value]
  )
  const initialKeyedItems = React.useMemo(
    () => withReferenceIds(persistedReferences),
    [persistedReferences]
  )
  const items = draft ?? initialKeyedItems
  const count = items.reduce((sum, item) => sum + item.content.length, 0)
  const overLimit = count > MAX_REFERENCE_CHARS
  const usagePercent = Math.min(100, (count / MAX_REFERENCE_CHARS) * 100)
  const showMeter = overLimit || usagePercent >= 75
  const full = items.length >= MAX_REFERENCES
  const hasEmptyFields = items.some((item) => !item.name.trim() || !item.content.trim())
  const invalid = overLimit || hasEmptyFields

  const importFiles = async (): Promise<void> => {
    setPicking(true)
    setIssue(undefined)
    try {
      const picked = await desktopApi.attachments.pickCodeDocuments()
      if (!picked.length) return
      if (items.length + picked.length > MAX_REFERENCES) {
        setIssue(`Choose fewer files. A workspace can have up to ${MAX_REFERENCES} references.`)
        return
      }
      if (count + picked.reduce((sum, file) => sum + file.text.length, 0) > MAX_REFERENCE_CHARS) {
        setIssue('Those files exceed the workspace limit. Add a shorter excerpt as a note.')
        return
      }
      setDraft([
        ...items,
        ...picked.map(({ name, text }) => ({
          id: crypto.randomUUID(),
          name: name.slice(0, 255),
          content: text
        }))
      ])
    } catch {
      setIssue('Could not read the selected files. Choose smaller text files and try again.')
    } finally {
      setPicking(false)
    }
  }

  const addNote = (): void => {
    setIssue(undefined)
    setDraft([...items, { id: crypto.randomUUID(), name: '', content: '' }])
  }

  const save = async (): Promise<void> => {
    if (!value || !draft || invalid) return
    const references: PinnedReference[] = draft.map(({ name, content }) => ({ name, content }))
    if (
      await patch((current) => ({
        projects: withProjectSettings(current, project.id, { references }).projects
      }))
    ) {
      onClose()
    }
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-xl">
        <DialogHeader className="pb-4">
          <DialogTitle className="truncate font-serif text-xl font-semibold tracking-heading text-text-primary">
            Pinned references for {project.name}
          </DialogTitle>
          <DialogDescription>
            Saved snapshots are sent on every new turn in this workspace. Remove secrets before
            saving.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <SettingsAlert
            action={
              !value ? (
                <Button ink={false} onClick={reload} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              ) : undefined
            }
            className="mb-3 shrink-0"
          >
            {error}
          </SettingsAlert>
        ) : null}
        {!value && !error ? (
          <SettingsRowsSkeleton className="-mx-(--dialog-p)" label="Loading references" rows={2} />
        ) : null}
        {value ? (
          <fieldset className="flex min-h-0 min-w-0 flex-1 flex-col" disabled={saving || picking}>
            {items.length > 0 ? (
              <div className="flex shrink-0 flex-wrap items-center gap-2 pb-3">
                <Button
                  disabled={full}
                  ink={false}
                  onClick={() => void importFiles()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <FilePlus2 aria-hidden="true" />
                  Import files
                </Button>
                <Button
                  disabled={full}
                  ink={false}
                  onClick={addNote}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Plus aria-hidden="true" />
                  Add note
                </Button>
              </div>
            ) : null}
            {issue ? <SettingsAlert className="mb-3 shrink-0">{issue}</SettingsAlert> : null}
            <DialogBody className="-mx-(--dialog-p) px-(--dialog-p) py-1">
              {!items.length ? (
                <Empty className="border-0 bg-transparent py-8" ink={false}>
                  <EmptyHeader>
                    <EmptyTitle>No pinned references</EmptyTitle>
                    <EmptyDescription>
                      Pin a project brief, design spec, or short note.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent className="flex-row justify-center gap-2">
                    <Button
                      disabled={full}
                      ink={false}
                      onClick={() => void importFiles()}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <FilePlus2 aria-hidden="true" />
                      Import files
                    </Button>
                    <Button
                      disabled={full}
                      ink={false}
                      onClick={addNote}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      <Plus aria-hidden="true" />
                      Add note
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <div className="divide-y divide-border-hairline">
                  {items.map((item, index) => {
                    const change = (patch: Partial<PinnedReference>): void => {
                      setDraft(
                        items.map((entry) =>
                          entry.id === item.id ? { ...entry, ...patch } : entry
                        )
                      )
                    }

                    return (
                      <div className="space-y-2.5 py-3.5 first:pt-0 last:pb-0" key={item.id}>
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="w-5 shrink-0 text-right text-xs text-text-tertiary tabular-nums"
                          >
                            {index + 1}.
                          </span>
                          <Input
                            aria-label={`Reference ${index + 1} name`}
                            className="h-8 flex-1"
                            ink={false}
                            maxLength={255}
                            onChange={(event) => change({ name: event.target.value })}
                            placeholder="Reference name"
                            value={item.name}
                          />
                          <Button
                            aria-label={`Remove reference ${index + 1}`}
                            className="shrink-0 rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-ll-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
                            ink={false}
                            onClick={() => setDraft(items.filter((entry) => entry.id !== item.id))}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <Trash2 aria-hidden="true" className="size-3.5" />
                          </Button>
                        </div>
                        <Textarea
                          aria-label={`Reference ${index + 1} text`}
                          className="max-h-56 min-h-24 text-[13px]"
                          ink={false}
                          maxLength={MAX_REFERENCE_CHARS}
                          onChange={(event) => change({ content: event.target.value })}
                          placeholder="Add a short reference…"
                          value={item.content}
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </DialogBody>
            {showMeter || invalid ? (
              <div className="shrink-0 space-y-1.5 pt-3">
                {invalid ? (
                  <p className="text-xs text-danger" role="alert">
                    {overLimit
                      ? 'Shorten references to fit within the workspace limit.'
                      : 'Add a name and text to each reference.'}
                  </p>
                ) : null}
                {showMeter ? (
                  <>
                    <p
                      className={
                        overLimit
                          ? 'text-xs text-danger tabular-nums'
                          : 'text-xs text-text-secondary tabular-nums'
                      }
                      role="status"
                    >
                      {count.toLocaleString()} / {MAX_REFERENCE_CHARS.toLocaleString()} characters
                    </p>
                    <div
                      aria-label={`Pinned references character limit: ${count.toLocaleString()} of ${MAX_REFERENCE_CHARS.toLocaleString()} characters`}
                      aria-valuemax={MAX_REFERENCE_CHARS}
                      aria-valuemin={0}
                      aria-valuenow={Math.min(count, MAX_REFERENCE_CHARS)}
                      className="h-1.5 w-full overflow-hidden rounded-none bg-surface-well-strong"
                      role="progressbar"
                    >
                      <div
                        className={`h-full rounded-none transition-[width,background-color] duration-150 ease-ll-out motion-reduce:transition-none ${
                          overLimit ? 'bg-danger' : usagePercent >= 85 ? 'bg-warning' : 'bg-brand'
                        }`}
                        style={{ width: `${usagePercent}%` }}
                      />
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </fieldset>
        ) : null}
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
          <Button
            disabled={!draft || invalid || saving || picking}
            ink={true}
            onClick={() => void save()}
            size="sm"
            type="button"
          >
            Save references
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { PinnedReferences }
