import type {
  MemoryEnforcement,
  MemoryKnowledgeClass,
  MemoryVerificationState
} from '@mico/coding-agent/contracts'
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
  FieldDescription,
  FieldLabel,
  Input,
  RadioSelect,
  Textarea,
  Toggle
} from '@mico/ui'
import type { MemoryItem, MemoryRequest } from '@shared/ipc/schemas/memory'
import { FileCode2, Link2 } from 'lucide-react'
import * as React from 'react'

import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsAdvancedDisclosure, SettingsAlert } from '../settings-shell'

const MAX_CONTENT_BYTES = 4096
const MAX_CLAUSES = 8

const categories = [
  { value: 'user', label: 'Preference' },
  { value: 'feedback', label: 'Feedback' },
  { value: 'project', label: 'Project' },
  { value: 'reference', label: 'Reference' }
] as const

const verificationOptions: readonly SegmentedOption<MemoryVerificationState>[] = [
  { value: 'verified', label: 'Verified' },
  { value: 'unverified', label: 'Unverified' },
  { value: 'rejected', label: 'Rejected' }
]

const knowledgeClassOptions: readonly { value: '' | MemoryKnowledgeClass; label: string }[] = [
  { value: '', label: 'Auto (from category)' },
  { value: 'constraint', label: 'Constraint' },
  { value: 'procedural', label: 'Procedural' },
  { value: 'belief', label: 'Belief / Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'episodic', label: 'Episodic' }
]

const enforcementOptions: readonly { value: '' | MemoryEnforcement; label: string }[] = [
  { value: '', label: 'Auto' },
  { value: 'hard_guardrail', label: 'Hard guardrail' },
  { value: 'default_policy', label: 'Default policy' },
  { value: 'soft_style', label: 'Soft style' }
]

function parseClauses(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_CLAUSES)
}

interface MemoryEditorProps {
  item?: MemoryItem
  workspaceName?: string
  busy: boolean
  error?: string
  onCancel: () => void
  onSave: (request: Extract<MemoryRequest, { action: 'save' }>) => void
}

