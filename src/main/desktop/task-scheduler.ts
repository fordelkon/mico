import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Notification, powerMonitor } from 'electron'
import * as z from 'zod'
import { JsonDocument } from '@main/data/atomic-json'
import {
  MAX_SCHEDULED_TASKS,
  ScheduledTaskInputSchema,
  TaskRunStatusSchema,
  TaskTimeSchema,
  type ScheduledTaskView,
  type TaskCadence,
  type TaskTriggeredEvent,
  type TasksRequest,
  type TasksView
} from '@shared/ipc/schemas/tasks'

const TICK_INTERVAL_MS = 30_000

const StoredScheduledTaskSchema = ScheduledTaskInputSchema.extend({
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastRunAt: z.number().int().nonnegative().nullable().default(null),
  lastRunStatus: TaskRunStatusSchema.nullable().default(null),
  lastSessionId: z.string().nullable().default(null),
  lastError: z.string().max(500).nullable().default(null),
  lastScheduledSlot: z.string().nullable().default(null)
})

const StoredTasksDocumentSchema = z.strictObject({
  version: z.literal(1),
  migratedLegacyV1: z.boolean().default(false),
  tasks: z.array(StoredScheduledTaskSchema).max(MAX_SCHEDULED_TASKS).default([])
})

type StoredScheduledTask = z.output<typeof StoredScheduledTaskSchema>
type StoredTasksDocument = z.output<typeof StoredTasksDocumentSchema>

interface TaskSchedulerDependencies {
  userDataDir: string
  now?: () => number
  createId?: () => string
  onTriggered?: (event: TaskTriggeredEvent) => void
  onRunningChanged?: (taskId: string | null) => void
  focusWindow?: () => void
  runReadonlyTask?: (
    task: StoredScheduledTask,
    effectivePrompt: string
  ) => Promise<{ sessionId: string }>
}

const MAX_EVENT_PROMPT_LENGTH = 4_000

function composeTaskPrompt(task: Pick<StoredScheduledTask, 'prompt' | 'notes'>): string {
  const notes = task.notes?.trim()
  return notes ? `${task.prompt}\n\n${notes}` : task.prompt
}

interface ParsedTime {
  hours: number
  minutes: number
}

function parseTime(time: string): ParsedTime {
  const [h, m] = time.split(':').map((part) => Number(part))
  return {
    hours: Number.isInteger(h) && h >= 0 && h <= 23 ? h : 9,
    minutes: Number.isInteger(m) && m >= 0 && m <= 59 ? m : 0
  }
}

