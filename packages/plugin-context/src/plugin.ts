import {
  adaptLegacyExtension,
  type AgentPlugin,
  definePlugin,
  defineStateKey
} from '@mico/coding-agent'
import { type ObservationBackingStore, registerTool } from '@mico/coding-agent/primitives'
import {
  createFrontierHarnessExtensions,
  type FrontierHarnessExtensionOptions
} from './extensions/frontier'
import { crushLogOrDiffObservation } from './observations/log-crusher'
import { TurnObservations } from './observations/observations'
import { createReadToolResult } from './tools/read-tool-result'

interface ContextPluginOptions {
  /** Optional durable CAS + search observation backing store. */
  readonly backingStore?: ObservationBackingStore
  /** Byte threshold above which Bash/Grep outputs are spilled and log-crushed before returning. */
  readonly crushThresholdChars?: number
  /** Optional frontier harness bundle (VerificationGate, SpecCritic, EditFeedback, etc.). */
  readonly frontier?: FrontierHarnessExtensionOptions | false
}

const DEFAULT_CRUSH_THRESHOLD_CHARS = 8_192

const observationsStateKey = defineStateKey<{
  readonly observations: TurnObservations
  crushedCount: number
}>({
  id: 'plugin:context:observations',
  initial: () => ({ observations: new TurnObservations(), crushedCount: 0 }),
  onReset: () => ({ observations: new TurnObservations(), crushedCount: 0 })
})

/**
 * Official Context & Frontier plugin (`@mico/plugin-context`):
 * - Registers `ReadToolResult` backed by `TurnObservations` (with optional durable CAS port)
 * - Spills and log-crushes verbose Bash/Grep outputs in `onAfterToolResult`
 * - Optionally composes Mico's Frontier Harness extensions via `adaptLegacyExtension`
 */
function createContextPlugin(options: ContextPluginOptions = {}): AgentPlugin {
  const observations = new TurnObservations(options.backingStore)
  const threshold = options.crushThresholdChars ?? DEFAULT_CRUSH_THRESHOLD_CHARS
  const frontierExtensions =
    options.frontier !== undefined && options.frontier !== false
      ? createFrontierHarnessExtensions(options.frontier)
      : []

  return definePlugin({
    name: 'mico-context',
    async setup(api) {
      api.registerTool(registerTool(createReadToolResult(observations)))
      api.registerPromptSection({
        id: 'context-observations',
        heading: 'Observation Retrieval',
        content:
          'When large tool outputs are summarized or spilled, use ReadToolResult to inspect exact lines, regex matches, or queries rather than re-running expensive commands.',
        priority: 40
      })

      api.onAfterToolResult((event, ctx) => {
        if (event.isError || Buffer.byteLength(event.output, 'utf8') <= threshold) return
        if (event.toolName !== 'Bash' && event.toolName !== 'Grep') return
        const handle = observations.storeExternal(event.output, {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          kind: 'tool_output'
        })
        const crushed = crushLogOrDiffObservation(event.output, {
          toolName: event.toolName,
          handle,
          maxBytes: threshold
        })
        if (crushed === undefined || crushed.length >= event.output.length) return
        const state = ctx.getState(observationsStateKey)
        ctx.setState(observationsStateKey, {
          observations,
          crushedCount: state.crushedCount + 1
        })
        return { output: crushed }
      })

      for (const extension of frontierExtensions) {
        await adaptLegacyExtension(extension).setup(api)
      }
    }
  })
}

export { createContextPlugin, observationsStateKey, type ContextPluginOptions }
