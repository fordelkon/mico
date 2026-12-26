import type * as React from 'react'

type EmptyConversationProps = {
  projectLabel?: string | null
}

function EmptyConversation({ projectLabel }: EmptyConversationProps): React.JSX.Element {
  return (
    <section
      aria-label="Empty conversation"
      className="mx-auto w-full max-w-(--chat-column-max-width,48rem) pb-3 sm:pb-4"
    >
      <h1 className="font-serif text-[length:var(--type-display,clamp(1.875rem,3.2vw,2.375rem))] leading-[1.12] font-normal tracking-display text-balance text-text-primary">
        {projectLabel ? 'What should we work on?' : 'What would you like to explore?'}
      </h1>
    </section>
  )
}

export { EmptyConversation }
