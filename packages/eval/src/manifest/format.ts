import type {
  EtcsovgArmDisclosure,
  EtcsovgLayerName,
  EvalDisclosureManifest,
  EvalHostEnvironmentFingerprint
} from '../contracts'
import { escapeMarkdownCell, formatShortHash } from '../shared/markdown'
import { ETCSOVG_LAYERS, SCENARIO_LAYERS } from './disclosure'

const BYTES_PER_GIB = 1024 ** 3

function formatGiB(bytes: number): string {
  return (bytes / BYTES_PER_GIB).toFixed(1)
}

function formatGitRevision(fingerprint: EvalHostEnvironmentFingerprint): string {
  if (fingerprint.gitSha === null) return 'n/a'
  const shortSha = formatShortHash(fingerprint.gitSha)
  const dirtySuffix =
    fingerprint.gitDirty === null ? '' : fingerprint.gitDirty ? ' (dirty)' : ' (clean)'
  return `${shortSha}${dirtySuffix}`
}

function summarizeLayer(arm: EtcsovgArmDisclosure, layer: EtcsovgLayerName): string {
  if (layer === 'execution') {
    const parts = [
      `model=${arm.execution.modelId}`,
      `protocol=${arm.execution.protocolLabel}`,
      `thinking=${arm.execution.thinkingEffort}`
    ]
    if (arm.execution.hasDynamicExtensionFactory) {
      parts.push(`factory=${arm.execution.dynamicExtensionFactoryName ?? 'anonymous'}`)
    }
    if (arm.execution.extensionNames.length > 0) {
      parts.push(`ext=[${arm.execution.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'tool') {
    const parts = [`profile=${arm.tool.toolProfile}`]
    if (arm.tool.faultRulesSha256)
      parts.push(`faultRules=${formatShortHash(arm.tool.faultRulesSha256)}`)
    if (arm.tool.codeMode !== null) {
      parts.push(`codeMode=${arm.tool.codeMode}`)
    }
    if (arm.tool.subagents !== null) {
      const subParts = [`enabled=${String(arm.tool.subagents.enabled)}`]
      if (arm.tool.subagents.profilesSha256) {
        subParts.push(`profiles=${formatShortHash(arm.tool.subagents.profilesSha256)}`)
      }
      if (arm.tool.subagents.foregroundOnly !== undefined) {
        subParts.push(`foregroundOnly=${String(arm.tool.subagents.foregroundOnly)}`)
      }
      if (arm.tool.subagents.managedDelegation !== undefined) {
        subParts.push(`managedDelegation=${String(arm.tool.subagents.managedDelegation)}`)
      }
      if (arm.tool.subagents.coordination !== undefined) {
        subParts.push(`coordination=${String(arm.tool.subagents.coordination)}`)
      }
      if (arm.tool.subagents.turnLimits !== undefined) {
        subParts.push(`turnLimits=${JSON.stringify(arm.tool.subagents.turnLimits)}`)
      }
      if (arm.tool.subagents.maxDelegationDepth !== null) {
        subParts.push(`depth=${arm.tool.subagents.maxDelegationDepth}`)
      }
      if (arm.tool.subagents.maxActiveWorkers !== null) {
        subParts.push(`workers=${arm.tool.subagents.maxActiveWorkers}`)
      }
      if (arm.tool.subagents.allowFork !== null) {
        subParts.push(`fork=${String(arm.tool.subagents.allowFork)}`)
      }
      parts.push(`subagents={${subParts.join(',')}}`)
    }
    if (arm.tool.extensionNames.length > 0) {
      parts.push(`ext=[${arm.tool.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'context') {
    const parts = [
      `preset=${arm.context.promptPreset}`,
      `cache=${arm.context.cacheRetention}`,
      `guidance=${String(arm.context.discoverGuidance)}`,
      `skills=${String(arm.context.discoverSkills)}`
    ]
    if (arm.context.enableObservations !== null) {
      parts.push(`obs=${String(arm.context.enableObservations)}`)
    }
    if (arm.context.applicationInputBudgetTokens !== null) {
      parts.push(`budget=${String(arm.context.applicationInputBudgetTokens)}`)
    }
    if (arm.context.autoCompaction !== null) {
      parts.push(`autoCompact=${String(arm.context.autoCompaction.enabled)}`)
    }
    if (arm.context.appendSystemPromptLength > 0) {
      parts.push(`appendPrompt=${arm.context.appendSystemPromptLength}ch`)
    }
    if (arm.context.extensionNames.length > 0) {
      parts.push(`ext=[${arm.context.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'scheduling') {
    const parts = [
      `maxSteps=${arm.scheduling.maxSteps === null ? 'default' : String(arm.scheduling.maxSteps)}`,
      `schedule=${arm.scheduling.schedule}`
    ]
    if (arm.scheduling.extensionHookTimeoutMs !== null) {
      parts.push(`hookTimeoutMs=${arm.scheduling.extensionHookTimeoutMs}`)
    }
    if (arm.scheduling.trialTimeoutMs != null) {
      parts.push(`trialTimeoutMs=${arm.scheduling.trialTimeoutMs}`)
    }
    if (arm.scheduling.stepStallTimeoutMs != null) {
      parts.push(`stepStallTimeoutMs=${arm.scheduling.stepStallTimeoutMs}`)
    }
    if (arm.scheduling.extensionNames.length > 0) {
      parts.push(`ext=[${arm.scheduling.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'observability') {
    const parts = [
      `telemetry=${arm.observability.telemetryCollector}`,
      `trajectory=${String(arm.observability.trajectoryRecording)}`
    ]
    if (arm.observability.extensionNames.length > 0) {
      parts.push(`ext=[${arm.observability.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  if (layer === 'verification') {
    const parts = [
      `gate=${String(arm.verification.hasVerificationGate)}`,
      `critic=${String(arm.verification.hasSpecCritic)}`
    ]
    if (arm.verification.extensionNames.length > 0) {
      parts.push(`ext=[${arm.verification.extensionNames.join(',')}]`)
    }
    return parts.join(', ')
  }
  const parts = [
    `approval=${arm.governance.approval.mode}`,
    `sandbox=${arm.governance.requestedSandbox}(active:${arm.governance.resolvedSandbox})`,
    `requested netIso=${String(arm.governance.denyNetwork)}`
  ]
  if (arm.governance.sandboxFailClosed !== undefined) {
    parts.push(`requested failClosed=${String(arm.governance.sandboxFailClosed)}`)
  }
  if (arm.governance.extensionNames.length > 0) {
    parts.push(`ext=[${arm.governance.extensionNames.join(',')}]`)
  }
  return parts.join(', ')
}

/** Renders a concise Markdown disclosure block covering host noise fingerprint and ETCSOVG layer diffs. */
function formatEvalManifestMarkdown(manifest: EvalDisclosureManifest): string {
  const { hostFingerprint, armA, armB, pricing } = manifest
  const changedText =
    manifest.changedLayers.length === 0
      ? 'none disclosed'
      : manifest.changedLayers.map((layer) => `\`${layer}\``).join(', ')
  const isolationBadge = manifest.singleVariableIsolated
    ? manifest.changedLayers.length === 0
      ? '**NO DISCLOSED DIFFERENCE**'
      : '**SINGLE-VARIABLE ISOLATED**'
    : (manifest.changedSettings?.length ?? manifest.changedLayers.length) > 1
      ? '**CONFOUNDED (MULTI-VARIABLE)**'
      : '**ISOLATION UNVERIFIED**'
  const pricingText =
    pricing === null
      ? 'n/a (not specified)'
      : `input \`$${pricing.inputPerMTok.toFixed(2)}\` · cache write \`$${pricing.cacheWritePerMTok.toFixed(2)}\` · cache read \`$${pricing.cacheReadPerMTok.toFixed(2)}\` · output \`$${pricing.outputPerMTok.toFixed(2)}\``

  const lines: string[] = [
    '## Evaluation Disclosure Manifest (ETCSOVG)',
    '',
    `- **Suite Class**: \`${escapeMarkdownCell(manifest.suiteClass)}\` · **Protocol**: \`${escapeMarkdownCell(manifest.protocolLabel)}\` · **Model**: \`${escapeMarkdownCell(manifest.modelId)}\` · **Schedule**: \`${escapeMarkdownCell(manifest.schedule)}\``,
    `- **Pricing (USD / MTok)**: ${pricingText}`,
    `- **Isolation Status**: ${isolationBadge} (changed layers: ${changedText})`,
    `- **Manifest Hash**: \`${formatShortHash(manifest.manifestHash)}\` (Arm A: \`${formatShortHash(armA.configHash)}\` · Arm B: \`${formatShortHash(armB.configHash)}\`)`
  ]

  if (manifest.changedSettings?.length) {
    lines.push(
      `- **Changed settings**: ${manifest.changedSettings.map((name) => `\`${escapeMarkdownCell(name)}\``).join(', ')}`
    )
  }
  if (manifest.confoundingRisks.length > 0) {
    lines.push('- **Confounding Risks**:')
    for (const risk of manifest.confoundingRisks) {
      lines.push(`  - ${risk}`)
    }
  }

  const loadText =
    hostFingerprint.loadAverage1m === null ? 'n/a' : hostFingerprint.loadAverage1m.toFixed(2)

  lines.push(
    '',
    '### Host Environment Noise Fingerprint',
    '',
    '| Node | OS / Arch | CPUs | Memory (Free / Total) | Load Avg (1m) | Git Revision | Auto Sandbox | Captured At |',
    '| --- | --- | ---: | ---: | ---: | --- | --- | --- |',
    `| \`${escapeMarkdownCell(hostFingerprint.nodeVersion)}\` | \`${escapeMarkdownCell(hostFingerprint.platform)}/${escapeMarkdownCell(hostFingerprint.arch)}\` | ${hostFingerprint.cpuCount} | ${formatGiB(hostFingerprint.freeMemoryBytes)} / ${formatGiB(hostFingerprint.totalMemoryBytes)} GiB | ${loadText} | \`${escapeMarkdownCell(formatGitRevision(hostFingerprint))}\` | \`${hostFingerprint.activeAutoSandbox}\` | \`${escapeMarkdownCell(hostFingerprint.capturedAt)}\` |`,
    '',
    '### ETCSOVG 7-Layer Comparison Matrix',
    '',
    `| Layer | Status | Arm A (\`${escapeMarkdownCell(armA.armId)}\`) | Arm B (\`${escapeMarkdownCell(armB.armId)}\`) | Hash (A -> B) |`,
    '| --- | --- | --- | --- | --- |'
  )

  for (const layer of ETCSOVG_LAYERS) {
    const changed = manifest.layerDiff[layer]
    const status = changed ? '**CHANGED**' : 'unchanged'
    const hashA = formatShortHash(armA.layerHashes[layer])
    const hashB = formatShortHash(armB.layerHashes[layer])
    const hashCell = changed ? `\`${hashA}\` -> \`${hashB}\`` : `\`${hashA}\``
    lines.push(
      `| \`${layer}\` | ${status} | \`${escapeMarkdownCell(summarizeLayer(armA, layer))}\` | \`${escapeMarkdownCell(summarizeLayer(armB, layer))}\` | ${hashCell} |`
    )
  }

  for (const arm of [armA, armB]) {
    if (!arm.scenarioOverrides) continue
    lines.push('', `#### Scenario overrides for \`${escapeMarkdownCell(arm.armId)}\``, '')
    for (const [id, overrides] of Object.entries(arm.scenarioOverrides)) {
      for (const layer of SCENARIO_LAYERS) {
        if (!overrides[layer]) continue
        const summary = summarizeLayer({ ...arm, ...overrides }, layer)
        lines.push(
          `- \`${escapeMarkdownCell(id)}\` · ${layer} · \`${escapeMarkdownCell(summary)}\``
        )
      }
    }
  }

  return lines.join('\n')
}

export { formatEvalManifestMarkdown, formatGiB, formatGitRevision, summarizeLayer }
