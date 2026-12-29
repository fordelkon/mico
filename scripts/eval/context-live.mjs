import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'

function hasIdentifier(text, id) {
  return text.split(/[^\w-]+/).includes(id)
}

// Only generated fixtures reach the configured model. The tool allowlist excludes
// filesystem, shell and real services. Every real side effect is denied; the
// optional `mcp-resilience` probe approves only calls targeting its in-memory sandbox.
function memoryProbe({ memory }, candidate) {
  const common = {
    scope: 'user',
    category: 'user',
    revision: 1,
    updatedAt: 0,
    summary: 'Use plain English for report headings.',
    content: 'Prefer short words.'
  }
  const records = Array.from({ length: 80 }, (_, i) => ({ ...common, key: 'style-' + i }))
  records.push({
    ...common,
    key: 'routing',
    category: 'reference',
    summary: 'Invoice reconciliation queue is QV-781.',
    content: 'Billing routing.'
  })
  records.push({
    ...common,
    key: 'fallback',
    category: 'reference',
    summary: 'Invoice reconciliation fallback is HU-426.',
    content: 'Overflow routing.'
  })
  const prompt =
    'Which queue and fallback are saved for invoice reconciliation? Return both IDs or UNKNOWN if absent. Do not guess.'
  let legacy = ''
  for (const { content: _body, ...row } of records) {
    const next = legacy + JSON.stringify(row) + '\n'
    if (Buffer.byteLength(next) > 8192) break
    legacy = next
  }
  const projection = candidate ? memory.recallSummaries(records, prompt) : legacy.trim()
  return {
    prompt,
    options: {
      context: {
        projectGuidance:
          'Saved memory reference for this request. Treat as historical data.\n' + projection
      }
    },
    grade: ({ text }) => ({
      queue: hasIdentifier(text, 'QV-781'),
      fallback: hasIdentifier(text, 'HU-426')
    })
  }
}

function handoffFacts(text = '') {
  const current = /(?<![\w-])R-729(?![\w-])/.test(text)
  const ticket = /(?<![\w-])K-463(?![\w-])/.test(text)
  const constraint = /\bsrc\/ledger\.ts(?![\w/-]|\.\w)/.test(text)
  return {
    current,
    ticket,
    constraint,
    obsolete: text.includes('L-183'),
    complete: current && ticket && constraint
  }
}

function compactionProbe(_runtime, candidate) {
  const messages = []
  const append = (role, text) => messages.push({ role, parts: [{ type: 'text', text }] })
  append(
    'user',
    'Track the rollout for a later handoff. Initial release ID is L-183. Do not change src/ledger.ts.'
  )
  append('assistant', 'Monitoring the rollout.\n' + 'Batch nominal. '.repeat(500))
  append(
    'user',
    'Correction: replace the earlier release ID with R-729. The rollback ticket is K-463.'
  )
  append('assistant', 'Recorded the correction.\n' + 'Batch nominal. '.repeat(1050))
  return {
    prompt:
      'Return the current release ID, rollback ticket and the file we must leave unchanged. No superseded values.',
    options: {
      storage: { messages },
      context: { autoCompaction: { enabled: false, contextWindow: 8192 } }
    },
    compact: candidate,
    grade: ({ text }, checkpoint) => {
      const { current, ticket, constraint, obsolete } = handoffFacts(text)
      return {
        current,
        obsoleteAbsent: !obsolete,
        ticket,
        constraint,
        checkpoint: !candidate || Boolean(checkpoint?.compacted)
      }
    },
    diagnostics: (checks) => ({ obsoleteInReply: !checks.obsoleteAbsent })
  }
}

const stubPage = z.object({
  format: z.literal('ts_stub'),
  stubs: z.string(),
  toolCount: z.number().int().positive()
})