function formatSlotKey(date: Date): string {
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`
}

function matchesCadence(date: Date, cadence: TaskCadence, dayOfWeek: number): boolean {
  const day = date.getDay()
  if (cadence === 'daily') return true
  if (cadence === 'weekdays') return day >= 1 && day <= 5
  if (cadence === 'weekly') return day === dayOfWeek
  return false
}

function isDue(task: StoredScheduledTask, slot: Date, slotKey: string): boolean {
  if (!task.enabled || !matchesCadence(slot, task.cadence, task.dayOfWeek)) return false
  // A delayed tick must not overwrite a newer claim after a schedule change.
  if (task.lastScheduledSlot !== null && task.lastScheduledSlot >= slotKey) return false
  const { hours, minutes } = parseTime(task.time)
  return hours === slot.getHours() && minutes === slot.getMinutes()
}

function computeNextRunAt(task: StoredScheduledTask, nowMs: number): number | null {
  if (!task.enabled || task.cadence === 'manual') return null
  const { hours, minutes } = parseTime(task.time)
  const candidate = new Date(nowMs)
  candidate.setSeconds(0, 0)
  candidate.setHours(hours, minutes, 0, 0)
  if (candidate.getTime() <= nowMs) {
    candidate.setDate(candidate.getDate() + 1)
  }
  for (let offset = 0; offset < 8; offset += 1) {
    if (matchesCadence(candidate, task.cadence, task.dayOfWeek)) {
      return candidate.getTime()
    }
    candidate.setDate(candidate.getDate() + 1)
  }
  return null
}

function toTaskView(task: StoredScheduledTask, nowMs: number): ScheduledTaskView {
  const { lastScheduledSlot: _slot, ...rest } = task
  return {
    ...rest,
    nextRunAt: computeNextRunAt(task, nowMs)
  }
}

function sanitizeLegacyTime(raw: string): string {
  const parsed = TaskTimeSchema.safeParse(raw)
  return parsed.success ? parsed.data : '09:00'
}

class TaskScheduler {
  private document?: JsonDocument<StoredTasksDocument>
  private timer?: ReturnType<typeof setInterval>
  private readonly now: () => number
  private readonly createId: () => string
  private readonly onResume = (): void => {
    void this.tick()
  }
  private runningTaskId?: string
  private stopped = false

  constructor(private readonly dependencies: TaskSchedulerDependencies) {
    this.now = dependencies.now ?? Date.now
    this.createId = dependencies.createId ?? randomUUID
  }

  async initialize(): Promise<void> {
    const filePath = join(this.dependencies.userDataDir, 'tasks.json')
    let parsed: StoredTasksDocument = { version: 1, migratedLegacyV1: false, tasks: [] }
    try {
      const raw = await readFile(filePath, 'utf8')
      parsed = StoredTasksDocumentSchema.parse(JSON.parse(raw))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        console.warn('Could not read scheduled tasks. Starting from an empty list.')
      }
    }
    this.document = new JsonDocument(filePath, parsed, { mode: 0o600 })
    this.startTimer()
  }

  dispose(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    try {
      powerMonitor.off('resume', this.onResume)
    } catch {
      // Ignored in non-Electron test environments.
    }
  }

  async manage(request: TasksRequest): Promise<TasksView> {
    const doc = this.requireDocument()
    const nowMs = this.now()
    switch (request.action) {
      case 'list':
        return this.toView(doc.value, nowMs)
      case 'save': {
        const input = ScheduledTaskInputSchema.parse(request.task)
        const saved = await doc.update((current) => {
          const existing = current.tasks.find((item) => item.id === input.id)
          const remaining = current.tasks.filter((item) => item.id !== input.id)
          if (!existing && remaining.length >= MAX_SCHEDULED_TASKS) {
            throw new Error(`Scheduled tasks support up to ${MAX_SCHEDULED_TASKS} items.`)
          }
          const nextTask: StoredScheduledTask = {
            ...input,
            createdAt: existing?.createdAt ?? nowMs,
            updatedAt: nowMs,
            lastRunAt: existing?.lastRunAt ?? null,
            lastRunStatus: existing?.lastRunStatus ?? null,
            lastSessionId: existing?.lastSessionId ?? null,
            lastError: existing?.lastError ?? null,
            lastScheduledSlot: existing?.lastScheduledSlot ?? null
          }
          return { ...current, tasks: [nextTask, ...remaining] }
        })
        return this.toView(saved, nowMs)
      }
      case 'toggle': {
        const saved = await doc.update((current) => ({
          ...current,
          tasks: current.tasks.map((item) =>
            item.id === request.id ? { ...item, enabled: request.enabled, updatedAt: nowMs } : item
          )
        }))
        return this.toView(saved, nowMs)
      }
      case 'remove': {
        const saved = await doc.update((current) => ({
          ...current,
          tasks: current.tasks.filter((item) => item.id !== request.id)
        }))
        return this.toView(saved, nowMs)
      }
      case 'migrate-legacy': {
        const saved = await doc.update((current) => {
          if (current.migratedLegacyV1) return current
          const existingIds = new Set(current.tasks.map((item) => item.id))
          const merged = [...current.tasks]
          for (const legacy of request.tasks) {
            if (merged.length >= MAX_SCHEDULED_TASKS) break
            const id = z.uuid().safeParse(legacy.id).success ? legacy.id : this.createId()
            if (existingIds.has(id)) continue
            existingIds.add(id)
            merged.push({
              id,
              title: legacy.title,
              prompt: legacy.prompt,
              cadence: legacy.cadence,
              time: sanitizeLegacyTime(legacy.time),
              dayOfWeek: 1,
              projectId: legacy.projectId,
              notes: legacy.notes,
              mode: 'remind',
              enabled: legacy.enabled,
              createdAt: legacy.createdAt ?? nowMs,
              updatedAt: legacy.updatedAt ?? nowMs,
              lastRunAt: null,
              lastRunStatus: null,
              lastSessionId: null,
              lastError: null,
              lastScheduledSlot: null
            })
          }
          return { ...current, migratedLegacyV1: true, tasks: merged }
        })
        return this.toView(saved, nowMs)
      }
      case 'run-now': {
        const task = doc.value.tasks.find((item) => item.id === request.id)
        if (!task) throw new Error('Scheduled task not found.')
        await this.executeTask(task)
        return this.toView(doc.value, this.now())
      }
    }
  }

  async tick(): Promise<void> {
    if (this.stopped || !this.document) return
    const slot = new Date(this.now())
    const slotKey = formatSlotKey(slot)
    for (const task of this.document.value.tasks) {
      if (this.stopped) return
      if (!isDue(task, slot, slotKey)) continue

      // Previous tasks may have awaited work. Claim the current definition in
      // the same serialized update that checks eligibility and deduplicates ticks.
      let claimed: StoredScheduledTask | undefined
      await this.document.update((current) => {
        const latest = current.tasks.find((item) => item.id === task.id)
        if (this.stopped || !latest || !isDue(latest, slot, slotKey)) return current
        latest.lastScheduledSlot = slotKey
        claimed = latest
        return current
      })
      if (claimed && !this.stopped) await this.executeTask(claimed)
    }
  }

  private async executeTask(task: StoredScheduledTask): Promise<void> {
    const nowMs = this.now()

    const effectivePrompt = composeTaskPrompt(task)
    const eventPrompt = effectivePrompt.slice(0, MAX_EVENT_PROMPT_LENGTH)

    if (task.mode === 'remind' || !this.dependencies.runReadonlyTask) {
      await this.recordOutcome(task.id, {
        lastRunAt: nowMs,
        lastRunStatus: 'reminded',
        lastSessionId: null,
        lastError: null
      })
      this.notifyUser(task.title, 'Scheduled task ready to run in Mico.')
      this.dependencies.onTriggered?.({
        taskId: task.id,
        title: task.title,
        prompt: eventPrompt,
        projectId: task.projectId,
        mode: 'remind',
        sessionId: null,
        status: 'reminded',
        error: null
      })
      return
    }

    if (this.runningTaskId) {
      await this.recordOutcome(task.id, {
        lastRunAt: nowMs,
        lastRunStatus: 'skipped',
        lastSessionId: null,
        lastError: 'Another scheduled background run was already in progress.'
      })
      return
    }

    this.runningTaskId = task.id
    try {
      this.dependencies.onRunningChanged?.(task.id)
      const { sessionId } = await this.dependencies.runReadonlyTask(task, effectivePrompt)
      await this.recordOutcome(task.id, {
        lastRunAt: this.now(),
        lastRunStatus: 'completed',
        lastSessionId: sessionId,
        lastError: null
      })
      this.notifyUser(task.title, 'Read-only background task finished. Open Mico to review.')
      this.dependencies.onTriggered?.({
        taskId: task.id,
        title: task.title,
        prompt: eventPrompt,
        projectId: task.projectId,
        mode: 'run-readonly',
        sessionId,
        status: 'completed',
        error: null
      })
    } catch (error) {
      const message = (error instanceof Error ? error.message : 'Scheduled task failed.').slice(
        0,
        500
      )
      await this.recordOutcome(task.id, {
        lastRunAt: this.now(),
        lastRunStatus: 'failed',
        lastSessionId: null,
        lastError: message
      })
      this.notifyUser(task.title, `Scheduled task failed: ${message}`)
      this.dependencies.onTriggered?.({
        taskId: task.id,
        title: task.title,
        prompt: eventPrompt,
        projectId: task.projectId,
        mode: 'run-readonly',
        sessionId: null,
        status: 'failed',
        error: message
      })
    } finally {
      this.runningTaskId = undefined
      this.dependencies.onRunningChanged?.(null)
    }
  }

  private async recordOutcome(
    taskId: string,
    outcome: Pick<
      StoredScheduledTask,
      'lastRunAt' | 'lastRunStatus' | 'lastSessionId' | 'lastError'
    >
  ): Promise<void> {
    const doc = this.requireDocument()
    await doc.update((current) => ({
      ...current,
      tasks: current.tasks.map((item) => (item.id === taskId ? { ...item, ...outcome } : item))
    }))
  }

  private notifyUser(title: string, body: string): void {
    try {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title: `Mico · ${title}`, body })
      notification.on('click', () => {
        this.dependencies.focusWindow?.()
      })
      notification.show()
    } catch {
      // Ignore notification errors in headless/test runs.
    }
  }

  private startTimer(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => {
      void this.tick()
    }, TICK_INTERVAL_MS)
    this.timer.unref()
    try {
      powerMonitor.on('resume', this.onResume)
    } catch {
      // Ignored in non-Electron test environments.
    }
  }

  private requireDocument(): JsonDocument<StoredTasksDocument> {
    if (!this.document) throw new Error('Scheduled task service is not initialized.')
    return this.document
  }

  private toView(doc: StoredTasksDocument, nowMs: number): TasksView {
    return {
      runningTaskId: this.runningTaskId,
      tasks: doc.tasks.map((task) => toTaskView(task, nowMs))
    }
  }
}

export {
  TaskScheduler,
  composeTaskPrompt,
  computeNextRunAt,
  type StoredScheduledTask,
  type TaskSchedulerDependencies
}
