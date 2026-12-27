import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Kbd,
  Textarea
} from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import type { PromptTemplate } from '@shared/ipc/schemas/workspace-settings'
import * as React from 'react'
import { expandPrompt, promptVariables } from './prompt-template'

function PromptInputs({
  prompt,
  workspace,
  file,
  onClose,
  insert
}: {
  prompt: PromptTemplate
  workspace?: string | null
  file?: string
  onClose: () => void
  insert: (text: string) => void
}) {
  const isMac = isMacPlatform()
  const names = promptVariables(prompt.content)
  const [open, setOpen] = React.useState(true)
  const accepted = React.useRef<string | undefined>(undefined)
  const [values, setValues] = React.useState(
    () =>
      new Map([
        ['workspace', workspace ?? ''],
        ['file', file ?? '']
      ])
  )
  const text = expandPrompt(prompt.content, values)
  const complete = names.every((name) => values.get(name)?.trim())
  const submitPrompt = (): void => {
    if (!complete) return
    accepted.current = text
    setOpen(false)
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        aria-describedby={undefined}
        className="flex max-h-[85vh] flex-col"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (accepted.current) insert(accepted.current)
          onClose()
        }}
      >
        <DialogHeader>
          <DialogTitle className="truncate">/{prompt.name}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4 px-1 py-1">
          {names.map((name) => (
            <Field key={name}>
              <FieldLabel htmlFor={`prompt-${name}`}>{name}</FieldLabel>
              <Textarea
                id={`prompt-${name}`}
                className="max-h-40 min-h-12"
                value={values.get(name) ?? ''}
                onChange={(e) => setValues(new Map(values).set(name, e.target.value))}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                  if (
                    event.key === 'Enter' &&
                    (event.metaKey || event.ctrlKey) &&
                    !event.altKey &&
                    !event.shiftKey
                  ) {
                    event.preventDefault()
                    submitPrompt()
                  }
                }}
              />
            </Field>
          ))}
          <div className="space-y-1.5 border-t border-border-hairline pt-3">
            <p className="text-xs font-medium text-text-secondary">Preview</p>
            <div className="max-h-48 overflow-y-auto overscroll-contain rounded-lg bg-surface-well p-3 text-sm whitespace-pre-wrap wrap-anywhere">
              {text}
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button ink={false} type="button" variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            aria-keyshortcuts="Control+Enter Meta+Enter"
            className="gap-1.5"
            disabled={!complete}
            type="button"
            onClick={submitPrompt}
          >
            <span>Insert prompt</span>
            <Kbd
              aria-hidden="true"
              className="h-4 min-w-4 bg-primary-foreground/15 px-1 text-[10px] font-normal text-primary-foreground"
              ink={false}
            >
              {isMac ? '⌘↵' : 'Ctrl↵'}
            </Kbd>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { PromptInputs }