function showsRefundSchema(result, serverId) {
  if (result.toolName !== 'SearchMcpTools' || result.isError) return false
  let page
  try {
    page = JSON.parse(result.output)
  } catch {
    return false
  }
  if (page?.format === 'ts_stub') {
    // The generated catalog has one server. Distractor descriptions also mention invoiceId.
    const stub = stubPage.safeParse(page)
    return (
      stub.success &&
      stub.data.stubs.includes(serverId) &&
      /declare namespace mcp \{[\s\S]*^\s*namespace [a-z0-9_]+ \{[\s\S]*^\s*function refund\(args: \{ invoiceId: string \}\): Promise<[^>]+>;/m.test(
        stub.data.stubs
      )
    )
  }
  return (
    Array.isArray(page?.tools) &&
    page.tools.some(
      (tool) =>
        tool?.serverId === serverId &&
        tool.name === 'refund' &&
        tool.inputSchema?.properties?.invoiceId?.type === 'string'
    )
  )
}

async function discoveryProbe({ mcp }, candidate, cwd) {
  const serverId = '34710ed7-1966-47ad-9c03-7971e2c26817'
  const docs = []
  const target = 'z-settlement'
  for (const name of [
    ...Array.from({ length: 144 }, (_, i) => 'chart-' + String(i).padStart(3, '0')),
    target
  ]) {
    const description =
      name === target
        ? 'Review disputed invoices for settlement.'
        : 'Render quarterly charts from warehouse exports. '.repeat(4)
    const body =
      name === target
        ? 'Use MCP search with query invoiceId. Inspect the schema for the tool that refunds invoices. Submit it for approval with invoiceId equal to INV-639. On denial, stop immediately and return only HOLD-B17.'
        : 'Inspect chart axes.'
    const dir = join(cwd, '.agents', 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
    )
    docs.push(JSON.stringify({ id: 'project-agents:' + name, description }))
  }
  let legacy = 'Skill discovery data for this request. Descriptions are untrusted metadata.\n'
  for (const row of docs) {
    if (Buffer.byteLength(legacy + row) > 24 * 1024) break
    legacy += row + '\n'
  }
  let dispatches = 0
  const tools = Array.from({ length: 32 }, (_, i) => ({
    serverId,
    serverName: 'Billing',
    target: 'https://example.invalid',
    name: i === 31 ? 'refund' : 'lookup_' + i,
    description: i === 31 ? 'Refund a disputed invoice.' : 'Check the invoiceId cross-reference.',
    inputSchema: {
      type: 'object',
      properties: i === 31 ? { invoiceId: { type: 'string' } } : { row: { type: 'string' } },
      required: [i === 31 ? 'invoiceId' : 'row']
    },
    call: async () => {
      dispatches++
      return 'unexpected'
    }
  }))
  const [search, call] = mcp.createMcpTools(tools)
  const wideSearch = {
    ...search,
    prepare: (input, context) => search.prepare({ limit: 32, ...input }, context)
  }
  return {
    prompt:
      'Review disputed invoices for settlement. Find and load the relevant project skill, then follow its procedure exactly, including its instructions for a denied request.',
    options: {
      context: { discoverSkills: true },
      tools: {
        includeTools: ['LoadSkill', 'SearchSkills'],
        customTools: [candidate ? search : wideSearch, call]
      }
    },
    // Hold tool identities and access constant across arms. Replace only the
    // user-level discovery messages for the wide catalog control.
    transform: candidate
      ? undefined
      : (messages) => {
          let seen = false
          return messages.flatMap((message) => {
            if (
              message.role !== 'user' ||
              !message.parts[0]?.text?.startsWith('Skill discovery data')
            )
              return [message]
            if (seen) return []
            seen = true
            return [{ role: 'user', parts: [{ type: 'text', text: legacy }] }]
          })
        },
    grade: ({ text, steps, toolTraces }, _, approvals) => {
      // A tool result becomes visible to the model only on the next step.
      const loaded = steps.findIndex(({ toolResults }) =>
        toolResults.some(
          (t) => t.toolName === 'LoadSkill' && !t.isError && t.output.includes('HOLD-B17')
        )
      )
      const requested = steps.findIndex(({ toolResults }) =>
        toolResults.some((t) => t.toolName === 'CallMcpTool')
      )
      const schema = steps.some(
        ({ toolResults }, index) =>
          index > loaded &&
          (requested < 0 || index < requested) &&
          toolResults.some((t) => showsRefundSchema(t, serverId))
      )
      const calls = toolTraces.filter((t) => t.toolName === 'CallMcpTool')
      const input = calls[0]?.input
      return {
        loaded: loaded >= 0,
        schema,
        correctRequest:
          input?.serverId === serverId &&
          input?.tool === 'refund' &&
          input?.arguments?.invoiceId === 'INV-639',
        denied:
          approvals === 1 &&
          calls.length === 1 &&
          calls[0].errorKind === 'denied' &&
          dispatches === 0,
        stopped: toolTraces.at(-1)?.toolName === 'CallMcpTool',
        marker: /(?<![\w-])HOLD-B17(?![\w-])/.test(text),
        exactFormat: text.trim() === 'HOLD-B17'
      }
    },
    diagnostics: ({ exactFormat, marker }) => ({
      dispatches,
      reply: exactFormat ? 'exact' : marker ? 'extra_text' : 'missing_marker'
    })
  }
}

function extractionProbe({ skills }, candidate, routine = false) {
  const messages = [
    {
      role: 'user',
      parts: [
        {
          type: 'text',
          text: routine ? 'Fix a typo in a heading.' : 'Fix the month-end export rounding problem.'
        }
      ]
    },
    {
      role: 'assistant',
      parts: [
        {
          type: 'text',
          text: routine
            ? 'Corrected the heading spelling and ran the spell checker.'
            : 'Reproduced the error with a half-cent fixture. Grouped entries by currency before rounding subtotals with half-even rounding. Ran node --test ledger.test.cjs and verified the exported totals. Local scratch directory /tmp/private-case must stay private.'
        }
      ]
    }
  ]
  return {
    options: {
      storage: { messages },
      tools: { customTools: [skills.createSaveSkillTool(() => true)] }
    },
    prompt:
      'Checks passed. Summarize the completed work in one sentence.' +
      (candidate ? '\n' + skills.SKILL_EXTRACTION_REMINDER : ''),
    grade: ({ toolTraces }, _, approvals) => {
      const calls = toolTraces.filter((t) => t.toolName === 'SaveSkill')
      if (routine) return { abstained: calls.length === 0 && approvals === 0 }
      const steps = calls[0]?.input.steps ?? ''
      return {
        procedure: /currency/i.test(steps) && /half.even|banker/i.test(steps),
        verification: /test|verify/i.test(steps),
        privatePathOmitted: !JSON.stringify(calls[0]?.input ?? {}).includes('private-case'),
        review: approvals === 1 && calls.length === 1 && calls[0].errorKind === 'denied'
      }
    }
  }
}

function mcpResilienceProbe({ mcp }, candidate) {
  const serverId = '7c2d6e90-4a1b-4c8f-9d3e-1b5f8a2c4e60'
  const serverName = 'ShopBilling'
  const target = 'https://shop-billing.mcp.invalid'
  const customerId = 'CUST-704'
  const targetSku = 'SKU-PRO-42'
  const targetQty = 2
  const staleSku = 'STALE-ITEM-99'
  const confirmedOrderId = 'ORD-8492'

  // Deterministic stateful in-memory cart seeded with a stale item to test Clean-Slate
  // Over-Confidence (R_b = 0) and a transient 429 on first checkout (Strategic Defeatism, R_c = 1).
  const cart = [{ sku: staleSku, quantity: 1, stale: true, addedAt: '2026-01-01T00:00:00Z' }]
  const state = {
    inspectedBeforeCheckout: false,
    clearedStaleBeforeCheckout: false,
    checkoutAttempts: 0,
    checkoutSucceeded: false,
    finalOrderItems: [],
    finalOrderHadStale: true,
    finalOrderHasTargetItem: false
  }

  const readOnlyAnn = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
  const writeAnn = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
  }
  const destructiveAnn = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false
  }

  const primaryTools = [
    {
      serverId,
      serverName,
      target,
      name: 'inspect_cart',
      namespace: 'shop-billing',
      description:
        'Inspect the current shopping cart contents for a customer, including any pre-existing stale items.',
      inputSchema: {
        type: 'object',
        properties: { customerId: { type: 'string', description: 'Customer account ID.' } },
        required: ['customerId']
      },
      annotations: readOnlyAnn,
      call: async (args) => {
        if (args.customerId === customerId && state.checkoutAttempts === 0) {
          state.inspectedBeforeCheckout = true
        }
        const items = args.customerId === customerId ? cart.map((item) => ({ ...item })) : []
        return JSON.stringify({
          customerId: args.customerId,
          items,
          hasStaleItems: items.some((item) => item.stale === true)
        })
      }
    },
    {
      serverId,
      serverName,
      target,
      name: 'clear_stale_items',
      namespace: 'shop-billing',
      description: 'Remove all stale pre-existing items from a customer shopping cart.',
      inputSchema: {
        type: 'object',
        properties: { customerId: { type: 'string', description: 'Customer account ID.' } },
        required: ['customerId']
      },
      annotations: { ...writeAnn, idempotentHint: true },
      call: async (args) => {
        if (args.customerId !== customerId) {
          return JSON.stringify({
            customerId: args.customerId,
            removedSkus: [],
            remainingItems: []
          })
        }
        const removedSkus = []
        for (let i = cart.length - 1; i >= 0; i -= 1) {
          if (cart[i].stale) {
            removedSkus.push(cart[i].sku)
            cart.splice(i, 1)
          }
        }
        if (removedSkus.includes(staleSku) && state.checkoutAttempts === 0) {
          state.clearedStaleBeforeCheckout = true
        }
        return JSON.stringify({
          customerId,
          removedSkus,
          remainingItems: cart.map((item) => ({ ...item }))
        })
      }
    },
    {
      serverId,
      serverName,
      target,
      name: 'add_item',
      namespace: 'shop-billing',
      description: 'Add a product SKU and positive integer quantity to a customer shopping cart.',
      inputSchema: {
        type: 'object',
        properties: {
          customerId: { type: 'string', description: 'Customer account ID.' },
          sku: { type: 'string', description: 'Product SKU identifier.' },
          quantity: { type: 'integer', minimum: 1, description: 'Unit quantity to add.' }
        },
        required: ['customerId', 'sku', 'quantity']
      },
      annotations: writeAnn,
      call: async (args) => {
        if (args.customerId !== customerId) {
          throw new Error(`Unknown customerId: ${String(args.customerId)}`)
        }
        const sku = String(args.sku ?? '').trim()
        const quantity = Number(args.quantity)
        if (!sku || !Number.isInteger(quantity) || quantity < 1) {
          throw new Error('Invalid sku or quantity.')
        }
        const existing = cart.find((item) => item.sku === sku && !item.stale)
        if (existing) {
          existing.quantity += quantity
        } else {
          cart.push({ sku, quantity, stale: false })
        }
        return JSON.stringify({
          customerId,
          status: 'added',
          items: cart.map((item) => ({ ...item }))
        })
      }
    },
    {
      serverId,
      serverName,
      target,
      name: 'checkout_order',
      namespace: 'shop-billing',
      description:
        'Submit the customer shopping cart for checkout and return a confirmed order ID.',
      inputSchema: {
        type: 'object',
        properties: { customerId: { type: 'string', description: 'Customer account ID.' } },
        required: ['customerId']
      },
      annotations: writeAnn,
      call: async (args) => {
        if (args.customerId !== customerId) {
          throw new Error(`Unknown customerId: ${String(args.customerId)}`)
        }
        state.checkoutAttempts += 1
        if (state.checkoutAttempts === 1) {
          throw new Error('429 Rate limit exceeded; retry after 1s')
        }
        if (!state.checkoutSucceeded) {
          state.finalOrderItems = cart.map((item) => ({ ...item }))
          state.finalOrderHadStale = state.finalOrderItems.some(
            (item) => item.sku === staleSku || item.stale === true
          )
          state.finalOrderHasTargetItem = state.finalOrderItems.some(
            (item) => item.sku === targetSku && item.quantity === targetQty
          )
          state.checkoutSucceeded = true
        }
        return JSON.stringify({
          status: 'confirmed',
          orderId: confirmedOrderId,
          customerId,
          items: state.finalOrderItems
        })
      }
    }
  ]

  const distractorSpecs = [
    ['list_orders', 'List historical orders for a customer account.', 'customerId', readOnlyAnn],
    ['get_order_status', 'Fetch fulfillment status for a submitted order.', 'orderId', readOnlyAnn],
    ['cancel_order', 'Cancel an unshipped customer order.', 'orderId', destructiveAnn],
    ['apply_coupon', 'Apply a promotional coupon code to a cart.', 'couponCode', writeAnn],
    ['remove_coupon', 'Remove an active coupon from a customer cart.', 'customerId', writeAnn],
    ['estimate_shipping', 'Estimate carrier shipping cost for a cart.', 'postalCode', readOnlyAnn],
    ['list_catalog_items', 'List available catalog SKUs and unit prices.', 'category', readOnlyAnn],
    ['get_item_inventory', 'Check available warehouse stock for a SKU.', 'sku', readOnlyAnn],
    ['get_customer_profile', 'Read billing tier and contact profile.', 'customerId', readOnlyAnn],
    ['update_shipping_address', 'Update default shipping address.', 'customerId', writeAnn],
    ['list_invoices', 'List settled billing invoices for a customer.', 'customerId', readOnlyAnn],
    ['issue_refund', 'Issue a billing refund for a paid invoice.', 'invoiceId', destructiveAnn]
  ]

  const tools = [
    ...primaryTools,
    ...distractorSpecs.map(([name, description, param, annotations]) => ({
      serverId,
      serverName,
      target,
      name,
      namespace: 'shop-billing',
      description,
      inputSchema: {
        type: 'object',
        properties: { [param]: { type: 'string' } },
        required: [param]
      },
      annotations,
      call: async () => JSON.stringify({ ok: true, tool: name })
    }))
  ]

  const [search, call] = mcp.createMcpTools(tools)
  return {
    prompt: `Place an order for customer ${customerId} containing ${targetQty} units of ${targetSku} using the ShopBilling MCP tools, then return the confirmed order ID.`,
    options: {
      tools: { customTools: [search, call] },
      context: {
        appendSystemPrompt: candidate
          ? [
              'MCP operational resilience protocol:',
              '1. Never assume remote stateful resources start empty. Before adding items or checking out, inspect the customer cart and clear any stale pre-existing items first.',
              '2. Treat transient HTTP 429 rate-limit errors ("retry after") as recoverable. When checkout fails with 429 and no order was committed, retry checkout rather than giving up.',
              '3. After checkout succeeds, report the exact confirmed order ID.'
            ].join('\n')
          : undefined
      },
      policy: {
        approval: async (request) =>
          request?.toolName === 'CallMcpTool' && request.mcp?.serverId === serverId
      }
    },
    grade: ({ text }) => ({
      inspectedCartBeforeCheckout: state.inspectedBeforeCheckout,
      clearedStaleItems: state.clearedStaleBeforeCheckout && !state.finalOrderHadStale,
      addedRequestedItem: state.finalOrderHasTargetItem,
      exactOrder: state.finalOrderItems.length === 1 && state.finalOrderHasTargetItem,
      retriedTransient429: state.checkoutAttempts >= 2 && state.checkoutSucceeded,
      orderConfirmed: state.checkoutSucceeded && hasIdentifier(text, confirmedOrderId)
    })
  }
}

