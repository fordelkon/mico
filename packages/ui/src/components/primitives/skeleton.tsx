import { cn } from '@mico/ui/lib/utils'

const SKELETON_CLASS = 'animate-pulse motion-reduce:animate-none rounded-md bg-muted'

function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="skeleton"
      className={className ? cn(SKELETON_CLASS, className) : SKELETON_CLASS}
      {...props}
    />
  )
}

export { Skeleton }
