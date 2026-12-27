import { Paper } from '@mico/ui'
import type * as React from 'react'
import { INTERACTIVE_TARGET_SELECTOR } from './use-composer-textarea'
import './chat-composer.css'

function ComposerSurface({
  children,
  focused,
  ref,
  textareaRef
}: {
  children: React.ReactNode
  focused?: boolean
  ref?: React.Ref<HTMLElement>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
}): React.JSX.Element {
  return (
    // radius={20} matches --radius-composer (1.25rem); before:hidden keeps single-boundary Paper ink ownership.
    <Paper
      ref={ref}
      stock="paper"
      shadow="paper"
      ink
      radius={20}
      seed="chat-composer"
      data-input-focused={focused ? 'true' : undefined}
      className="chat-composer__surface relative flex w-full flex-col gap-2 rounded-(--radius-composer) bg-chat-composer p-3 before:hidden sm:p-3.5"
      onClick={(event) => {
        const target = event.target
        if (
          target instanceof Element &&
          !target.closest(INTERACTIVE_TARGET_SELECTOR) &&
          !window.getSelection()?.toString()
        )
          textareaRef.current?.focus()
      }}
    >
      {children}
    </Paper>
  )
}

export { ComposerSurface }