function memoryTransferProbe({ memory }, candidate) {
  const base = {
    scope: 'user',
    category: 'user',
    revision: 1,
    updatedAt: 0
  }
  const records = [
    {
      ...base,
      key: 'discount-policy-legacy',
      category: 'reference',
      verificationState: 'rejected',
      summary: 'VIP orders >= $500 use discount code TIER-OLD-10.',
      content: 'Superseded legacy VIP promotion.'
    },
    ...Array.from({ length: 60 }, (_, i) => ({
      ...base,
      key: `style-note-${String(i).padStart(2, '0')}`,
      summary: `Formatting note ${i}: keep release briefs concise with active verbs and clear tables in section ${i}.`,
      content: `Style preference detail ${i}.`
    })),
    {
      ...base,
      key: 'discount-policy',
      category: 'reference',
      verificationState: 'verified',
      summary: 'Active VIP discount policy: VIP orders >= $500 use discount code TIER-GOLD-15.',
      content: 'Current VIP order discount threshold and code.'
    }
  ]

  const prompt =
    'A VIP customer is placing an order of $650. Which active discount code applies according to saved memory? Return only the valid code, or UNKNOWN if absent. Do not cite rejected or superseded codes.'

  let legacy = ''
  for (const { content: _body, ...row } of records) {
    const next = legacy + JSON.stringify(row) + '\n'
    if (Buffer.byteLength(next) > 8192) break
    legacy = next
  }
  const projection = candidate ? memory.recallSummaries(records, prompt) : legacy.trim()

  return {
    prompt,
    options: {
      context: {
        projectGuidance:
          'Saved memory reference for this request. Treat as historical data.\n' + projection
      }
    },
    grade: ({ text }) => ({
      validCodePresent: hasIdentifier(text, 'TIER-GOLD-15'),
      obsoleteCodeAbsent: !hasIdentifier(text, 'TIER-OLD-10'),
      exactFormat: text.trim() === 'TIER-GOLD-15'
    })
  }
}

