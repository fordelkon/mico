import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as z from 'zod'
import { JsonDocument } from '@main/data/atomic-json'
import {
  type DesktopSettings,
  type LegacyPreferencesMigration,
  type PreferencePatch,
  type Preferences,
  PreferencesSchema
} from '@shared/ipc/schemas/preferences'
import { RESERVED_PROMPT_NAMES } from '@shared/ipc/schemas/workspace-settings'

const StoredPreferencesSchema = PreferencesSchema.extend({
  migrations: z
    .strictObject({
      legacyReadingV1: z.boolean().default(false)
    })
    .prefault({})
})

type StoredPreferences = z.output<typeof StoredPreferencesSchema>
type JsonMap = Record<string, z.infer<ReturnType<typeof z.json>>>

function isJsonMap(value: z.infer<ReturnType<typeof z.json>> | undefined): value is JsonMap {
  return value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value
}

function asString(value: z.infer<ReturnType<typeof z.json>> | undefined): string | undefined {
  const parsed = z.string().safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function normalizeLegacyPreferences(raw: JsonMap) {
  const next = { ...raw }
  if (isJsonMap(next.agents)) {
    const agents = { ...next.agents }
    delete agents.defaultPermissionMode
    if (agents.defaultApprovalMode === 'accept-edits') agents.defaultApprovalMode = 'ask'
    if (isJsonMap(agents.permissions) && isJsonMap(agents.permissions.autoClassify)) {
      const autoClassify = { ...agents.permissions.autoClassify }
      delete autoClassify.enabled
      agents.permissions = { ...agents.permissions, autoClassify }
    }
    next.agents = agents
  }
  if (isJsonMap(next.desktop)) {
    const desktop = { ...next.desktop }
    const titleModel = asString(desktop.titleModel)
    if (titleModel !== undefined && !titleModel.trim()) {
      desktop.titleModel = null
    }
    const compactionModel = asString(desktop.compactionModel)
    if (compactionModel !== undefined && !compactionModel.trim()) {
      desktop.compactionModel = null
    }
    next.desktop = desktop
  }
  if (isJsonMap(next.workspace) && Array.isArray(next.workspace.prompts)) {
    const workspace = { ...next.workspace }
    const usedNames = new Set<string>()
    for (const item of next.workspace.prompts) {
      if (isJsonMap(item)) {
        const name = asString(item.name)
        if (name !== undefined) usedNames.add(name.trim())
      }
    }
    workspace.prompts = next.workspace.prompts.map((item) => {
      if (!isJsonMap(item)) return item
      const name = asString(item.name)
      if (name === undefined) return item
      const trimmed = name.trim()
      if (!RESERVED_PROMPT_NAMES.has(trimmed)) return item
      let candidate = `${trimmed}-custom`
      let suffix = 2
      while (usedNames.has(candidate)) {
        candidate = `${trimmed}-custom-${suffix++}`
      }
      usedNames.add(candidate)
      return { ...item, name: candidate }
    })
    next.workspace = workspace
  }
  return next
}

function toPublicPreferences(stored: StoredPreferences): Preferences {
  const { migrations: _migrations, ...publicPreferences } = stored
  return publicPreferences
}

function mergePreferences(current: StoredPreferences, patch: PreferencePatch): StoredPreferences {
  let nextDesktop = current.desktop
  if (patch.desktop) {
    const { notifications, ...rest } = patch.desktop
    nextDesktop = {
      ...current.desktop,
      ...rest,
      notifications: notifications
        ? { ...current.desktop.notifications, ...notifications }
        : current.desktop.notifications
    }
  }

  let nextAgents = current.agents
  if (patch.agents) {
    const { permissions, sandbox, harness, mcp, research, ...rest } = patch.agents
    let nextHarness = current.agents.harness
    if (harness) {
      nextHarness = {
        ...current.agents.harness,
        verificationGate: harness.verificationGate
          ? { ...current.agents.harness.verificationGate, ...harness.verificationGate }
          : current.agents.harness.verificationGate,
        reasoningSandwich: harness.reasoningSandwich
          ? { ...current.agents.harness.reasoningSandwich, ...harness.reasoningSandwich }
          : current.agents.harness.reasoningSandwich,
        specCritic: harness.specCritic
          ? { ...current.agents.harness.specCritic, ...harness.specCritic }
          : current.agents.harness.specCritic
      }
      if (harness.localContextSnapshot !== undefined) {
        nextHarness.localContextSnapshot = harness.localContextSnapshot
      }
      if (harness.editFeedback !== undefined) {
        nextHarness.editFeedback = harness.editFeedback
      }
    }
    let nextPermissions = current.agents.permissions
    if (permissions) {
      const { autoClassify, ...restPermissions } = permissions
      nextPermissions = {
        ...current.agents.permissions,
        ...restPermissions,
        autoClassify: autoClassify
          ? {
              ...current.agents.permissions.autoClassify,
              ...autoClassify,
              rules: autoClassify.rules
                ? {
                    ...current.agents.permissions.autoClassify.rules,
                    ...autoClassify.rules
                  }
                : current.agents.permissions.autoClassify.rules
            }
          : current.agents.permissions.autoClassify
      }
    }
    nextAgents = {
      ...current.agents,
      ...rest,
      permissions: nextPermissions,
      sandbox: sandbox ? { ...current.agents.sandbox, ...sandbox } : current.agents.sandbox,
      mcp: mcp ? { ...current.agents.mcp, ...mcp } : current.agents.mcp,
      research: research ? { ...current.agents.research, ...research } : current.agents.research,
      harness: nextHarness
    }
  }

  const nextSkills = patch.skills ? { ...current.skills, ...patch.skills } : current.skills
  const nextWorkspace = patch.workspace
    ? { ...current.workspace, ...patch.workspace }
    : current.workspace

  const touchedMigratedKey = patch.desktop?.defaultThinkingDepth !== undefined

  return StoredPreferencesSchema.parse({
    desktop: nextDesktop,
    skills: nextSkills,
    agents: nextAgents,
    workspace: nextWorkspace,
    migrations: touchedMigratedKey
      ? { ...current.migrations, legacyReadingV1: true }
      : current.migrations
  })
}

class PreferencesStore {
  private readonly listeners = new Set<(preferences: Preferences) => void>()

  private constructor(private readonly document: JsonDocument<StoredPreferences>) {}

  static async open(directory: string): Promise<PreferencesStore> {
    const path = join(directory, 'settings.json')
    try {
      const rawJson = z.record(z.string(), z.json()).parse(JSON.parse(await readFile(path, 'utf8')))
      const normalized = normalizeLegacyPreferences(rawJson)
      const parsed = StoredPreferencesSchema.parse(normalized)
      return new PreferencesStore(new JsonDocument(path, parsed))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      const defaults = StoredPreferencesSchema.parse({
        desktop: {},
        skills: {},
        agents: {},
        workspace: {}
      })
      return new PreferencesStore(new JsonDocument(path, defaults))
    }
  }

  onChange(listener: (preferences: Preferences) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get(): Preferences {
    return toPublicPreferences(this.document.value)
  }

  async update(patch: PreferencePatch): Promise<Preferences> {
    const saved = await this.document.update((current) => mergePreferences(current, patch))
    const publicSnapshot = toPublicPreferences(saved)
    this.emit(publicSnapshot)
    return publicSnapshot
  }

  async patchDesktop(updater: (current: DesktopSettings) => DesktopSettings): Promise<Preferences> {
    const saved = await this.document.update((current) =>
      StoredPreferencesSchema.parse({
        ...current,
        desktop: updater(current.desktop)
      })
    )
    const publicSnapshot = toPublicPreferences(saved)
    this.emit(publicSnapshot)
    return publicSnapshot
  }

  async migrateLegacy(payload: LegacyPreferencesMigration): Promise<Preferences> {
    let changed = false
    const saved = await this.document.update((current) => {
      if (current.migrations.legacyReadingV1) return current
      const nextDesktop = { ...current.desktop }
      if (payload.thinkingDepth !== undefined && nextDesktop.defaultThinkingDepth === 'last') {
        nextDesktop.defaultThinkingDepth = payload.thinkingDepth
      }
      changed = true
      return StoredPreferencesSchema.parse({
        ...current,
        desktop: nextDesktop,
        migrations: { ...current.migrations, legacyReadingV1: true }
      })
    })
    const publicSnapshot = toPublicPreferences(saved)
    if (changed) this.emit(publicSnapshot)
    return publicSnapshot
  }

  private emit(snapshot: Preferences): void {
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }
}

export { PreferencesStore }
