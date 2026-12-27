import type * as React from 'react'

type EmptyConversationProps = {
  projectLabel?: string | null
}

function EmptyConversation({ projectLabel }: EmptyConversationProps): React.JSX.Element {
  return (
    <section
      aria-label="Empty conversation"
      className="mx-auto w-full max-w-[min(var(--chat-column-max-width,48rem),64rem)] pb-4 sm:pb-5"
    >
      <h1 className="font-serif text-[length:clamp(1.75rem,3vw,2.25rem)] leading-[1.12] font-normal tracking-display text-balance text-text-primary">
        {projectLabel ? 'What should we work on?' : 'What would you like to explore?'}
      </h1>
    </section>
  )
}

export { EmptyConversation }
