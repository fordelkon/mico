import type * as React from 'react'

type EmptyConversationProps = {
  projectLabel?: string | null
}

function EmptyConversation({ projectLabel }: EmptyConversationProps): React.JSX.Element {
  return (
    <section
      aria-label="Empty conversation"
      className="mx-auto flex w-full max-w-(--chat-column-max-width,48rem) flex-col items-center pb-7 text-center sm:pb-8"
    >
      <h1 className="font-serif text-[length:var(--type-display,clamp(1.875rem,3.2vw,2.375rem))] leading-[1.12] font-normal tracking-display text-balance text-text-primary">
        How can I help you today?
      </h1>
      {projectLabel ? (
        <p className="mt-2.5 text-[length:var(--type-ui,0.8125rem)] leading-5 text-text-tertiary">
          Working in <span className="font-medium text-text-secondary">{projectLabel}</span>
        </p>
      ) : null}
    </section>
  )
}

export { EmptyConversation }
