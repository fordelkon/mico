import {
  MAX_MEMORY_CONTENT_BYTES,
  type MemoryEnforcement,
  type MemoryKnowledgeClass,
  type MemoryVerificationState,
  utf8ByteLength
} from '@mico/protocol'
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
  Input,
  RadioSelect,
  Textarea,
  Toggle
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import {
  MemoryClauseListSchema,
  type MemoryItem,
  type MemoryRequest,
  type MemoryVersionView
} from '@shared/ipc/schemas/memory'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAlert, SettingsHelpTip } from '../settings-shell'
import { MemoryEditorDetails } from './memory-editor-details'
import { formatTimestamp, MemoryEvidence } from './memory-evidence'
import { MemoryConditions } from './memory-record-card'

const MAX_CONTENT_BYTES = MAX_MEMORY_CONTENT_BYTES

const categories = [
  { value: 'user', label: 'Preference' },
  { value: 'feedback', label: 'Feedback' },
  { value: 'project', label: 'Project' },
  { value: 'reference', label: 'Reference' }
] as const

const statusOptions: readonly SegmentedOption<MemoryVerificationState>[] = [
  { value: 'verified', label: 'Verified' },
  { value: 'unverified', label: 'Unverified' },
  { value: 'rejected', label: 'Rejected' }
]

function parseClauses(raw: string) {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const parsed = MemoryClauseListSchema.safeParse(lines)
  if (parsed.success) return { lines: parsed.data, error: undefined }
  const messages = parsed.error.issues.map((issue) => {
    if (issue.code !== 'too_big') return 'Check each entry and try again.'
    return issue.path.length
      ? `Keep each entry to ${issue.maximum} characters or fewer.`
      : `Use at most ${issue.maximum} entries.`
  })
  return { lines, error: [...new Set(messages)].join(' ') }
}