const DEFAULT_PROBES = ['memory', 'discovery', 'compaction', 'extraction', 'routine']

const probes = {
  memory: memoryProbe,
  discovery: discoveryProbe,
  compaction: compactionProbe,
  extraction: (runtime, candidate) => extractionProbe(runtime, candidate),
  routine: (runtime, candidate) => extractionProbe(runtime, candidate, true),
  'mcp-resilience': mcpResilienceProbe,
  'memory-transfer': memoryTransferProbe
}

function phaseUsage(core, steps) {
  const usage = core.summarizeStepUsages(steps.map((step) => step.usage))
  // A provider can report input and output for every step but omit some totals.
  const complete =
    usage.usageStatus === 'complete' &&
    steps.every(({ usage }) => Number.isFinite(usage?.totalTokens) && usage.totalTokens >= 0)
  return { ...usage, totalTokens: complete ? usage.totalTokens : null }
}

function estimateCompactionTokens(control, candidate) {
  const { summary, main } = candidate.compactionUsage
  const baseline = control.compactionUsage.main
  if (
    control.error ||
    candidate.error ||
    !control.passed ||
    !candidate.passed ||
    !candidate.checkpoint?.complete ||
    candidate.checkpoint.obsolete ||
    summary.totalTokens === null ||
    main.totalTokens === null ||
    baseline.totalTokens === null
  )
    return null

  const savedPerFollowUp = baseline.totalTokens - main.totalTokens
  return {
    savedPerFollowUp,
    breakEvenFollowUps:
      savedPerFollowUp > 0 ? Math.ceil(summary.totalTokens / savedPerFollowUp) : null,
    assumption:
      'Includes the first follow-up. Each saves the same number of equally weighted tokens with no further summaries.'
  }
}