function MemoryEditor({
  item,
  workspaceName,
  busy,
  error,
  onCancel,
  onSave
}: MemoryEditorProps): React.JSX.Element {
  const [scope, setScope] = React.useState<MemoryItem['scope']>(item?.scope ?? 'user')
  const [category, setCategory] = React.useState<MemoryItem['category']>(item?.category ?? 'user')
  const [key, setKey] = React.useState(item?.key ?? '')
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

  const pinnedToggleId = React.useId()
  const conditionsId = React.useId()
  const exceptionsId = React.useId()
  const quoteId = React.useId()

  const contentBytes = React.useMemo(() => new TextEncoder().encode(content).length, [content])
  const overLimit = contentBytes > MAX_CONTENT_BYTES
  const byteRatio = Math.min(100, (contentBytes / MAX_CONTENT_BYTES) * 100)
  const nearLimit = !overLimit && byteRatio >= 85
  const hasMetadata = Boolean(item?.evidence?.length || item?.provenance?.sourceSessionId)
  const canSubmit =
    !busy && Boolean(key.trim()) && Boolean(summary.trim()) && Boolean(content.trim()) && !overLimit

  const parsedConditions = parseClauses(conditionsText)
  const parsedExceptions = parseClauses(exceptionsText)
  const advancedCustomizedCount =
    (knowledgeClass !== '' ? 1 : 0) +
    (enforcement !== '' ? 1 : 0) +
    (parsedConditions.length > 0 ? 1 : 0) +
    (parsedExceptions.length > 0 ? 1 : 0) +
    (sourceQuote.trim().length > 0 ? 1 : 0)

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canSubmit) return
    const trimmedQuote = sourceQuote.trim()
    const request: Extract<MemoryRequest, { action: 'save' }> = {
      action: 'save',
      scope,
      key,
      category,
      summary: summary.trim(),
      content,
      expectedRevision: item?.revision ?? 0,
      pinned,
      verificationState,
      conditions: parsedConditions,
      exceptions: parsedExceptions,
      sourceQuote: trimmedQuote.length > 0 ? trimmedQuote : null
    }
    if (knowledgeClass) request.knowledgeClass = knowledgeClass
    if (enforcement) request.enforcement = enforcement
    onSave(request)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-lg">
        <DialogHeader className="pb-4">
          <DialogTitle className="font-serif text-xl font-semibold tracking-heading text-text-primary">
            {item ? 'Edit memory' : 'Add memory'}
          </DialogTitle>
          <DialogDescription>
            {item
              ? 'Saving creates a new revision and preserves your knowledge classification and guardrails.'
              : 'User memories apply across workspaces. Project memories stay in the selected workspace.'}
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
                  onValueChange={(next) => {
                    setScope(next)
                    setCategory(next)
                  }}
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
              <FieldLabel htmlFor="memory-key">Key</FieldLabel>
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
                onChange={(event) => setKey(event.target.value)}
                pattern="[a-z0-9][a-z0-9._-]*"
                placeholder="package-manager"
                readOnly={Boolean(item)}
                required
                title="Start with a lowercase letter or number. Use lowercase letters, numbers, periods, underscores, or hyphens."
                value={key}
              />
              {!item ? (
                <FieldDescription>
                  Choose a unique lowercase name. A project key overrides the same user key during
                  recall.
                </FieldDescription>
              ) : null}
            </Field>

            <Field>
              <FieldLabel htmlFor="memory-summary">Summary</FieldLabel>
              <Input
                disabled={busy}
                id="memory-summary"
                ink={false}
                maxLength={160}
                onChange={(event) => setSummary(event.target.value)}
                placeholder="Use pnpm for dependencies."
                required
                value={summary}
              />
            </Field>

            <Field invalid={overLimit}>
              <FieldLabel htmlFor="memory-content">Content</FieldLabel>
              <Textarea
                aria-describedby="memory-size"
                aria-invalid={overLimit}
                className="min-h-28 leading-relaxed"
                disabled={busy}
                id="memory-content"
                ink={false}
                onChange={(event) => setContent(event.target.value)}
                placeholder="Write durable context, preferences, or project conventions..."
                required
                value={content}
              />
              <div className="space-y-1.5 pt-0.5">
                <div
                  aria-label={`Memory content size: ${contentBytes.toLocaleString()} of ${MAX_CONTENT_BYTES.toLocaleString()} bytes`}
                  aria-valuemax={MAX_CONTENT_BYTES}
                  aria-valuemin={0}
                  aria-valuenow={Math.min(contentBytes, MAX_CONTENT_BYTES)}
                  className="h-1.5 w-full overflow-hidden rounded-full bg-surface-well-strong"
                  role="progressbar"
                >
                  <div
                    className={
                      overLimit
                        ? 'h-full rounded-full bg-danger transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none'
                        : nearLimit
                          ? 'h-full rounded-full bg-warning transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none'
                          : 'h-full rounded-full bg-brand/75 transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none'
                    }
                    style={{ width: `${byteRatio}%` }}
                  />
                </div>
                <FieldDescription
                  className="flex flex-wrap items-center justify-between gap-2"
                  id="memory-size"
                >
                  <span>Keep passwords and API keys out of memory.</span>
                  <span
                    className={
                      overLimit
                        ? 'font-mono text-[11px] font-medium text-danger tabular-nums'
                        : 'font-mono text-[11px] text-text-tertiary tabular-nums'
                    }
                  >
                    {contentBytes.toLocaleString()} / {MAX_CONTENT_BYTES.toLocaleString()} bytes
                  </span>
                </FieldDescription>
              </div>
            </Field>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <label
                  className="cursor-pointer text-[13px] font-medium text-text-primary"
                  htmlFor={pinnedToggleId}
                >
                  Pinned guardrail
                </label>
                <p className="text-xs text-text-tertiary">
                  Always recall this memory ahead of topic-matched entries.
                </p>
              </div>
              <Toggle
                aria-label="Pinned guardrail"
                checked={pinned}
                disabled={busy}
                id={pinnedToggleId}
                ink={false}
                onCheckedChange={setPinned}
              />
            </div>

            <Field>
              <FieldLabel>Verification state</FieldLabel>
              <SettingsSegmentedControl
                aria-label="Verification state"
                disabled={busy}
                onValueChange={setVerificationState}
                options={verificationOptions}
                value={verificationState}
              />
            </Field>

            <SettingsAdvancedDisclosure
              customizedCount={advancedCustomizedCount}
              onReset={() => {
                setKnowledgeClass('')
                setEnforcement('')
                setConditionsText('')
                setExceptionsText('')
                setSourceQuote('')
              }}
              placement="dialog"
              resetDisabled={busy}
              resetLabel="Reset metadata"
              summary="Classification, guardrails & conditions"
              title="Knowledge metadata"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field disabled={busy}>
                  <FieldLabel>Knowledge class</FieldLabel>
                  <RadioSelect
                    aria-label="Knowledge class"
                    className="w-full max-w-full justify-between [&_span]:truncate"
                    disabled={busy}
                    ink={false}
                    onValueChange={setKnowledgeClass}
                    options={knowledgeClassOptions}
                    value={knowledgeClass}
                  />
                </Field>
                <Field disabled={busy}>
                  <FieldLabel>Enforcement</FieldLabel>
                  <RadioSelect
                    aria-label="Enforcement"
                    className="w-full max-w-full justify-between [&_span]:truncate"
                    disabled={busy}
                    ink={false}
                    onValueChange={setEnforcement}
                    options={enforcementOptions}
                    value={enforcement}
                  />
                </Field>
              </div>

              <Field>
                <FieldLabel htmlFor={conditionsId}>Conditions (one per line, up to 8)</FieldLabel>
                <Textarea
                  className="min-h-16 font-mono text-xs"
                  disabled={busy}
                  id={conditionsId}
                  ink={false}
                  onChange={(event) => setConditionsText(event.target.value)}
                  placeholder="Only when modifying SQLite migrations"
                  value={conditionsText}
                />
              </Field>

              <Field>
                <FieldLabel htmlFor={exceptionsId}>Exceptions (one per line, up to 8)</FieldLabel>
                <Textarea
                  className="min-h-16 font-mono text-xs"
                  disabled={busy}
                  id={exceptionsId}
                  ink={false}
                  onChange={(event) => setExceptionsText(event.target.value)}
                  placeholder="Except throwaway prototype scripts"
                  value={exceptionsText}
                />
              </Field>

              <Field>
                <FieldLabel htmlFor={quoteId}>Source quote (optional)</FieldLabel>
                <Input
                  disabled={busy}
                  id={quoteId}
                  ink={false}
                  maxLength={320}
                  onChange={(event) => setSourceQuote(event.target.value)}
                  placeholder="Exact user instruction or policy quote"
                  value={sourceQuote}
                />
              </Field>
            </SettingsAdvancedDisclosure>

            {hasMetadata ? (
              <div className="space-y-2 rounded-lg border border-border-hairline bg-surface-well px-3.5 py-2.5 text-xs text-text-secondary">
                {item?.evidence?.length ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 font-medium text-text-secondary">
                      <FileCode2
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-text-tertiary"
                      />
                      <span>Linked files</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {item.evidence.map((source, index) => {
                        const reference = source.symbol
                          ? `${source.filePath}#${source.symbol}`
                          : source.filePath
                        return (
                          <span
                            className="rounded border border-border-hairline bg-surface-primary px-1.5 py-0.5 font-mono text-[11px] text-text-secondary wrap-anywhere"
                            key={`${reference}:${index}`}
                          >
                            {reference}
                          </span>
                        )
                      })}
                    </div>
                  </div>
                ) : null}
                {item?.provenance?.sourceSessionId ? (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="inline-flex items-center gap-1.5 font-medium text-text-secondary">
                      <Link2 aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
                      <span>Source session</span>
                    </span>
                    <span className="font-mono text-[11px] text-text-tertiary wrap-anywhere">
                      {item.provenance.sourceSessionId}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </DialogBody>

          {error ? <SettingsAlert className="mt-3 shrink-0">{error}</SettingsAlert> : null}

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
            <Button disabled={!canSubmit} ink={true} size="sm" type="submit">
              Save memory
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { MemoryEditor, type MemoryEditorProps }
