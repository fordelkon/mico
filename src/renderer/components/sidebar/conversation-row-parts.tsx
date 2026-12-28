import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge
} from '@mico/ui'
import { ShieldQuestionMarkIcon } from 'lucide-react'
import * as React from 'react'
import { SubagentWorkingDots } from '../chat/subagent-status-glyph'

const SPINNER_PHASE_LOCK_DELAY_MS = 500
const SPINNER_ANIMATION_DURATION_MS = 1000

type DeleteChatDialogProps = {
  open: boolean
  chatTitle?: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

function DeleteChatDialog({
  open,
  chatTitle,
  onOpenChange,
  onConfirm
}: DeleteChatDialogProps): React.JSX.Element {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete chat?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes &ldquo;{chatTitle}&rdquo; and its messages.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            Delete chat
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ApprovalIndicator({ name }: { name: string }): React.JSX.Element {
  return (
    <Badge
      aria-label={`Approval needed in ${name}`}
      className="conversation-row__approval border-warning/35 px-1.5"
      ink={false}
      role="status"
      size="sm"
      variant="warning"
    >
      <ShieldQuestionMarkIcon aria-hidden="true" className="size-3" />
    </Badge>
  )
}

function ConversationRowStatus({
  label = 'Generating response'
}: {
  label?: string
}): React.JSX.Element {
  const [animationDelay, setAnimationDelay] = React.useState<number | null>(null)

  React.useEffect(() => {
    const timeout = window.setTimeout(
      () => setAnimationDelay(-(Date.now() % SPINNER_ANIMATION_DURATION_MS)),
      SPINNER_PHASE_LOCK_DELAY_MS
    )
    return () => window.clearTimeout(timeout)
  }, [])

  return (
    <span
      aria-label={label}
      className="inline-flex size-3.5 shrink-0 items-center justify-center"
      role="status"
      style={animationDelay === null ? undefined : { animationDelay: `${animationDelay}ms` }}
    >
      <SubagentWorkingDots className="text-text-tertiary" seed={label} />
    </span>
  )
}

export { ApprovalIndicator, ConversationRowStatus, DeleteChatDialog }
