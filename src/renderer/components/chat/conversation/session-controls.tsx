import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  IconTooltipButton,
  Input,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { desktopApi } from '@renderer/api'
import { cleanIpcMessage } from '@renderer/components/settings/ipc-error'
import type { SessionAction, SessionOverview } from '@shared/ipc/schemas/session-actions'
import { CheckIcon, GitBranchIcon, PlusIcon } from 'lucide-react'
import * as React from 'react'
import { runSessionResearch, useSessionResearch } from './session-research'
import { ToolRecovery } from './tool-recovery'

type ControlsProps = {
  sessionId: string
  busy: boolean
  onReload?: (id: string) => void
}

const row = 'flex items-center gap-3 border-b border-border-hairline py-3 last:border-0'
const hint = 'text-xs leading-relaxed text-text-secondary'
const inline = 'flex flex-wrap items-center gap-2'

function goalStatusTone(status: string): string {
  switch (status) {
    case 'active':
      return 'text-brand'
    case 'paused':
      return 'text-warning'
    case 'completed':
      return 'text-success'
    case 'failed':
      return 'text-destructive'
    default:
      return 'text-text-tertiary'
  }
}

function SessionControls({ sessionId, busy, onReload }: ControlsProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [tab, setTab] = React.useState('branches')
  const branchHintId = React.useId()
  const research = useSessionResearch(sessionId)
  const [snapshot, setSnapshot] = React.useState<SessionOverview>()
  const [pending, setPending] = React.useState<SessionAction>()
  const [stopping, setStopping] = React.useState(false)
  const stopRequest = React.useRef<SessionAction | undefined>(undefined)
  const [error, setError] = React.useState('')
  const [name, setName] = React.useState('')
  const [editing, setEditing] = React.useState<{ id?: string; content: string }>({ content: '' })
  const [prompt, setPrompt] = React.useState('')
  const [check, setCheck] = React.useState('')
  const [confirm, setConfirm] = React.useState<string>()
  const lock = React.useRef(false)
  const current = snapshot?.branches.find((item) => item.id === snapshot.branchId)
  const runningGoal = research?.request.id ?? snapshot?.runningGoal
  const disabled = busy || !!pending || Boolean(runningGoal)
  const branch = { sessionId, branchId: snapshot?.branchId ?? '' }
  const send = async (request: SessionAction): Promise<void> => {
    if (lock.current) return
    lock.current = true
    setPending(request)
    setError('')
    setConfirm(undefined)
    try {
      const next = await (request.action === 'run'
        ? runSessionResearch(request)
        : desktopApi.sessions.manage(request))
      setSnapshot(next)
      switch (request.action) {
        case 'read':
          if (next.runningGoal) {
            setTab('goals')
            if (research?.request.id === next.runningGoal) {
              setPending(research.request)
              setSnapshot(await research.result)
            }
          }
          break
        case 'fork':
        case 'switch':
          setEditing({ content: '' })
          setPrompt('')
          setCheck('')
          setName('')
          setOpen(false)
          onReload?.(sessionId)
          break
        case 'run':
          onReload?.(sessionId)
          break
        case 'goal':
          setPrompt('')
          setCheck('')
          break
        case 'add':
        case 'replace':
        case 'revoke':
        case 'unfold':
          setEditing({ content: '' })
          onReload?.(sessionId)
          break
      }
    } catch (cause) {
      setError(cleanIpcMessage(cause, 'Could not load session controls. Refresh and try again.'))
    } finally {
      lock.current = false
      setPending(undefined)
      stopRequest.current = undefined
      setStopping(false)
    }
  }
  const stop = async (id: string): Promise<void> => {
    if (stopRequest.current) return
    const request = { ...branch, action: 'stop' as const, id }
    stopRequest.current = request
    setStopping(true)
    setError('')
    try {
      const next = await desktopApi.sessions.manage(request)
      // The run owns the terminal snapshot. Stop may acknowledge the request
      // before settlement or return a stale overview after completion.
      if (stopRequest.current !== request || pending?.action === 'run') return
      setSnapshot(next)
    } catch (cause) {
      if (stopRequest.current !== request) return
      setError(cleanIpcMessage(cause, 'Could not stop the research attempt.'))
    }
    stopRequest.current = undefined
    setStopping(false)
  }
  const confirmAction = (id: string, label: string, request: SessionAction) =>
    confirm === id ? (
      <div className={inline}>
        <Button
          ink={false}
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={() => setConfirm(undefined)}
        >
          Keep
        </Button>
        <Button
          ink={false}
          size="xs"
          variant="destructive"
          disabled={disabled}
          onClick={() => void send(request)}
        >
          Confirm {label.toLowerCase()}
        </Button>
      </div>
    ) : (
      <Button
        ink={false}
        size="xs"
        variant="ghost"
        disabled={disabled}
        onClick={() => setConfirm(id)}
      >
        {label}
      </Button>
    )
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending && pending.action !== 'run' && pending.action !== 'read') return
        setOpen(next)
        setConfirm(undefined)
        if (next) {
          if (runningGoal) setTab('goals')
          if (!pending) void send({ action: 'read', sessionId })
        }
      }}
    >
      <DialogTrigger asChild>
        <IconTooltipButton
          className="size-7 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          icon={
            runningGoal ? (
              <Spinner aria-hidden="true" className="size-3.5" />
            ) : (
              <GitBranchIcon aria-hidden="true" className="size-3.5" />
            )
          }
          ink={false}
          label="Session controls"
          tooltip={
            runningGoal
              ? 'Research in progress · Open goals'
              : current
                ? 'Branch · ' + current.name
                : 'Session controls'
          }
          tooltipDisabled={open}
          variant="ghost"
          size="icon-sm"
        />
      </DialogTrigger>
      <DialogContent className="top-[clamp(1.5rem,calc(50dvh-13rem),28dvh)] flex max-h-[min(34rem,calc(100dvh-3rem),calc(50dvh+11.5rem))] min-h-0 translate-y-0 flex-col gap-4 [--dialog-p:1.5rem] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Session controls</DialogTitle>
          <DialogDescription className="truncate">
            {current ? 'Current branch · ' + current.name : 'Manage this conversation.'}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <div role="alert" className={inline}>
            <p className="flex-1 text-sm text-destructive wrap-anywhere">{error}</p>
            <Button
              ink={false}
              size="xs"
              variant="outline"
              disabled={!!pending}
              onClick={() => void send({ action: 'read', sessionId })}
            >
              Refresh
            </Button>
          </div>
        )}
        {pending?.action === 'read' && (
          <p className={hint} role="status">
            Loading session…
          </p>
        )}
        {busy && (
          <p className={hint} role="status">
            Editing is available after the current operation finishes.
          </p>
        )}
        {snapshot && (
          <Tabs
            value={tab}
            onValueChange={(next) => {
              setTab(next)
              setConfirm(undefined)
            }}
            className="flex min-h-0 flex-1 flex-col gap-4"
          >
            <TabsList variant="segmented" className="w-full shrink-0" aria-label="Session controls">
              <TabsTrigger value="branches">Branches</TabsTrigger>
              <TabsTrigger value="plan">Plan</TabsTrigger>
              <TabsTrigger value="goals">Goals</TabsTrigger>
              <TabsTrigger value="permissions">Permissions</TabsTrigger>
            </TabsList>
            {runningGoal && pending?.action !== 'read' && (
              <div className="flex shrink-0 items-center gap-2 text-xs text-text-secondary">
                <span className="min-w-0 flex-1" role="status">
                  {research?.request.continuous
                    ? 'Automatic research in progress…'
                    : 'Research in progress…'}
                </span>
                {!pending && (
                  <Button
                    disabled={stopping}
                    ink={false}
                    size="xs"
                    variant="ghost"
                    onClick={() => void send({ action: 'read', sessionId })}
                  >
                    Refresh
                  </Button>
                )}
                <Button ink={false} size="xs" variant="ghost" onClick={() => setOpen(false)}>
                  Hide
                </Button>
                <Button
                  ink={false}
                  size="xs"
                  variant="outline"
                  disabled={stopping}
                  onClick={() => void stop(runningGoal)}
                >
                  {stopping ? 'Stopping…' : 'Stop'}
                </Button>
              </div>
            )}
            <DialogBody key={tab} className="min-h-0 overflow-y-auto text-sm">
              <TabsContent value="branches">
                <p className={hint} id={branchHintId}>
                  {current?.head
                    ? 'Branch from the latest message.'
                    : 'Send a message before creating a branch.'}{' '}
                  Each branch has its own conversation history and plan. Files and model settings
                  are shared.
                </p>
                <div className="my-3 flex gap-2">
                  <Input
                    aria-label="Branch name"
                    ink={false}
                    maxLength={80}
                    placeholder="Branch name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <Button
                    aria-describedby={branchHintId}
                    disabled={disabled || !name.trim() || !current?.head}
                    ink={false}
                    size="sm"
                    onClick={() => {
                      if (current?.head)
                        void send({ ...branch, action: 'fork', head: current.head, name })
                    }}
                  >
                    <PlusIcon aria-hidden="true" className="size-3.5" />
                    Create branch
                  </Button>
                </div>
                {snapshot.branches.map((item) => (
                  <div className={row} key={item.id}>
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    {item.id === snapshot.branchId ? (
                      <span className={inline}>
                        <CheckIcon className="size-3.5" aria-hidden="true" />
                        Current
                      </span>
                    ) : (
                      <Button
                        ink={false}
                        size="xs"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => void send({ ...branch, action: 'switch', target: item.id })}
                      >
                        Switch
                      </Button>
                    )}
                  </div>
                ))}
              </TabsContent>
              <TabsContent value="plan">
                <h3 className="mb-2 font-medium">Active constraints</h3>
                <Textarea
                  aria-label="Constraint"
                  ink={false}
                  placeholder="Add guidance for this branch"
                  maxLength={4096}
                  value={editing.content}
                  onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                />
                <div className="mt-2 flex justify-end gap-2">
                  {editing.id && (
                    <Button
                      ink={false}
                      size="xs"
                      variant="ghost"
                      onClick={() => setEditing({ content: '' })}
                    >
                      Cancel
                    </Button>
                  )}
                  <Button
                    ink={false}
                    size="xs"
                    disabled={disabled || !editing.content.trim()}
                    onClick={() =>
                      void send(
                        editing.id
                          ? {
                              ...branch,
                              action: 'replace',
                              content: editing.content,
                              id: editing.id
                            }
                          : { ...branch, action: 'add', content: editing.content }
                      )
                    }
                  >
                    {editing.id ? 'Save change' : 'Add constraint'}
                  </Button>
                </div>
                {snapshot.plan.constraints.map((item) => (
                  <div key={item.id} className={row}>
                    <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
                      {item.content}
                    </p>
                    <Button
                      disabled={disabled}
                      ink={false}
                      size="xs"
                      variant="ghost"
                      onClick={() => setEditing(item)}
                    >
                      Edit
                    </Button>
                    {confirmAction(item.id, 'Remove', {
                      ...branch,
                      action: 'revoke',
                      id: item.id
                    })}
                  </div>
                ))}
                <h3 className="mt-5 mb-2 font-medium">Folded context</h3>
                {!snapshot.plan.folds.length && (
                  <p className={hint}>No active folds on this branch.</p>
                )}
                {snapshot.plan.folds.map((item) => (
                  <div key={item.id} className={row}>
                    <p className="min-w-0 flex-1 wrap-anywhere">{item.summary}</p>
                    {confirmAction(item.id, 'Unfold', {
                      ...branch,
                      action: 'unfold',
                      id: item.id
                    })}
                  </div>
                ))}
              </TabsContent>
              <TabsContent value="goals">
                <p className={hint}>
                  Research is read-only. Auto run retries missing text within turn, step and time
                  limits. With delegation enabled it can use up to two helpers per turn even if
                  automatic delegation in chat is off. Each call may incur charges. The check only
                  confirms text.
                </p>
                <div className="my-3 space-y-2">
                  <Textarea
                    aria-label="Research prompt"
                    ink={false}
                    placeholder="What should the agent investigate?"
                    value={prompt}
                    maxLength={4096}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  <div className="flex gap-2">
                    <Input
                      aria-label="Required report text"
                      ink={false}
                      placeholder="Required text in the answer"
                      value={check}
                      maxLength={160}
                      onChange={(e) => setCheck(e.target.value)}
                    />
                    <Button
                      ink={false}
                      size="sm"
                      disabled={disabled || !prompt.trim() || !check.trim()}
                      onClick={() => void send({ ...branch, action: 'goal', prompt, check })}
                    >
                      Save goal
                    </Button>
                  </div>
                </div>
                {snapshot.goals.map((goal) => (
                  <div className="space-y-2 border-t border-border-hairline py-3" key={goal.id}>
                    <p className="whitespace-pre-wrap wrap-anywhere">{goal.prompt}</p>
                    <p className={hint + ' wrap-anywhere'}>Required text · {goal.check}</p>
                    <p
                      className={cn(
                        hint,
                        'tabular-nums first-letter:uppercase',
                        goalStatusTone(goal.status)
                      )}
                    >
                      {goal.status.replaceAll('_', ' ')} · {goal.turns} of {goal.maxTurns} turns
                    </p>
                    {goal.error && (
                      <p className="text-xs text-destructive wrap-anywhere">{goal.error}</p>
                    )}
                    {!['cancelled', 'completed', 'failed'].includes(goal.status) && (
                      <div className={inline}>
                        {goal.status === 'active' && (
                          <>
                            <Button
                              ink={false}
                              size="xs"
                              disabled={disabled}
                              onClick={() => void send({ ...branch, action: 'run', id: goal.id })}
                            >
                              Run once
                            </Button>
                            <Button
                              ink={false}
                              size="xs"
                              variant="outline"
                              disabled={disabled}
                              onClick={() =>
                                void send({
                                  ...branch,
                                  action: 'run',
                                  id: goal.id,
                                  continuous: true
                                })
                              }
                            >
                              Auto run
                            </Button>
                          </>
                        )}
                        <Button
                          ink={false}
                          size="xs"
                          variant="outline"
                          disabled={disabled}
                          onClick={() =>
                            void send({
                              ...branch,
                              action: goal.status === 'active' ? 'pause' : 'resume',
                              id: goal.id
                            })
                          }
                        >
                          {goal.status === 'active' ? 'Pause' : 'Resume'}
                        </Button>
                        {confirmAction(goal.id, 'Cancel goal', {
                          ...branch,
                          action: 'cancel',
                          id: goal.id
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </TabsContent>
              <TabsContent value="permissions">
                <h3 className="font-medium">Tool recovery</h3>
                {!disabled && (
                  <ToolRecovery sessionId={sessionId} onResolved={() => onReload?.(sessionId)} />
                )}
                {snapshot.interrupted.map((item) => (
                  <div key={item.id} className={row}>
                    <div className="min-w-0 flex-1 wrap-anywhere">
                      {item.toolName} ·{' '}
                      <span className="tabular-nums">
                        {new Date(item.requestedAt).toLocaleString()}
                      </span>
                      <p className={hint}>
                        Approval interrupted. Retry the turn to request a fresh review.
                      </p>
                    </div>
                    <Button
                      ink={false}
                      size="xs"
                      disabled={disabled}
                      variant="outline"
                      onClick={() => void send({ ...branch, action: 'dismiss', id: item.id })}
                    >
                      Dismiss
                    </Button>
                  </div>
                ))}
                <h3 className="mt-5 font-medium">Recent decisions across branches</h3>
                {!snapshot.decisions.length && <p className={hint}>No decisions recorded yet.</p>}
                {snapshot.decisions.map((item) => (
                  <div className="space-y-1 border-b border-border-hairline py-3" key={item.id}>
                    <p className="wrap-anywhere">
                      {item.toolName} · {item.decision.replaceAll('_', ' ')}
                      {item.decisionSource && (
                        <span className={hint}>
                          {' '}
                          ·{' '}
                          {item.decisionSource === 'classifier'
                            ? 'AI classifier'
                            : item.decisionSource === 'policy'
                              ? 'Policy'
                              : 'User'}
                        </span>
                      )}
                    </p>
                    <p className={hint + ' wrap-anywhere'}>{item.reason}</p>
                    <time className={cn(hint, 'tabular-nums')}>
                      {new Date(item.createdAt).toLocaleString()}
                    </time>
                  </div>
                ))}
              </TabsContent>
            </DialogBody>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  )
}

export { SessionControls }
