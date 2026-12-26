import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskTriggeredEvent } from '@shared/ipc/schemas/tasks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeNextRunAt, type StoredScheduledTask, TaskScheduler } from './task-scheduler'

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

  it('user runs scheduled tasks when triggered manually, then remind and read-only modes record outcomes and survive restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-tasks-'))
    dirs.push(dir)
    const triggered: TaskTriggeredEvent[] = []
    const runReadonlyTask = vi.fn<() => Promise<{ sessionId: string }>>(async () => ({
      sessionId: 'session-readonly-1'
    }))
    const scheduler = new TaskScheduler({
      userDataDir: dir,
      now: () => new Date(2026, 4, 4, 8, 0, 0, 0).getTime(),
      onTriggered: (event) => triggered.push(event),
      runReadonlyTask
    })
    schedulers.push(scheduler)
    await scheduler.initialize()

    const remindId = '00000000-0000-4000-8000-000000000001'
    const readonlyId = '00000000-0000-4000-8000-000000000002'
    await scheduler.manage({
      action: 'save',
      task: {
        id: remindId,
        title: 'Remind standup',
        prompt: 'Summarize open PRs.',
        cadence: 'daily',
        time: '09:00',
        dayOfWeek: 1,
        projectId: null,
        notes: '',
        mode: 'remind',
        enabled: true
      }
    })
    await scheduler.manage({
      action: 'save',
      task: {
        id: readonlyId,
        title: 'Readonly audit',
        prompt: 'Check build config.',
        cadence: 'weekly',
        time: '10:00',
        dayOfWeek: 1,
        projectId: 'proj-1',
        notes: 'Be brief',
        mode: 'run-readonly',
        enabled: true
      }
    })

    const afterRemind = await scheduler.manage({ action: 'run-now', id: remindId })
    expect(afterRemind.tasks.find((task) => task.id === remindId)?.lastRunStatus).toBe('reminded')

    const afterReadonly = await scheduler.manage({ action: 'run-now', id: readonlyId })
    const readonlyTask = afterReadonly.tasks.find((task) => task.id === readonlyId)
    expect(readonlyTask?.lastRunStatus).toBe('completed')
    expect(readonlyTask?.lastSessionId).toBe('session-readonly-1')
    expect(runReadonlyTask).toHaveBeenCalledOnce()
    expect(triggered).toHaveLength(2)

    const reloaded = new TaskScheduler({ userDataDir: dir })
    schedulers.push(reloaded)
    await reloaded.initialize()
    const listed = await reloaded.manage({ action: 'list' })
    expect(listed.tasks).toHaveLength(2)
    expect(listed.tasks.find((task) => task.id === readonlyId)?.lastSessionId).toBe(
      'session-readonly-1'
    )
  })

  it('user reopens tasks when a background run is active, then sees the same run through completion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-tasks-running-'))
    dirs.push(dir)
    const pending = Promise.withResolvers<{ sessionId: string }>()
    const changes: (string | null)[] = []
    const scheduler = new TaskScheduler({
      userDataDir: dir,
      onRunningChanged: (id) => changes.push(id),
      runReadonlyTask: () => pending.promise
    })
    schedulers.push(scheduler)
    await scheduler.initialize()
    const id = crypto.randomUUID()
    await scheduler.manage({
      action: 'save',
      task: {
        id,
        title: 'Review',
        prompt: 'Check the tests.',
        cadence: 'manual',
        time: '09:00',
        projectId: null,
        mode: 'run-readonly'
      }
    })
    const run = scheduler.manage({ action: 'run-now', id })
    const active = await scheduler.manage({ action: 'list' })
    pending.resolve({ sessionId: 'session-1' })
    const result = await run
    expect(active.runningTaskId).toBe(id)
    expect(result.runningTaskId).toBeUndefined()
    expect(changes).toEqual([id, null])
  })

  it('user migrates legacy localStorage tasks when launching twice, then tasks import once without duplicates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-tasks-migrate-'))
    dirs.push(dir)
    const scheduler = new TaskScheduler({ userDataDir: dir })
    schedulers.push(scheduler)
    await scheduler.initialize()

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

  it('user runs scheduled tasks with notes when triggered in remind or read-only mode, then notes append below the prompt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mico-tasks-notes-'))
    dirs.push(dir)
    const triggered: TaskTriggeredEvent[] = []
    const runReadonlyTask = vi.fn<
      (task: StoredScheduledTask, effectivePrompt: string) => Promise<{ sessionId: string }>
    >(async () => ({ sessionId: 'session-notes-1' }))
    const scheduler = new TaskScheduler({
      userDataDir: dir,
      now: () => new Date(2026, 4, 4, 8, 0, 0, 0).getTime(),
      onTriggered: (event) => triggered.push(event),
      runReadonlyTask
    })
    schedulers.push(scheduler)
    await scheduler.initialize()

    const remindId = '00000000-0000-4000-8000-000000000101'
    const readonlyId = '00000000-0000-4000-8000-000000000102'
    await scheduler.manage({
      action: 'save',
      task: {
        id: remindId,
        title: 'Standup reminder',
        prompt: 'Summarize open PRs.',
        cadence: 'daily',
        time: '09:00',
        dayOfWeek: 1,
        projectId: null,
        notes: 'Focus on regressions.',
        mode: 'remind',
        enabled: true
      }
    })
    await scheduler.manage({
      action: 'save',
      task: {
        id: readonlyId,
        title: 'Config check',
        prompt: 'Check build config.',
        cadence: 'weekly',
        time: '10:00',
        dayOfWeek: 1,
        projectId: null,
        notes: 'Be concise.',
        mode: 'run-readonly',
        enabled: true
      }
    })

    await scheduler.manage({ action: 'run-now', id: remindId })
    await scheduler.manage({ action: 'run-now', id: readonlyId })

    expect(triggered[0]?.prompt).toBe('Summarize open PRs.\n\nFocus on regressions.')
    expect(triggered[1]?.prompt).toBe('Check build config.\n\nBe concise.')
    expect(runReadonlyTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: readonlyId }),
      'Check build config.\n\nBe concise.'
    )
  })
})
