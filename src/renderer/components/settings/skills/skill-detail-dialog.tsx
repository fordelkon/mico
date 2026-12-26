import type { SkillCatalog, SkillDocument } from '@mico/protocol'
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import { desktopApi } from '@renderer/api'
import { Check, Copy, FolderOpen, Pencil } from 'lucide-react'
import * as React from 'react'

import { Markdown } from '../../markdown/markdown'
import { cleanIpcMessage } from '../ipc-error'
import { SettingsAlert, SettingsDetails } from '../settings-shell'
import {
  EXCEPTION_TRUST_BADGE,
  isWritableSource,
  loadError,
  sourceLabels
} from './skill-presentation'

interface SkillDetailDialogProps {
  projectId: string
  skill: SkillCatalog['skills'][number]
  disabled?: boolean
  modelBlocked?: boolean
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
  onEdit?: (skill: SkillCatalog['skills'][number], document: SkillDocument) => void
  onReveal?: (skill: SkillCatalog['skills'][number]) => void
}

function SkillDetailDialog({
  projectId,
  skill,
  disabled = false,
  modelBlocked = false,
  onClose,
  onCloseAutoFocus,
  onEdit,
  onReveal
}: SkillDetailDialogProps): React.JSX.Element {
  const [mode, setMode] = React.useState<'preview' | 'code'>('preview')
  const [copied, setCopied] = React.useState(false)
  const [descriptionScrollable, setDescriptionScrollable] = React.useState(false)
  const descriptionRef = React.useRef<HTMLParagraphElement | null>(null)
  const copyTimeoutRef = React.useRef<number | null>(null)
  const [revision, setRevision] = React.useState(0)
  const [result, setResult] = React.useState<{
    revision: number
    document?: SkillDocument
    error?: string
  } | null>(null)

  React.useLayoutEffect(() => {
    const element = descriptionRef.current
    if (!element) return
    const checkOverflow = (): void => {
      setDescriptionScrollable(element.scrollHeight > element.clientHeight + 1)
    }
    checkOverflow()
    const Observer = globalThis.ResizeObserver
    if (!Observer) return
    const observer = new Observer(checkOverflow)
    observer.observe(element)
    return () => observer.disconnect()
  }, [skill.description])

  React.useEffect(() => {
    return () => {
      if (copyTimeoutRef.current !== null) {
        window.clearTimeout(copyTimeoutRef.current)
      }
    }
  }, [])

  React.useEffect(() => {
    let active = true
    void desktopApi.skills.readDocument({ projectId, skillId: skill.id }).then(
      (document) => {
        if (active) setResult({ revision, document })
      },
      (error) => {
        if (active)
          setResult({
            revision,
            error: loadError(cleanIpcMessage(error, ''), 'SKILL.md')
          })
      }
    )
    return () => {
      active = false
    }
  }, [projectId, revision, skill.id])

  const current = result?.revision === revision ? result : null
  const trustMeta =
    skill.trustGrade && skill.trustGrade !== 'SAFE'
      ? EXCEPTION_TRUST_BADGE[skill.trustGrade]
      : undefined
  const writable = isWritableSource(skill.source)

  const copySource = async (): Promise<void> => {
    const content = current?.document?.content
    if (!content) return
    try {
      await navigator.clipboard?.writeText(content)
      setCopied(true)
      if (copyTimeoutRef.current !== null) {
        window.clearTimeout(copyTimeoutRef.current)
      }
      copyTimeoutRef.current = window.setTimeout(() => {
        copyTimeoutRef.current = null
        setCopied(false)
      }, 2000)
    } catch {
      setCopied(false)
    }
  }

  const invocationText = skill.userInvocable
    ? skill.disableModelInvocation
      ? `Invoke with $${skill.name} in the composer. Requires explicit invocation.`
      : `Invoke with $${skill.name} in the composer.`
    : 'Available to the model only.'

  const diagnosticsSummary = [
    skill.lintWarnings?.length ? `${skill.lintWarnings.length} lint` : undefined,
    skill.collisions?.length ? `${skill.collisions.length} overlap` : undefined
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-5 [--dialog-p:1.5rem] sm:max-w-[min(64rem,calc(100vw-3rem))]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="min-w-0 shrink-0">
          <div className="min-w-0 space-y-2.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <DialogTitle className="wrap-break-word font-serif text-xl font-semibold tracking-heading text-text-primary">
                  {skill.name}
                </DialogTitle>
                {skill.disableModelInvocation && skill.userInvocable ? (
                  <Badge ink={false} size="sm" variant="outline">
                    Manual only
                  </Badge>
                ) : null}
                {!skill.userInvocable ? (
                  <Badge ink={false} size="sm" variant="outline">
                    Model only
                  </Badge>
                ) : null}
                {trustMeta ? (
                  <Badge ink={false} size="sm" variant={trustMeta.variant}>
                    {trustMeta.label}
                  </Badge>
                ) : null}
                {modelBlocked ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Model blocked
                  </Badge>
                ) : null}
                {disabled ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Disabled
                  </Badge>
                ) : null}
              </div>
              {onEdit || onReveal ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  {onEdit ? (
                    <Button
                      disabled={!current?.document}
                      ink={false}
                      onClick={() => {
                        if (current?.document) onEdit(skill, current.document)
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <Pencil aria-hidden="true" className="size-3.5" />
                      {writable ? 'Edit' : 'Edit copy'}
                    </Button>
                  ) : null}
                  {onReveal ? (
                    <Button
                      ink={false}
                      onClick={() => onReveal(skill)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <FolderOpen aria-hidden="true" className="size-3.5" />
                      Reveal in file manager
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-tertiary tabular-nums">
              <span>{sourceLabels[skill.source]}</span>
              {skill.domain ? <span>{skill.domain}</span> : null}
              {skill.bodyLines !== undefined ? <span>{skill.bodyLines} lines</span> : null}
              {skill.tags?.length ? (
                <span className="truncate">{skill.tags.slice(0, 6).join(', ')}</span>
              ) : null}
            </div>
            <DialogDescription
              className="max-h-[min(20dvh,8rem)] overflow-y-auto wrap-break-word whitespace-pre-line text-sm text-text-secondary focus-visible:outline-2 focus-visible:outline-ring"
              ref={descriptionRef}
              tabIndex={descriptionScrollable ? 0 : undefined}
            >
              {skill.description}
            </DialogDescription>
            <p className="text-xs text-text-tertiary">{invocationText}</p>
            {skill.trustFindings && skill.trustFindings.length > 0 ? (
              <SettingsAlert
                role="note"
                title="Trust findings"
                variant={skill.trustGrade === 'CAUTION' ? 'warning' : 'destructive'}
              >
                <ul className="mt-1 space-y-1.5 text-xs">
                  {skill.trustFindings.map((finding, index) => (
                    <li
                      className="flex flex-wrap items-baseline gap-1.5"
                      key={`${finding.rule}:${index}`}
                    >
                      <Badge
                        ink={false}
                        size="sm"
                        variant={finding.severity === 'CAUTION' ? 'warning' : 'destructive'}
                      >
                        {finding.rule}
                      </Badge>
                      <span className="wrap-anywhere">{finding.message}</span>
                    </li>
                  ))}
                </ul>
              </SettingsAlert>
            ) : null}
            {skill.whenToUse ||
            skill.whenNotToUse ||
            skill.excludes?.length ||
            skill.lintWarnings?.length ||
            skill.collisions?.length ? (
              <div className="border-t border-border-hairline pt-2">
                <SettingsDetails
                  summary={diagnosticsSummary || undefined}
                  title="Routing & diagnostics"
                >
                  <div className="space-y-2.5 text-xs leading-relaxed text-text-secondary">
                    {skill.whenToUse ? (
                      <div>
                        <p className="font-medium text-text-primary">When to use</p>
                        <p className="mt-0.5 whitespace-pre-wrap">{skill.whenToUse}</p>
                      </div>
                    ) : null}
                    {skill.whenNotToUse ? (
                      <div>
                        <p className="font-medium text-text-primary">When not to use</p>
                        <p className="mt-0.5 whitespace-pre-wrap">{skill.whenNotToUse}</p>
                      </div>
                    ) : null}
                    {skill.excludes?.length ? (
                      <div>
                        <p className="font-medium text-text-primary">Excludes</p>
                        <p className="mt-0.5 font-mono text-[11px]">{skill.excludes.join(', ')}</p>
                      </div>
                    ) : null}
                    {skill.lintWarnings?.length ? (
                      <div className="space-y-1">
                        <p className="font-medium text-text-primary">Lint findings</p>
                        <ul className="space-y-1">
                          {skill.lintWarnings.map((warning, index) => (
                            <li
                              className="flex flex-wrap items-baseline gap-1.5"
                              key={`${warning.rule}:${index}`}
                            >
                              <Badge
                                ink={false}
                                size="sm"
                                variant={warning.severity === 'error' ? 'destructive' : 'warning'}
                              >
                                {warning.rule}
                              </Badge>
                              <span className="wrap-anywhere">{warning.message}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {skill.collisions?.length ? (
                      <div className="space-y-1">
                        <p className="font-medium text-text-primary">Description overlap</p>
                        <ul className="space-y-1">
                          {skill.collisions.map((collision) => (
                            <li
                              className="flex items-center gap-2 text-xs"
                              key={collision.otherSkillId}
                            >
                              <span className="font-medium text-text-primary">
                                {collision.otherSkillName}
                              </span>
                              <span className="text-text-tertiary tabular-nums">
                                {Math.round(collision.similarity * 100)}% similar
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                </SettingsDetails>
              </div>
            ) : null}
          </div>
        </DialogHeader>
        <Tabs
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden rounded-xl border border-border-subtle bg-code-body"
          ink={false}
          onValueChange={(nextMode) => {
            if (nextMode === 'preview' || nextMode === 'code') {
              setMode(nextMode)
            }
          }}
          value={mode}
        >
          <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-hairline bg-code-header px-4 py-1.5">
            <span className="truncate font-mono text-xs font-medium text-text-secondary">
              SKILL.md
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <TabsList variant="segmented">
                <TabsTrigger value="preview">Preview</TabsTrigger>
                <TabsTrigger value="code">Code</TabsTrigger>
              </TabsList>
              <span aria-hidden="true" className="h-4 w-px bg-border-subtle" />
              <Button
                className="h-7 min-w-20 justify-center gap-1.5 rounded-md px-2 text-xs text-text-secondary hover:bg-surface-hover hover:text-text-primary disabled:opacity-45"
                disabled={!current?.document}
                ink={false}
                onClick={() => void copySource()}
                size="xs"
                type="button"
                variant="ghost"
              >
                {copied ? (
                  <Check aria-hidden="true" className="size-3.5 text-success" />
                ) : (
                  <Copy aria-hidden="true" className="size-3.5" />
                )}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
          {!current ? (
            <div className="flex flex-1 flex-col gap-3 p-5 sm:p-6" role="status">
              <span className="sr-only">Loading SKILL.md</span>
              <Skeleton className="h-5 w-48 rounded-sm" />
              <Skeleton className="h-3.5 w-full rounded-sm" />
              <Skeleton className="h-3.5 w-5/6 rounded-sm" />
              <Skeleton className="h-3.5 w-2/3 rounded-sm" />
            </div>
          ) : current.error ? (
            <div className="p-5">
              <SettingsAlert
                action={
                  <Button
                    ink={false}
                    onClick={() => setRevision((value) => value + 1)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    Retry
                  </Button>
                }
                variant="destructive"
              >
                {current.error}
              </SettingsAlert>
            </div>
          ) : current.document ? (
            <>
              <TabsContent
                aria-label="SKILL.md content"
                className="min-h-0 min-w-0 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                tabIndex={0}
                value="preview"
              >
                <div className="p-5 text-sm leading-[1.75] text-text-primary wrap-anywhere sm:p-6">
                  <Markdown isStreaming={false} text={current.document.body} />
                </div>
              </TabsContent>
              <TabsContent
                aria-label="SKILL.md content"
                className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                tabIndex={-1}
                value="code"
              >
                <pre
                  aria-label="SKILL.md source"
                  className="min-h-0 flex-1 overflow-auto p-5 font-mono text-xs leading-6 text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  tabIndex={0}
                >
                  <code>{current.document.content}</code>
                </pre>
              </TabsContent>
            </>
          ) : null}
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}

export { SkillDetailDialog }
