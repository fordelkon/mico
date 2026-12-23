import type { SkillCatalog, SkillDocument } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import { Check, Copy, FileText, ScrollText } from 'lucide-react'
import * as React from 'react'

import { Markdown } from '../../markdown/markdown'
import { SettingsAlert } from '../settings-shell'
import { loadError, sourceLabels } from './skill-presentation'
import './skills-settings.css'

interface SkillDetailDialogProps {
  projectId: string
  skill: SkillCatalog['skills'][number]
  disabled?: boolean
  onClose: () => void
  onCloseAutoFocus: (event: Event) => void
}

function SkillDetailDialog({
  projectId,
  skill,
  disabled = false,
  onClose,
  onCloseAutoFocus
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
    void window.api.skills.readDocument({ projectId, skillId: skill.id }).then(
      (document) => {
        if (active) setResult({ revision, document })
      },
      (error) => {
        if (active)
          setResult({
            revision,
            error: loadError(error instanceof Error ? error.message : '', 'SKILL.md')
          })
      }
    )
    return () => {
      active = false
    }
  }, [projectId, revision, skill.id])
  const current = result?.revision === revision ? result : null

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
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-surface text-brand"
            >
              <ScrollText className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="wrap-break-word font-serif text-xl font-semibold tracking-heading text-text-primary">
                {skill.name}
              </DialogTitle>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge
                  className="border-border-hairline bg-surface-well text-text-secondary"
                  ink={false}
                  size="sm"
                  variant="outline"
                >
                  {sourceLabels[skill.source]}
                </Badge>
                {disabled ? (
                  <Badge ink={false} size="sm" variant="secondary">
                    Disabled
                  </Badge>
                ) : null}
                {!skill.userInvocable ? (
                  <Badge
                    className="border-border-hairline bg-surface-well text-text-secondary"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    Model only
                  </Badge>
                ) : null}
                {skill.disableModelInvocation ? (
                  <Badge
                    className="border-border-hairline bg-surface-well text-text-secondary"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    Model-disabled
                  </Badge>
                ) : null}
              </div>
              <DialogDescription
                className="mt-3 max-h-[min(20dvh,8rem)] overflow-y-auto wrap-break-word whitespace-pre-line text-sm text-text-secondary focus-visible:outline-2 focus-visible:outline-ring"
                ref={descriptionRef}
                tabIndex={descriptionScrollable ? 0 : undefined}
              >
                {skill.description}
              </DialogDescription>
              <p className="mt-2 text-xs text-text-tertiary">
                {skill.userInvocable
                  ? `Invoke it with $${skill.name} in the composer.`
                  : 'Model only · not invocable from the composer.'}
                {skill.disableModelInvocation ? ' Requires explicit invocation.' : ''}
              </p>
            </div>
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
            <span className="flex min-w-0 items-center gap-2 font-mono text-xs font-medium text-text-secondary">
              <FileText aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
              <span className="truncate">SKILL.md</span>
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
            <div className="flex min-h-40 flex-1 items-center justify-center">
              <Spinner aria-label="Loading SKILL.md" />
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
                <div className="skills-settings__preview p-5 sm:p-6">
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
