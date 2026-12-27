import { Button, IconSwap, IconTooltipButton } from '@mico/ui'
import { CheckIcon, CopyIcon } from 'lucide-react'
import * as React from 'react'

function CopyButton({
  getText,
  label
}: {
  getText: () => string
  label: string
}): React.JSX.Element {
  const [status, setStatus] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const scheduleReset = (): void => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setStatus('idle'), 1_500)
  }

  const handleCopy = (): void => {
    const text = getText()
    if (!navigator.clipboard?.writeText) {
      setStatus('failed')
      scheduleReset()
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus('copied')
        scheduleReset()
      },
      () => {
        setStatus('failed')
        scheduleReset()
      }
    )
  }

  const visibleLabel =
    status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : label

  return (
    <span className="inline-flex items-center">
      <Button
        aria-label={visibleLabel}
        className="h-6 gap-1 px-1.5 text-[11px] text-text-secondary transition-[transform,scale,background-color,color] duration-150 ease-ui-out active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
        ink={false}
        size="xs"
        type="button"
        variant="ghost"
        onClick={handleCopy}
      >
        <IconSwap
          className="size-3"
          from={<CopyIcon aria-hidden="true" className="size-3" />}
          state={status === 'copied' ? 'to' : 'from'}
          to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
        />
        <span>{visibleLabel}</span>
      </Button>
      <span aria-live="polite" className="sr-only">
        {status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : ''}
      </span>
    </span>
  )
}

function CopyIconButton({
  getText,
  label
}: {
  getText: () => string
  label: string
}): React.JSX.Element {
  const [status, setStatus] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const scheduleReset = (): void => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setStatus('idle'), 1_500)
  }

  const handleCopy = (): void => {
    const text = getText()
    if (!navigator.clipboard?.writeText) {
      setStatus('failed')
      scheduleReset()
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus('copied')
        scheduleReset()
      },
      () => {
        setStatus('failed')
        scheduleReset()
      }
    )
  }

  const resolvedTooltip =
    status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : label

  return (
    <span className="inline-flex items-center">
      <IconTooltipButton
        className="size-6 rounded-md text-text-secondary transition-[transform,scale,background-color,color] duration-150 ease-ui-out hover:bg-surface-hover hover:text-foreground active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
        icon={
          <IconSwap
            className="size-3"
            from={<CopyIcon aria-hidden="true" className="size-3" />}
            state={status === 'copied' ? 'to' : 'from'}
            to={<CheckIcon aria-hidden="true" className="size-3 text-success" />}
          />
        }
        ink={false}
        label={resolvedTooltip}
        size="icon-xs"
        tooltip={resolvedTooltip}
        tooltipSide="bottom"
        type="button"
        onClick={handleCopy}
      />
      <span aria-live="polite" className="sr-only">
        {status === 'copied' ? 'Copied' : status === 'failed' ? 'Could not copy' : ''}
      </span>
    </span>
  )
}

export { CopyButton, CopyIconButton }
