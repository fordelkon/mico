import type * as React from 'react'

function EmptyConversation(): React.JSX.Element {
  return (
    <section
      aria-label="Empty conversation"
      className="mx-auto flex w-full max-w-(--chat-column-max-width,48rem) flex-col items-center pb-7 text-center sm:pb-8"
    >
      <h1 className="font-serif text-[1.875rem] leading-[1.14] font-normal tracking-heading text-text-primary sm:text-[2.375rem]">
        How can I help you today?
      </h1>
    </section>
  )
}

export { EmptyConversation }
