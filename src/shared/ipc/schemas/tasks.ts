import * as z from 'zod'

const MAX_SCHEDULED_TASKS = 50
const TaskCadenceSchema = z.enum(['daily', 'weekdays', 'weekly', 'manual'])
const TaskExecutionModeSchema = z.enum(['remind', 'run-readonly'])
const TaskRunStatusSchema = z.enum(['reminded', 'completed', 'failed', 'skipped'])
const TaskTimeSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (00:00–23:59).')

const ScheduledTaskInputSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(4_000),
  cadence: TaskCadenceSchema,
  time: TaskTimeSchema,
  dayOfWeek: z.number().int().min(0).max(6).default(1),
  projectId: z.string().trim().min(1).max(512).nullable(),
  notes: z.string().trim().max(1_000).default(''),
  mode: TaskExecutionModeSchema.default('remind'),
  enabled: z.boolean().default(true)
})

const ScheduledTaskViewSchema = ScheduledTaskInputSchema.extend({
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastRunAt: z.number().int().nonnegative().nullable(),
  lastRunStatus: TaskRunStatusSchema.nullable(),
  lastSessionId: z.string().nullable(),
  lastError: z.string().max(500).nullable(),
  nextRunAt: z.number().int().nonnegative().nullable()
})

const LegacyScheduledTaskSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(4_000),
  cadence: TaskCadenceSchema.catch('daily'),
  time: z.string().max(16).catch('09:00'),
  projectId: z.string().trim().min(1).max(512).nullable().catch(null),
  notes: z.string().max(1_000).catch(''),
  enabled: z.boolean().catch(true),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional()
})

const TasksRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('save'), task: ScheduledTaskInputSchema }),
  z.strictObject({ action: z.literal('toggle'), id: z.uuid(), enabled: z.boolean() }),
  z.strictObject({ action: z.literal('remove'), id: z.uuid() }),
  z.strictObject({ action: z.literal('run-now'), id: z.uuid() }),
  z.strictObject({
    action: z.literal('migrate-legacy'),
    tasks: z.array(LegacyScheduledTaskSchema).max(MAX_SCHEDULED_TASKS)
  })
])

const TasksViewSchema = z.strictObject({
  runningTaskId: z.uuid().optional(),
  tasks: z.array(ScheduledTaskViewSchema).max(MAX_SCHEDULED_TASKS)
})

const TaskTriggeredEventSchema = z.strictObject({
  taskId: z.uuid(),
  title: z.string().min(1).max(80),
  prompt: z.string().min(1).max(4_000),
  projectId: z.string().min(1).max(512).nullable(),
  mode: TaskExecutionModeSchema,
  sessionId: z.string().nullable(),
  status: TaskRunStatusSchema,
  error: z.string().max(500).nullable().optional()
})

type TaskCadence = z.output<typeof TaskCadenceSchema>
type TaskExecutionMode = z.output<typeof TaskExecutionModeSchema>
type TaskRunStatus = z.output<typeof TaskRunStatusSchema>
type ScheduledTaskInput = z.input<typeof ScheduledTaskInputSchema>
type ScheduledTaskView = z.output<typeof ScheduledTaskViewSchema>
type LegacyScheduledTask = z.output<typeof LegacyScheduledTaskSchema>
type TasksRequest = z.input<typeof TasksRequestSchema>
type TasksView = z.output<typeof TasksViewSchema>
type TaskTriggeredEvent = z.output<typeof TaskTriggeredEventSchema>

export {
  LegacyScheduledTaskSchema,
  MAX_SCHEDULED_TASKS,
  ScheduledTaskInputSchema,
  ScheduledTaskViewSchema,
  TaskCadenceSchema,
  TaskExecutionModeSchema,
  TaskRunStatusSchema,
  TaskTimeSchema,
  TaskTriggeredEventSchema,
  TasksRequestSchema,
  TasksViewSchema,
  type LegacyScheduledTask,
  type ScheduledTaskInput,
  type ScheduledTaskView,
  type TaskCadence,
  type TaskExecutionMode,
  type TaskRunStatus,
  type TaskTriggeredEvent,
  type TasksRequest,
  type TasksView
}
