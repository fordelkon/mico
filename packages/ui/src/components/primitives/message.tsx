import { cn } from '@mico/ui/lib/utils'
import * as React from 'react'

const MESSAGE_GROUP_CLASS = 'flex min-w-0 flex-col gap-2'
const MESSAGE_CLASS =
  'group/message relative flex w-full min-w-0 gap-2 text-sm data-[align=end]:flex-row-reverse'
const MESSAGE_AVATAR_CLASS =
  'flex w-fit min-w-8 shrink-0 items-center justify-center self-end overflow-hidden rounded-full bg-muted group-has-data-[slot=message-footer]/message:-translate-y-8'
const MESSAGE_CONTENT_CLASS =
  'flex w-full min-w-0 flex-col gap-2.5 wrap-break-word group-data-[align=end]/message:*:data-slot:self-end'
const MESSAGE_HEADER_CLASS =
  'flex max-w-full min-w-0 items-center px-3 text-xs font-medium text-muted-foreground group-has-data-[variant=ghost]/message:px-0'
const MESSAGE_FOOTER_CLASS =
  'flex max-w-full min-w-0 items-center px-3 text-xs font-medium text-muted-foreground group-has-data-[variant=ghost]/message:px-0 group-data-[align=end]/message:justify-end'

function MessageGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-group"
      className={className ? cn(MESSAGE_GROUP_CLASS, className) : MESSAGE_GROUP_CLASS}
      {...props}
    />
  )
}

function Message({
  className,
  align = 'start',
  ...props
}: React.ComponentProps<'div'> & { align?: 'start' | 'end' }) {
  return (
    <div
      data-slot="message"
      data-align={align}
      className={className ? cn(MESSAGE_CLASS, className) : MESSAGE_CLASS}
      {...props}
    />
  )
}

function MessageAvatar({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-avatar"
      className={className ? cn(MESSAGE_AVATAR_CLASS, className) : MESSAGE_AVATAR_CLASS}
      {...props}
    />
  )
}

function MessageContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-content"
      className={className ? cn(MESSAGE_CONTENT_CLASS, className) : MESSAGE_CONTENT_CLASS}
      {...props}
    />
  )
}

function MessageHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-header"
      className={className ? cn(MESSAGE_HEADER_CLASS, className) : MESSAGE_HEADER_CLASS}
      {...props}
    />
  )
}

function MessageFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-footer"
      className={className ? cn(MESSAGE_FOOTER_CLASS, className) : MESSAGE_FOOTER_CLASS}
      {...props}
    />
  )
}

export { Message, MessageAvatar, MessageContent, MessageFooter, MessageGroup, MessageHeader }
