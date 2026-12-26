import type { ContextMeasurement } from '@mico/protocol'
import { type DesktopPlatform, getDesktopApi } from '@renderer/api'
import {
  DEFAULT_WORKSPACE_DOCK_WIDTH,
  MAX_WORKSPACE_DOCK_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  MIN_WORKSPACE_DOCK_WIDTH,
  WORKSPACE_DOCK_WIDTH_STORAGE_KEY
} from '@renderer/lib'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'

type WorkspaceDockTab = 'changes' | 'files' | 'terminal' | 'agents' | 'plan' | 'context'

interface DockTabButtonRefs {
  changes: HTMLButtonElement | null
  files: HTMLButtonElement | null
  terminal: HTMLButtonElement | null
  agents: HTMLButtonElement | null
  plan: HTMLButtonElement | null
  context: HTMLButtonElement | null
}

interface WorkspaceDockTabDefinition {
  readonly id: WorkspaceDockTab
  readonly label: string
}

const CONTEXT_BUDGET_BADGE_THRESHOLD = 70

const WORKSPACE_DOCK_TABS: readonly WorkspaceDockTabDefinition[] = [
  { id: 'changes', label: 'Changes' },
  { id: 'files', label: 'Files' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'agents', label: 'Agents' },
  { id: 'plan', label: 'Plan' },
  { id: 'context', label: 'Context' }
]

function clampDockWidth(width: number, maxWidth: number = MAX_WORKSPACE_DOCK_WIDTH): number {
  const upper = Math.max(MIN_WORKSPACE_DOCK_WIDTH, Math.min(MAX_WORKSPACE_DOCK_WIDTH, maxWidth))
  return Math.max(MIN_WORKSPACE_DOCK_WIDTH, Math.min(upper, Math.round(width)))
}

function getMaxAllowedDockWidth(availableWidth?: number): number {
  if (availableWidth && availableWidth > 0) {
    return Math.max(
      MIN_WORKSPACE_DOCK_WIDTH,
      Math.min(MAX_WORKSPACE_DOCK_WIDTH, Math.floor(availableWidth - MIN_CHAT_COLUMN_WIDTH))
    )
  }
  return MAX_WORKSPACE_DOCK_WIDTH
}

function getDynamicMaxDockWidth(availableWidth?: number): number {
  if (availableWidth && availableWidth > 0) {
    return getMaxAllowedDockWidth(availableWidth)
  }
  const viewportWidth = window.innerWidth || MAX_WORKSPACE_DOCK_WIDTH * 2
  return Math.max(
    MIN_WORKSPACE_DOCK_WIDTH,
    Math.min(MAX_WORKSPACE_DOCK_WIDTH, Math.floor(viewportWidth * 0.55))
  )
}

function getExpandedDockWidth(maxAllowedWidth: number, availableWidth?: number): number {
  const referenceWidth =
    availableWidth && availableWidth > 0
      ? availableWidth
      : window.innerWidth || MAX_WORKSPACE_DOCK_WIDTH * 2
  return clampDockWidth(Math.max(560, Math.floor(referenceWidth * 0.55)), maxAllowedWidth)
}

function readStoredDockWidth(): number {
  try {
    const raw = window.localStorage.getItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY)
    if (!raw) return DEFAULT_WORKSPACE_DOCK_WIDTH
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed)) return DEFAULT_WORKSPACE_DOCK_WIDTH
    return clampDockWidth(parsed)
  } catch {
    return DEFAULT_WORKSPACE_DOCK_WIDTH
  }
}

function writeStoredDockWidth(width: number): void {
  try {
    window.localStorage.setItem(WORKSPACE_DOCK_WIDTH_STORAGE_KEY, String(clampDockWidth(width)))
  } catch {
    // Ignore storage failures in restricted or read-only browser contexts.
  }
}

function parseDesktopPlatform(value: string | null | undefined): DesktopPlatform | null {
  if (value === 'darwin' || value === 'win32' || value === 'linux') {
    return value
  }
  return null
}

function readInitialDesktopPlatform(): DesktopPlatform | null {
  const domPlatform = parseDesktopPlatform(
    document.querySelector('[data-platform]')?.getAttribute('data-platform')
  )
  if (domPlatform) return domPlatform
  return parseDesktopPlatform(getDesktopApi()?.windowControls?.platform)
}

function readShortcutDigitIndex(event: KeyboardEvent): number | null {
  if (event.code >= 'Digit1' && event.code <= 'Digit6') {
    return Number(event.code.slice(5)) - 1
  }
  if (event.key >= '1' && event.key <= '6') {
    return Number(event.key) - 1
  }
  return null
}

function formatTabShortcutHint(index: number, platform: DesktopPlatform | null): string {
  const digit = index + 1
  return platform === 'darwin' ? `⌘⌥${digit}` : `Ctrl+Alt+${digit}`
}

function computeContextBudgetPct(contextMeasurement?: ContextMeasurement): number | null {
  const budget = contextMeasurement?.applicationInputBudgetTokens
  if (!contextMeasurement || !budget || budget <= 0) return null
  return Math.round((contextMeasurement.estimatedInputTokens * 100) / budget)
}

function getContextBudgetToneClass(budgetPct: number | null): string {
  if (budgetPct !== null && budgetPct >= 95) return 'font-medium text-destructive'
  if (budgetPct !== null && budgetPct >= 80) return 'font-medium text-warning'
  return 'text-text-tertiary'
}

async function fetchSessionDiagnostics(sessionId: string): Promise<SessionDiagnostics | null> {
  const sessionsApi = getDesktopApi()?.sessions
  if (sessionsApi?.diagnostics) {
    return sessionsApi.diagnostics(sessionId)
  }
  if (sessionsApi?.contextProjections) {
    const projections = await sessionsApi.contextProjections(sessionId)
    return projections.diagnostics
  }
  return null
}

export {
  clampDockWidth,
  computeContextBudgetPct,
  CONTEXT_BUDGET_BADGE_THRESHOLD,
  type DesktopPlatform,
  type DockTabButtonRefs,
  fetchSessionDiagnostics,
  formatTabShortcutHint,
  getContextBudgetToneClass,
  getDynamicMaxDockWidth,
  getExpandedDockWidth,
  getMaxAllowedDockWidth,
  parseDesktopPlatform,
  readInitialDesktopPlatform,
  readShortcutDigitIndex,
  readStoredDockWidth,
  WORKSPACE_DOCK_TABS,
  type WorkspaceDockTab,
  type WorkspaceDockTabDefinition,
  writeStoredDockWidth
}
