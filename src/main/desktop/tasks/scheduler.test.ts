import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduledTaskInput, TaskTriggeredEvent } from '@shared/ipc/schemas/tasks'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPathRegistry } from '../paths'
import {
  computeNextRunAt,
  type StoredScheduledTask,
  TaskScheduler,
  type TaskSchedulerDependencies
} from './scheduler'

function sampleTask(overrides: Partial<StoredScheduledTask> = {}): StoredScheduledTask {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    title: 'Daily audit',
    prompt: 'Inspect outdated packages.',
    cadence: 'daily',
    time: '09:00',
    dayOfWeek: 1,
    projectId: null,
    notes: '',
    mode: 'remind',
    enabled: true,
    createdAt: 1000,
    updatedAt: 1000,
    lastRunAt: null,
    lastRunStatus: null,
    lastSessionId: null,
    lastError: null,
    lastScheduledSlot: null,
    ...overrides
  }
}

describe('TaskScheduler', () => {
  const dirs: string[] = []
  const schedulers: TaskScheduler[] = []

  afterEach(async () => {
    for (const scheduler of schedulers.splice(0)) scheduler.dispose()
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('user computes next run when cadence is weekdays or manual, then weekends are skipped and manual returns null', () => {
    // Saturday 2026-05-02 08:00 local time
    const saturdayMorning = new Date(2026, 4, 2, 8, 0, 0, 0).getTime()
    const weekdayNext = computeNextRunAt(
      sampleTask({ cadence: 'weekdays', time: '09:30' }),
      saturdayMorning
    )
    expect(weekdayNext).not.toBeNull()
    const nextDate = new Date(weekdayNext ?? 0)
    expect(nextDate.getDay()).toBe(1)
    expect(nextDate.getHours()).toBe(9)
    expect(nextDate.getMinutes()).toBe(30)

    expect(computeNextRunAt(sampleTask({ cadence: 'manual' }), saturdayMorning)).toBeNull()
    expect(computeNextRunAt(sampleTask({ enabled: false }), saturdayMorning)).toBeNull()
  })

  async function openScheduler(
    dependencies: Omit<TaskSchedulerDependencies, 'tasksFile'>,
    directory?: string
  ) {
    const dir = directory ?? (await mkdtemp(join(tmpdir(), 'mico-tasks-')))
    if (!directory) dirs.push(dir)
    const { tasksFile } = createPathRegistry(dir)
    const scheduler = new TaskScheduler({
      tasksFile,
      now: () => new Date(2026, 4, 4, 9).getTime(),
      ...dependencies
    })
    schedulers.push(scheduler)
    await scheduler.initialize()
    return { dir, scheduler }
  }

  const review: ScheduledTaskInput = {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Review',
    prompt: 'Summarize open PRs.',
    cadence: 'daily',
    time: '09:00',
    projectId: null,
    notes: 'Focus on regressions.',
    mode: 'run-readonly'
  }
  const audit: ScheduledTaskInput = {
    ...review,
    id: '00000000-0000-4000-8000-000000000002',
    title: 'Audit',
    prompt: 'Check build config.',
    projectId: 'proj-1',
    notes: 'Be concise.'
  }

  it('user runs tasks manually when notes are set, then both prompts include notes and outcomes survive restart', async () => {
    const triggered: TaskTriggeredEvent[] = []
    const notify = vi.fn<(title: string, body: string) => void>()
    const runReadonlyTask = vi.fn<NonNullable<TaskSchedulerDependencies['runReadonlyTask']>>(
      async () => ({ sessionId: 'session-readonly-1' })
    )
    const { dir, scheduler } = await openScheduler({
      notify,
      onTriggered: (event) => triggered.push(event),
      runReadonlyTask
    })
    await scheduler.manage({ action: 'save', task: { ...review, mode: 'remind' } })
    await scheduler.manage({ action: 'save', task: audit })
    await scheduler.manage({ action: 'run-now', id: review.id })
    await scheduler.manage({ action: 'run-now', id: audit.id })

    expect(triggered.map((event) => event.prompt)).toEqual([
      'Summarize open PRs.\n\nFocus on regressions.',
      'Check build config.\n\nBe concise.'
    ])
    expect(notify).toHaveBeenNthCalledWith(1, 'Review', 'Scheduled task ready to run in Mico.')
    expect(notify).toHaveBeenNthCalledWith(
      2,
      'Audit',
      'Read-only background task finished. Open Mico to review.'
    )
    expect(runReadonlyTask).toHaveBeenCalledOnce()
    expect(runReadonlyTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: audit.id }),
      'Check build config.\n\nBe concise.'
    )

    scheduler.dispose()
    const { scheduler: reloaded } = await openScheduler({}, dir)
    const { tasks } = await reloaded.manage({ action: 'list' })
    expect(tasks).toHaveLength(2)
    expect(tasks.find((task) => task.id === review.id)?.lastRunStatus).toBe('reminded')
    expect(tasks.find((task) => task.id === audit.id)).toMatchObject({
      lastRunStatus: 'completed',
      lastSessionId: 'session-readonly-1'
    })
  })

  it('user resumes the computer when a task is due, then the resume hook ticks and disposes cleanly', async () => {
    let resumeListener: (() => void) | undefined
    const unsubscribe = vi.fn<() => void>()
    const triggered = Promise.withResolvers<TaskTriggeredEvent>()
    const { scheduler } = await openScheduler({
      onSystemResume: (listener) => {
        resumeListener = listener
        return unsubscribe
      },
      onTriggered: (event) => triggered.resolve(event)
    })

    await scheduler.manage({ action: 'save', task: { ...review, mode: 'remind' } })
    expect(resumeListener).toBeTypeOf('function')
    resumeListener?.()
    await expect(triggered.promise).resolves.toMatchObject({
      taskId: review.id,
      status: 'reminded'
    })

    scheduler.dispose()
    scheduler.dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it.each([
    {
      change: 'disables',
      request: { action: 'toggle', id: review.id, enabled: false },
      prompts: [audit.prompt],
      outcome: null
    },
    {
      change: 'reschedules',
      request: { action: 'save', task: { ...review, time: '10:00' } },
      prompts: [audit.prompt],
      outcome: null
    },
    {
      change: 'edits',
      request: { action: 'save', task: { ...review, prompt: 'New request.' } },
      prompts: [audit.prompt, 'New request.'],
      outcome: 'completed'
    }
  ] as const)(
    'user $change a due task when another is running, then only the latest eligible prompt runs',
    async ({ request, prompts, outcome }) => {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const calls: string[] = []
      const { scheduler } = await openScheduler({
        runReadonlyTask: async (task) => {
          calls.push(task.prompt)
          started.resolve()
          await release.promise
          return { sessionId: 'session-1' }
        }
      })
      await scheduler.manage({ action: 'save', task: review })
      await scheduler.manage({ action: 'save', task: audit })
      const tick = scheduler.tick()
      await Promise.race([started.promise, tick])
      try {
        await scheduler.manage(request)
      } finally {
        release.resolve()
        await tick
      }
      expect(calls).toEqual(prompts)
      const { tasks } = await scheduler.manage({ action: 'list' })
      expect(tasks.find((task) => task.id === review.id)?.lastRunStatus).toBe(outcome)

      // Only a successful claim consumes this minute.
      await scheduler.manage({ action: 'save', task: { ...review, prompt: 'New request.' } })
      await scheduler.tick()
      expect(calls).toEqual([audit.prompt, 'New request.'])
    }
  )

  it('user restarts when two checks overlap, then a daily task runs once per slot', async () => {
    const runReadonlyTask = vi.fn<NonNullable<TaskSchedulerDependencies['runReadonlyTask']>>(
      async () => ({ sessionId: 'session-1' })
    )
    let day = 4
    const now = () => new Date(2026, 4, day, 9).getTime()
    const { dir, scheduler } = await openScheduler({ runReadonlyTask, now })
    await scheduler.manage({ action: 'save', task: review })
    await Promise.all([scheduler.tick(), scheduler.tick()])
    expect(runReadonlyTask).toHaveBeenCalledOnce()
    scheduler.dispose()
    const { scheduler: reloaded } = await openScheduler({ runReadonlyTask, now }, dir)
    await reloaded.tick()
    expect(runReadonlyTask).toHaveBeenCalledOnce()
    day++
    await reloaded.tick()
    expect(runReadonlyTask).toHaveBeenCalledTimes(2)
  })

  it('user reopens tasks when a background run is active, then sees the same run through completion', async () => {
    const pending = Promise.withResolvers<{ sessionId: string }>()
    const changes: (string | null)[] = []
    const { scheduler } = await openScheduler({
      onRunningChanged: (id) => changes.push(id),
      runReadonlyTask: async (task) =>
        task.id === review.id ? pending.promise : { sessionId: 'unexpected' }
    })
    const { id } = review
    await scheduler.manage({ action: 'save', task: { ...review, cadence: 'manual' } })
    await scheduler.manage({ action: 'save', task: audit })
    const run = scheduler.manage({ action: 'run-now', id })
    await scheduler.tick()
    const active = await scheduler.manage({ action: 'list' })
    pending.resolve({ sessionId: 'session-1' })
    const result = await run
    expect(active.runningTaskId).toBe(id)
    expect(active.tasks.find((task) => task.id === audit.id)?.lastRunStatus).toBe('skipped')
    expect(result.runningTaskId).toBeUndefined()
    expect(changes).toEqual([id, null])
  })

  it('user migrates legacy localStorage tasks when launching twice, then tasks import once without duplicates', async () => {
    const { scheduler } = await openScheduler({})
    const legacy = [
      {
        id: '00000000-0000-4000-8000-000000000099',
        title: 'Legacy reminder',
        prompt: 'Check dependencies',
        cadence: 'daily' as const,
        time: '09:00',
        projectId: null,
        notes: '',
        enabled: true
      }
    ]
    const first = await scheduler.manage({ action: 'migrate-legacy', tasks: legacy })
    expect(first.tasks).toHaveLength(1)
    expect(first.tasks[0]?.mode).toBe('remind')

    const second = await scheduler.manage({ action: 'migrate-legacy', tasks: legacy })
    expect(second.tasks).toHaveLength(1)
  })
})