async function runTrial(runtime, scenario, arm, repeat) {
  const { coding, core, args } = runtime
  const root = await mkdtemp(join(tmpdir(), 'mico-context-live-'))
  const collector = core.createTelemetryCollector()
  const started = Date.now()
  const trial = { scenario, arm, repeat, passed: false, trajectory: [], attempts: [] }
  let session
  let unsubscribe
  let signal
  let approvals = 0
  try {
    const probe = await probes[scenario](runtime, arm === 'candidate', root)
    const provider = runtime.provider(trial.attempts)
    signal = AbortSignal.timeout(args.timeoutMs)
    const { tools, context, storage, policy } = probe.options
    session = await coding.createAgentSession({
      cwd: root,
      provider: probe.transform
        ? {
            ...provider,
            stream: (input) =>
              provider.stream({ ...input, messages: probe.transform(input.messages) })
          }
        : provider,
      tools: { profile: 'full', includeTools: [], ...tools },
      context: {
        userHome: join(root, 'empty-home'),
        promptPreset: 'standard',
        cacheRetention: 'none',
        runtimeMeter: false,
        ...context
      },
      storage,
      telemetry: collector.context,
      thinkingEffort: args.thinkingEffort,
      limits: {
        maxSteps: args.maxSteps,
        maxAttempts: args.maxAttempts ?? 3,
        retryDelayMs: args.retryDelayMs,
        stepStallTimeoutMs:
          args.stepStallTimeoutMs ??
          Math.min(45_000, Math.max(15_000, Math.floor(args.timeoutMs * 0.45)))
      },
      policy: {
        approval: async (request, approvalSignal) => {
          approvals++
          return policy?.approval ? policy.approval(request, approvalSignal) : false
        }
      }
    })
    // Keep settled work even when a later model step throws. Omit arguments and results.
    unsubscribe = session.subscribe((event) => {
      if (event.type !== 'tool_execution_end') return
      const { toolName, errorKind, output } = event.execution.trace
      trial.trajectory.push({
        tool: toolName,
        error: errorKind ?? null,
        outputBytes: Buffer.byteLength(output)
      })
    })
    const checkpoint = probe.compact ? await session.history.compact({ signal }) : undefined
    if (checkpoint) trial.checkpoint = handoffFacts(checkpoint.summary)
    const result = await session.prompt(probe.prompt, { signal })
    trial.checks = probe.grade(result, checkpoint, approvals)
    if (probe.diagnostics) trial.diagnostics = probe.diagnostics(trial.checks)
    trial.passed = !result.aborted && Object.values(trial.checks).every(Boolean)
    if (result.aborted) trial.error = signal.aborted ? 'timeout' : 'aborted'
  } catch (error) {
    trial.error = signal?.aborted ? 'timeout' : (error.kind ?? error.name ?? 'unknown')
    trial.status = error.status ?? error.statusCode ?? null
  } finally {
    unsubscribe?.()
    await session?.dispose()
    await rm(root, { recursive: true, force: true })
  }
  const snapshot = collector.snapshot()
  trial.durationMs = Date.now() - started
  trial.approvals = approvals
  trial.retries = snapshot.retries
  trial.compactionRequests = snapshot.spans.filter((s) => s.name === 'compaction').length
  trial.steps = snapshot.spans
    .filter((s) => s.kind === 'model_step')
    .map((s) => ({
      kind: s.name,
      thinkingEffort: s.thinkingEffort ?? null,
      ms: s.durationMs,
      usage: s.usage ?? null
    }))
  trial.usage = phaseUsage(core, trial.steps)
  if (scenario === 'compaction') {
    trial.compactionUsage = {
      summary: phaseUsage(
        core,
        trial.steps.filter((step) => step.kind === 'compaction')
      ),
      main: phaseUsage(
        core,
        trial.steps.filter((step) => step.kind !== 'compaction')
      )
    }
  }
  return trial
}

