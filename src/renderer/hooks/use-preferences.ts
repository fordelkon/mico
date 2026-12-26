import { getDesktopApi } from '@renderer/api'
import {
  readLegacyReadingHostMigration,
  stripLegacyReadingHostKeys
} from '@renderer/components/settings/appearances/reading-preferences'
import {
  migrateLegacyPreferences,
  resetPreferencesStoreForTests,
  type SectionKey,
  type SectionPatchValue,
  type SectionSliceSnapshot,
  type SectionUpdater,
  usePreferences
} from '@renderer/stores/preferences-store'
import type { LegacyScheduledTask, TaskCadence } from '@shared/ipc/schemas/tasks'

const LEGACY_TASKS_STORAGE_KEY = 'mico.scheduled-tasks.v1'
const VALID_CADENCES = new Set<string>(['daily', 'weekdays', 'weekly', 'manual'])

function isStringValue(value: ReturnType<typeof JSON.parse>): value is string {
  return Object.prototype.toString.call(value) === '[object String]'
}

function isBooleanValue(value: ReturnType<typeof JSON.parse>): value is boolean {
  return Object.prototype.toString.call(value) === '[object Boolean]'
}

function isNonNegativeInt(value: ReturnType<typeof JSON.parse>): value is number {
  return (
    Object.prototype.toString.call(value) === '[object Number]' &&
    Number.isInteger(value) &&
    value >= 0
  )
}

function isPlainRecord(
  value: ReturnType<typeof JSON.parse>
): value is Record<string, ReturnType<typeof JSON.parse>> {
  return Object.prototype.toString.call(value) === '[object Object]' && value !== null
}

function parseLegacyScheduledTasks(raw: string): LegacyScheduledTask[] | null {
  const decoded: ReturnType<typeof JSON.parse> = JSON.parse(raw)
  if (!Array.isArray(decoded)) return null
  const result: LegacyScheduledTask[] = []
  for (const item of decoded) {
    if (!isPlainRecord(item)) return null
    const id = item['id']
    const title = item['title']
    const prompt = item['prompt']
    if (!isStringValue(id) || id.length < 1 || id.length > 128) return null
    if (!isStringValue(title) || title.trim().length < 1 || title.trim().length > 80) return null
    if (!isStringValue(prompt) || prompt.trim().length < 1 || prompt.trim().length > 4_000) {
      return null
    }
    const rawCadence = item['cadence']
    // SAFETY: VALID_CADENCES contains the exact TaskCadence union literals.
    const cadence: TaskCadence =
      isStringValue(rawCadence) && VALID_CADENCES.has(rawCadence)
        ? (rawCadence as TaskCadence)
        : 'daily'
    const rawTime = item['time']
    const time = isStringValue(rawTime) && rawTime.length <= 16 ? rawTime : '09:00'
    const rawProjectId = item['projectId']
    const trimmedProjectId = isStringValue(rawProjectId) ? rawProjectId.trim() : null
    const projectId =
      trimmedProjectId !== null && trimmedProjectId.length >= 1 && trimmedProjectId.length <= 512
        ? trimmedProjectId
        : null
    const rawNotes = item['notes']
    const notes = isStringValue(rawNotes) && rawNotes.length <= 1_000 ? rawNotes : ''
    const rawEnabled = item['enabled']
    const enabled = isBooleanValue(rawEnabled) ? rawEnabled : true
    const rawCreatedAt = item['createdAt']
    const rawUpdatedAt = item['updatedAt']
    const task: LegacyScheduledTask = {
      id,
      title: title.trim(),
      prompt: prompt.trim(),
      cadence,
      time,
      projectId,
      notes,
      enabled
    }
    if (isNonNegativeInt(rawCreatedAt)) task.createdAt = rawCreatedAt
    if (isNonNegativeInt(rawUpdatedAt)) task.updatedAt = rawUpdatedAt
    result.push(task)
  }
  return result
}

let migrationRun: Promise<void> | undefined

/** Idempotently migrates legacy localStorage host preferences & scheduled tasks once per boot. */
function runLegacyStorageMigrations(): Promise<void> {
  if (migrationRun) return migrationRun
  migrationRun = (async () => {
    const api = getDesktopApi()
    if (api?.preferences?.migrateLegacy) {
      const legacy = readLegacyReadingHostMigration()
      if (legacy.hasLegacyKeys) {
        const hasValues =
          legacy.payload.defaultPermissionMode !== undefined ||
          legacy.payload.thinkingDepth !== undefined
        try {
          if (hasValues) {
            await migrateLegacyPreferences(legacy.payload)
          }
          stripLegacyReadingHostKeys()
        } catch {
          // Leave legacy keys untouched for retry on next launch.
        }
      }
    }

    if (api?.tasks?.manage) {
      try {
        const raw = window.localStorage.getItem(LEGACY_TASKS_STORAGE_KEY)
        if (raw) {
          const tasks = parseLegacyScheduledTasks(raw)
          if (tasks && tasks.length > 0) {
            await api.tasks.manage({ action: 'migrate-legacy', tasks })
          }
          window.localStorage.removeItem(LEGACY_TASKS_STORAGE_KEY)
        }
      } catch {
        // Leave legacy tasks untouched for retry on next launch.
      }
    }
  })()
  return migrationRun
}

/** Test-only seam to isolate store state across Vitest cases without vi.mock. */
function __resetPreferencesStoreForTests(): void {
  migrationRun = undefined
  resetPreferencesStoreForTests()
}

export {
  __resetPreferencesStoreForTests,
  runLegacyStorageMigrations,
  usePreferences,
  type SectionKey,
  type SectionPatchValue,
  type SectionSliceSnapshot,
  type SectionUpdater
}
