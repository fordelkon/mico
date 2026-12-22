import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Spinner,
  Textarea
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  MAX_REFERENCE_CHARS,
  MAX_REFERENCES,
  type PinnedReference
} from '@shared/ipc/schemas/workspace-settings'
import { FilePlus2, Pin, Plus, Trash2 } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert } from '../settings-shell'
import { withProjectSettings } from './project-options'

function PinnedReferences({
  project,
  onClose
}: {
  project: WorkspaceProject
  onClose: () => void
}): React.JSX.Element {
  const { value, update, saving, error, reload } = usePreferences('workspace')
  const [draft, setDraft] = React.useState<PinnedReference[]>()
  const [issue, setIssue] = React.useState<string>()
  const [picking, setPicking] = React.useState(false)

  const items = draft ?? value?.projects.find(({ id }) => id === project.id)?.references ?? []
  const count = items.reduce((sum, item) => sum + item.content.length, 0)
  const overLimit = count > MAX_REFERENCE_CHARS
  const usagePercent = Math.min(100, (count / MAX_REFERENCE_CHARS) * 100)
  const full = items.length >= MAX_REFERENCES
  const invalid = overLimit || items.some((item) => !item.name.trim() || !item.content.trim())

  const importFiles = async (): Promise<void> => {
    setPicking(true)
    setIssue(undefined)
    try {
      const picked = await window.api.attachments.pickCodeDocuments()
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
        ...picked.map(({ name, text }) => ({ name: name.slice(0, 255), content: text }))
      ])
    } catch {
      setIssue('Could not read the selected files. Choose smaller text files and try again.')
    } finally {
      setPicking(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!value || !draft || invalid) return
    if (await update(withProjectSettings(value, project.id, { references: draft }))) {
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
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="truncate pr-6">Pinned references · {project.name}</DialogTitle>
          <DialogDescription>
            Saved snapshots are sent to the model on every new turn in this workspace. They stay
            unchanged when files change. Remove secrets before saving.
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
          >
            {error}
          </SettingsAlert>
        ) : null}
        {!value && !error ? (
          <div className="flex min-h-32 items-center justify-center">
            <Spinner aria-label="Loading references" />
          </div>
        ) : null}
        {value ? (
          <fieldset
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-3"
            disabled={saving || picking}
          >
            <div className="flex flex-wrap items-center gap-2">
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
                onClick={() => {
                  setIssue(undefined)
                  setDraft([...items, { name: '', content: '' }])
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                <Plus aria-hidden="true" />
                Add note
              </Button>
              <Badge
                className="ml-auto border-border-subtle/80 bg-surface-secondary/50 font-mono text-[11px] text-text-secondary tabular-nums"
                ink={false}
                size="sm"
                variant="outline"
              >
                {items.length} / {MAX_REFERENCES} references
              </Badge>
            </div>
            {issue ? <SettingsAlert>{issue}</SettingsAlert> : null}
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-0.5 py-0.5">
              {!items.length ? (
                <Empty
                  className="rounded-xl border border-dashed border-border-subtle/80 bg-surface-secondary/25 py-8"
                  ink={false}
                >
                  <EmptyHeader>
                    <EmptyMedia
                      className="size-9 rounded-xl bg-surface-secondary text-text-tertiary"
                      ink={false}
                      variant="icon"
                    >
                      <Pin aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyTitle>No pinned references</EmptyTitle>
                    <EmptyDescription>
                      Pin a project brief, a design spec or a note.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : null}
              {items.map((item, index) => {
                const change = (patch: Partial<PinnedReference>): void => {
                  setDraft(
                    items.map((entry, itemIndex) =>
                      itemIndex === index ? { ...entry, ...patch } : entry
                    )
                  )
                }

                return (
                  <div
                    className="space-y-2.5 rounded-xl border border-border-subtle/80 bg-surface-secondary/35 p-3"
                    key={index}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border-subtle/80 bg-surface-primary font-mono text-[11px] font-medium text-text-secondary tabular-nums"
                      >
                        {index + 1}
                      </span>
                      <Input
                        aria-label={`Reference ${index + 1} name`}
                        className="h-8 flex-1 bg-surface-primary"
                        ink={false}
                        maxLength={255}
                        onChange={(event) => change({ name: event.target.value })}
                        placeholder="Reference name"
                        value={item.name}
                      />
                      <Button
                        aria-label={`Remove reference ${index + 1}`}
                        className="size-7 shrink-0 rounded-lg text-text-tertiary transition-[background-color,color] duration-150 ease-out hover:bg-danger-surface hover:text-danger motion-reduce:transition-none"
                        ink={false}
                        onClick={() =>
                          setDraft(items.filter((_, itemIndex) => itemIndex !== index))
                        }
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" />
                      </Button>
                    </div>
                    <Textarea
                      aria-label={`Reference ${index + 1} text`}
                      className="max-h-56 min-h-24 bg-surface-primary font-mono text-xs"
                      ink={false}
                      maxLength={MAX_REFERENCE_CHARS}
                      onChange={(event) => change({ content: event.target.value })}
                      placeholder="Add a short reference..."
                      value={item.content}
                    />
                  </div>
                )
              })}
            </div>
            <div className="space-y-1.5 pt-1">
              <p
                className={overLimit ? 'text-xs text-danger' : 'text-xs text-text-secondary'}
                role="status"
              >
                <span className="font-mono tabular-nums">
                  {count.toLocaleString()} / {MAX_REFERENCE_CHARS.toLocaleString()}
                </span>{' '}
                characters
                {invalid
                  ? overLimit
                    ? ' · Shorten the references to save.'
                    : ' · Add a name and text to each reference.'
                  : ''}
              </p>
              <div
                aria-hidden="true"
                className="h-1.5 w-full overflow-hidden rounded-full bg-surface-secondary"
              >
                <div
                  className={`h-full rounded-full transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none ${
                    overLimit ? 'bg-danger' : usagePercent >= 85 ? 'bg-warning' : 'bg-brand'
                  }`}
                  style={{ width: `${usagePercent}%` }}
                />
              </div>
            </div>
          </fieldset>
        ) : null}
        <DialogFooter>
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