function slugifyMemoryKey(rawSummary: string): string {
  return rawSummary
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

interface MemoryEditorProps {
  item?: MemoryItem
  projectId?: string
  workspaceName?: string
  busy: boolean
  error?: string
  onCancel: () => void
  onSave: (request: Extract<MemoryRequest, { action: 'save' }>) => void
}

function MemoryEditor({
  item,
  projectId,
  workspaceName,
  busy,
  error,
  onCancel,
  onSave
}: MemoryEditorProps): React.JSX.Element {
  const [scope, setScope] = React.useState<MemoryItem['scope']>(item?.scope ?? 'user')
  const [category, setCategory] = React.useState<MemoryItem['category']>(item?.category ?? 'user')
  const [key, setKey] = React.useState(item?.key ?? '')
  const [keyEditedManually, setKeyEditedManually] = React.useState(Boolean(item))
  const [summary, setSummary] = React.useState(item?.summary ?? '')
  const [content, setContent] = React.useState(item?.content ?? '')
  const [pinned, setPinned] = React.useState(Boolean(item?.pinned))
  const [verificationState, setVerificationState] = React.useState<MemoryVerificationState>(
    item?.verificationState ?? (item ? 'unverified' : 'verified')
  )
  const [knowledgeClass, setKnowledgeClass] = React.useState<'' | MemoryKnowledgeClass>(
    item?.knowledgeClass ?? ''
  )
  const [enforcement, setEnforcement] = React.useState<'' | MemoryEnforcement>(
    item?.enforcement ?? ''
  )
  const [conditionsText, setConditionsText] = React.useState((item?.conditions ?? []).join('\n'))
  const [exceptionsText, setExceptionsText] = React.useState((item?.exceptions ?? []).join('\n'))
  const [sourceQuote, setSourceQuote] = React.useState(item?.sourceQuote ?? '')
  const [comparing, setComparing] = React.useState(false)
  const [comparisonError, setComparisonError] = React.useState<string>()
  const [savedVersion, setSavedVersion] = React.useState<MemoryVersionView>()

  const pinnedToggleId = React.useId()

  const contentBytes = React.useMemo(() => utf8ByteLength(content), [content])
  const overLimit = contentBytes > MAX_CONTENT_BYTES
  const byteRatio = Math.min(100, (contentBytes / MAX_CONTENT_BYTES) * 100)
  const showByteMeter = overLimit || byteRatio >= 80
  const nearLimit = !overLimit && byteRatio >= 85
  const { lines: parsedConditions, error: conditionsError } = parseClauses(conditionsText)
  const { lines: parsedExceptions, error: exceptionsError } = parseClauses(exceptionsText)
  const canSubmit =
    !busy &&
    !comparing &&
    Boolean(key.trim()) &&
    Boolean(summary.trim()) &&
    Boolean(content.trim()) &&
    !overLimit &&
    !conditionsError &&
    !exceptionsError
  const advancedCustomizedCount =
    (knowledgeClass !== '' ? 1 : 0) +
    (enforcement !== '' ? 1 : 0) +
    (parsedConditions.length > 0 ? 1 : 0) +
    (parsedExceptions.length > 0 ? 1 : 0) +
    (sourceQuote.trim().length > 0 ? 1 : 0)

  const compareSaved = async (): Promise<void> => {
    if (!item || comparing) return
    setComparing(true)
    setComparisonError(undefined)
    try {
      const result = await desktopApi.memory.manage({
        action: 'history',
        projectId,
        scope: item.scope,
        key: item.key,
        limit: 1
      })
      const latest = result.kind === 'history' ? result.versions[0] : undefined
      if (!latest || latest.supersededAt !== null) {
        setComparisonError('This memory is no longer active. Your draft is still here.')
      } else if (latest.revision <= item.revision) {
        setComparisonError('No newer version was found. Your draft is still here.')
      } else {
        setSavedVersion(latest)
      }
    } catch (reason) {
      setComparisonError(cleanIpcMessage(reason, 'Could not load the saved version. Try again.'))
    } finally {
      setComparing(false)
    }
  }

  const saveDraft = (expectedRevision: number): void => {
    if (!canSubmit) return
    const trimmedQuote = sourceQuote.trim()
    const request: Extract<MemoryRequest, { action: 'save' }> = {
      action: 'save',
      scope,
      key,
      category,
      summary: summary.trim(),
      content,
      expectedRevision,
      pinned,
      verificationState,
      knowledgeClass: knowledgeClass || null,
      enforcement: enforcement || null,
      conditions: parsedConditions,
      exceptions: parsedExceptions,
      sourceQuote: trimmedQuote.length > 0 ? trimmedQuote : null
    }
    setComparisonError(undefined)
    setSavedVersion(undefined)
    onSave(request)
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!savedVersion) saveDraft(item?.revision ?? 0)
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
      open
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {item ? 'Edit memory' : 'Add memory'}
          </DialogTitle>
          <DialogDescription>
            {item
              ? 'Saving keeps previous versions available in history.'
              : 'User memories apply across workspaces. Project memories stay in this workspace.'}
          </DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit}>
          <DialogBody className="-mx-(--dialog-p) flex min-w-0 flex-col gap-4 px-(--dialog-p) py-1">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field disabled={busy || Boolean(item) || !workspaceName}>
                <FieldLabel>Scope</FieldLabel>
                <RadioSelect<MemoryItem['scope']>
                  aria-label="Scope"
                  className="w-full max-w-full justify-between [&_span]:truncate"
                  disabled={busy || Boolean(item) || !workspaceName}
                  ink={false}
                  onValueChange={setScope}
                  options={[
                    { value: 'user', label: 'User' },
                    {
                      value: 'project',
                      label: (
                        <span className="block max-w-44 truncate">
                          {workspaceName ?? 'No workspace'}
                        </span>
                      )
                    }
                  ]}
                  value={scope}
                />
              </Field>
              <Field disabled={busy}>
                <FieldLabel>Category</FieldLabel>
                <RadioSelect
                  aria-label="Category"
                  className="w-full max-w-full justify-between [&_span]:truncate"
                  disabled={busy}
                  ink={false}
                  onValueChange={setCategory}
                  options={categories}
                  value={category}
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="memory-summary">Summary</FieldLabel>
              <Input
                disabled={busy}
                id="memory-summary"
                ink={false}
                maxLength={160}
                onChange={(event) => {
                  const nextSummary = event.target.value
                  setSummary(nextSummary)
                  if (!item && !keyEditedManually) {
                    setKey(slugifyMemoryKey(nextSummary))
                  }
                }}
                placeholder="Use pnpm for dependencies."
                required
                value={summary}
              />
            </Field>

            <Field>
              <div className="flex items-center gap-1.5">
                <FieldLabel htmlFor="memory-key">Key</FieldLabel>
                {!item ? (
                  <SettingsHelpTip
                    content="Unique lowercase name. A project key overrides the same user key during recall."
                    label="About memory key"
                  />
                ) : null}
              </div>
              <Input
                className={
                  item
                    ? 'bg-surface-well font-mono text-xs text-text-secondary'
                    : 'font-mono text-xs'
                }
                disabled={busy}
                id="memory-key"
                ink={false}
                maxLength={64}
                onChange={(event) => {
                  setKeyEditedManually(true)
                  setKey(event.target.value)
                }}
                pattern="[a-z0-9][a-z0-9._-]*"
                placeholder="package-manager"
                readOnly={Boolean(item)}
                required
                title="Start with a lowercase letter or number. Use lowercase letters, numbers, periods, underscores, or hyphens."
                value={key}
              />
              {!item ? (
                <p className="text-[12px] leading-[1.45] text-text-tertiary">
                  Auto-derived from summary. Edit to customize.
                </p>
              ) : null}
            </Field>

            <Field invalid={overLimit}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="memory-content">Content</FieldLabel>
                  <SettingsHelpTip
                    content="Keep passwords and API keys out of memory."
                    label="About memory content"
                  />
                </div>
                {showByteMeter ? (
                  <span
                    className={
                      overLimit
                        ? 'text-xs text-danger tabular-nums'
                        : nearLimit
                          ? 'text-xs text-warning tabular-nums'
                          : 'text-xs text-text-tertiary tabular-nums'
                    }
                    id="memory-size"
                  >
                    {contentBytes.toLocaleString()} / {MAX_CONTENT_BYTES.toLocaleString()} bytes
                  </span>
                ) : null}
              </div>
              <Textarea
                aria-describedby={showByteMeter ? 'memory-size' : undefined}
                aria-invalid={overLimit}
                className="min-h-28 text-[13px] leading-relaxed"
                disabled={busy}
                id="memory-content"
                ink={false}
                onChange={(event) => setContent(event.target.value)}
                placeholder="Write durable context, preferences, or project conventions…"
                required
                value={content}
              />
              {showByteMeter ? (
                <div
                  aria-label={`Memory content size: ${contentBytes.toLocaleString()} of ${MAX_CONTENT_BYTES.toLocaleString()} bytes`}
                  aria-valuemax={MAX_CONTENT_BYTES}
                  aria-valuemin={0}
                  aria-valuenow={Math.min(contentBytes, MAX_CONTENT_BYTES)}
                  className="h-1.5 w-full overflow-hidden rounded-none bg-surface-well-strong"
                  role="progressbar"
                >
                  <div
                    className={
                      overLimit
                        ? 'h-full rounded-none bg-danger transition-[width,background-color] duration-150 ease-ll-out motion-reduce:transition-none'
                        : nearLimit
                          ? 'h-full rounded-none bg-warning transition-[width,background-color] duration-150 ease-ll-out motion-reduce:transition-none'
                          : 'h-full rounded-none bg-brand/75 transition-[width,background-color] duration-150 ease-ll-out motion-reduce:transition-none'
                    }
                    style={{ width: `${byteRatio}%` }}
                  />
                </div>
              ) : null}
            </Field>

            <div className="flex items-center justify-between gap-3 border-t border-border-hairline pt-3.5">
              <div className="flex items-center gap-1.5">
                <label
                  className="cursor-pointer text-[13px] font-medium text-text-primary"
                  htmlFor={pinnedToggleId}
                >
                  Always include
                </label>
                <SettingsHelpTip
                  content="Always include this memory ahead of topic-matched entries."
                  label="About always include"
                />
              </div>
              <Toggle
                aria-label="Always include"
                checked={pinned}
                disabled={busy}
                id={pinnedToggleId}
                ink={false}
                onCheckedChange={setPinned}
              />
            </div>

            <Field>
              <FieldLabel>Status</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Status"
                disabled={busy}
                onValueChange={setVerificationState}
                options={statusOptions}
                value={verificationState}
              />
            </Field>

            <MemoryEditorDetails
              busy={busy}
              conditionsError={conditionsError}
              conditionsText={conditionsText}
              customizedCount={advancedCustomizedCount}
              enforcement={enforcement}
              exceptionsError={exceptionsError}
              exceptionsText={exceptionsText}
              knowledgeClass={knowledgeClass}
              onConditionsChange={setConditionsText}
              onEnforcementChange={setEnforcement}
              onExceptionsChange={setExceptionsText}
              onKnowledgeClassChange={setKnowledgeClass}
              onReset={() => {
                setKnowledgeClass('')
                setEnforcement('')
                setConditionsText('')
                setExceptionsText('')
                setSourceQuote('')
              }}
              onSourceQuoteChange={setSourceQuote}
              sourceQuote={sourceQuote}
            />

            {item ? (
              <div className="space-y-1.5 border-t border-border-hairline pt-3 text-xs text-text-secondary">
                <p className="tabular-nums">
                  Version {item.revision} · Updated {formatTimestamp(item.updatedAt)}
                </p>
                <MemoryEvidence identity={item} projectId={projectId} record={item} />
                {item.driftState && (
                  <p>
                    File check · {item.driftState}
                    {item.driftDetail && ` · ${item.driftDetail}`}
                  </p>
                )}
                {item.resolvedFilePath && (
                  <p className="font-mono text-[11px] wrap-anywhere">
                    {item.resolvedFilePath}
                    {item.resolvedSymbol && `#${item.resolvedSymbol}`}
                  </p>
                )}
              </div>
            ) : null}
          </DialogBody>

          {savedVersion ? (
            <section
              aria-label="Saved version"
              className="mt-3 max-h-40 shrink-0 space-y-1.5 overflow-y-auto border-t border-border-hairline pt-3 text-xs text-text-secondary wrap-anywhere select-text"
              tabIndex={0}
            >
              <p className="font-medium text-text-primary" role="status">
                Version {savedVersion.revision} · {savedVersion.summary}
              </p>
              <p className="whitespace-pre-wrap">{savedVersion.content}</p>
              <MemoryConditions record={savedVersion} />
              <p>Saving replaces this version with your draft. You can restore it from history.</p>
            </section>
          ) : error ? (
            <SettingsAlert
              action={
                item ? (
                  <Button
                    disabled={busy || comparing}
                    ink={false}
                    onClick={() => void compareSaved()}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {comparing ? 'Loading…' : 'Compare saved version'}
                  </Button>
                ) : undefined
              }
              className="mt-3 shrink-0"
            >
              {comparisonError ?? error}
            </SettingsAlert>
          ) : null}

          <DialogFooter className="mt-4">
            <Button
              disabled={busy}
              ink={false}
              onClick={onCancel}
              size="sm"
              type="button"
              variant="ghost"
            >
              Cancel
            </Button>
            {savedVersion ? (
              <Button
                disabled={!canSubmit}
                ink={true}
                onClick={() => saveDraft(savedVersion.revision)}
                size="sm"
                type="button"
              >
                Save over version {savedVersion.revision}
              </Button>
            ) : (
              <Button disabled={!canSubmit} ink={true} size="sm" type="submit">
                Save memory
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { MemoryEditor, type MemoryEditorProps }
