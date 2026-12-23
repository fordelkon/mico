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
  Textarea
} from '@mico/ui'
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
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="flex max-h-[85vh] flex-col"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (accepted.current) insert(accepted.current)
          onClose()
        }}
      >
        <DialogHeader>
          <DialogTitle className="truncate font-mono">/{prompt.name}</DialogTitle>
          <DialogDescription>
            Fill in the variables and review the text before inserting it into your draft.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4 px-1 py-1">
          {names.map((name) => (
            <Field key={name}>
              <FieldLabel htmlFor={`prompt-${name}`} className="font-mono">
                {name}
              </FieldLabel>
              <Textarea
                id={`prompt-${name}`}
                className="max-h-40 min-h-12"
                value={values.get(name) ?? ''}
                onChange={(e) => setValues(new Map(values).set(name, e.target.value))}
              />
            </Field>
          ))}
          <div className="rounded-lg border border-border-hairline bg-surface-well p-3 text-sm whitespace-pre-wrap wrap-anywhere">
            {text}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button ink={false} variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            disabled={!complete}
            onClick={() => {
              accepted.current = text
              setOpen(false)
            }}
          >
            Insert prompt
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { PromptInputs }
