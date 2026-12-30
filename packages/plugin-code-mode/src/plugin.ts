import { type AgentPlugin, definePlugin } from '@mico/coding-agent'
import { FileContentTracker, registerTool } from '@mico/coding-agent/primitives'

import type { QuickJsWarmWorkerPool } from './sandbox'
import {
  type CodeModeEditPlanFileOperations,
  CodeModeEditPlanStore,
  type CodeModeEditPlanSyntaxChecker
} from './tools/edit-plan'
import { createEditPlanTools } from './tools/edit-plan-tools'

interface CodeModePluginOptions {
  /** Register transactional `PlanEdits` & `ApplyEditPlan` tools (default: `true`). */
  readonly editPlan?: boolean
  /** Optional custom QuickJS worker pool (lazily managed and disposed in `onDispose`). */
  readonly workerPool?: QuickJsWarmWorkerPool
  /** Optional host-injected worker entrypoint path (keeps Electron ASAR paths out of the library). */
  readonly workerEntryPath?: string
  readonly fileOperations?: Partial<CodeModeEditPlanFileOperations>
  readonly allowProtectedPaths?: boolean
  /** Optional host-injected post-write syntax checker for `ApplyEditPlan`. */
  readonly checkSyntax?: CodeModeEditPlanSyntaxChecker
}

/**
 * Official Code Mode plugin (`@mico/plugin-code-mode`):
 * - Isolates `PlanEdits` / `ApplyEditPlan` and QuickJS worker pool lifecycle out of the minimal kernel
 * - Zero QuickJS memory/workers allocated unless this plugin is installed and used
 * - Drains and disposes its worker pool cleanly in `api.onDispose()`
 */
function createCodeModePlugin(options: CodeModePluginOptions = {}): AgentPlugin {
  const ownsPool = options.workerPool === undefined
  let pool: QuickJsWarmWorkerPool | undefined = options.workerPool

  return definePlugin({
    name: 'mico-code-mode',
    setup(api) {
      if (options.editPlan !== false) {
        const [planEdits, applyEditPlan] = createEditPlanTools({
          store: new CodeModeEditPlanStore(),
          contentTracker: new FileContentTracker(),
          allowProtectedPaths: options.allowProtectedPaths,
          fileOperations: options.fileOperations,
          checkSyntax: options.checkSyntax
        })
        api.registerTool(registerTool(planEdits))
        api.registerTool(registerTool(applyEditPlan))
        api.registerPromptSection({
          id: 'code-mode-edit-plan',
          heading: 'Transactional Multi-File Edits',
          content:
            'For coordinated multi-file changes, dry-run with PlanEdits first and commit atomically with ApplyEditPlan using the returned planHash.',
          priority: 60
        })
      }

      api.onDispose(async () => {
        if (ownsPool && pool !== undefined) {
          pool.beginShutdown()
          await pool.drain()
          pool = undefined
        }
      })
    }
  })
}

export { type CodeModePluginOptions, createCodeModePlugin }