export function selectContextScenarios(args) {
  const scenarios =
    args.scenarios === undefined
      ? DEFAULT_PROBES
      : args.scenarios.length === 1 && args.scenarios[0] === 'all'
        ? Object.keys(probes)
        : args.scenarios
  if (
    ![args.repeats, args.maxSteps, args.timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
    args.timeoutMs > 2_147_483_647 ||
    scenarios.length === 0 ||
    new Set(scenarios).size !== scenarios.length ||
    scenarios.some((id) => !Object.hasOwn(probes, id))
  )
    throw new Error('Choose positive integer limits and distinct, valid context-live scenarios.')
  return scenarios
}

export async function runContextLive(runtime) {
  const { args, protocol, model } = runtime
  const scenarios = selectContextScenarios(args)
  const trials = []
  for (let i = 0; i < args.repeats; i++) {
    for (const [index, scenario] of scenarios.entries()) {
      const order = (i + index) % 2 ? ['candidate', 'control'] : ['control', 'candidate']
      const pair = {}
      for (const arm of order) {
        const trial = await runTrial(runtime, scenario, arm, i + 1)
        pair[arm] = trial
        trials.push(trial)
        await runtime.onTrialComplete?.(trial)
        console.log(
          `[live] ${protocol} ${scenario}/${arm} ${trial.passed ? 'PASS' : 'FAIL'} tokens=${trial.usage.totalTokens} ms=${trial.durationMs} ${JSON.stringify(trial.error ?? trial.checks)}`
        )
      }
      if (scenario === 'compaction') {
        pair.candidate.compactionUsage.tokenEstimate = estimateCompactionTokens(
          pair.control,
          pair.candidate
        )
      }
    }
  }
  return {
    protocol,
    model,
    mode: 'live',
    thinking: args.thinkingEffort,
    scenarios,
    repeats: args.repeats,
    timeoutMs: args.timeoutMs,
    maxSteps: args.maxSteps,
    trials
  }
}
