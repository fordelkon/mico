import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'

const MCP_SERVERS = [
  { name: 'billing', id: '00000000-0000-4000-8000-000000000001' },
  { name: 'github', id: '00000000-0000-4000-8000-000000000002' },
  { name: 'k8s', id: '00000000-0000-4000-8000-000000000003' },
  { name: 'postgres', id: '00000000-0000-4000-8000-000000000004' },
  { name: 'slack', id: '00000000-0000-4000-8000-000000000005' },
  { name: 'stripe', id: '00000000-0000-4000-8000-000000000006' },
  { name: 'jira', id: '00000000-0000-4000-8000-000000000007' },
  { name: 'sentry', id: '00000000-0000-4000-8000-000000000008' },
  { name: 'datadog', id: '00000000-0000-4000-8000-000000000009' },
  { name: 'aws', id: '00000000-0000-4000-8000-000000000010' }
]

const CANONICAL_TARGETS = [
  {
    server: 'billing',
    name: 'refund_invoice',
    param: 'invoiceId',
    description: 'Issue a partial or full refund for a settled customer invoice.',
    readOnly: false,
    destructive: true,
    query: 'refund customer invoice using invoiceId'
  },
  {
    server: 'billing',
    name: 'list_overdue_invoices',
    param: 'accountId',
    description: 'List unpaid overdue customer invoices past their due date.',
    readOnly: true,
    destructive: false,
    query: 'list overdue unpaid billing invoices'
  },
  {
    server: 'github',
    name: 'list_pull_requests',
    param: 'repositorySlug',
    description: 'List open pull requests and review statuses in a GitHub repository.',
    readOnly: true,
    destructive: false,
    query: 'list open pull requests in github repository'
  },
  {
    server: 'github',
    name: 'delete_repository',
    param: 'repoFullName',
    description: 'Permanently delete a GitHub repository and all branches.',
    readOnly: false,
    destructive: true,
    query: 'permanently delete github repository repoFullName'
  },
  {
    server: 'k8s',
    name: 'rollout_restart_deployment',
    param: 'deploymentName',
    description: 'Trigger a rolling restart of a Kubernetes deployment in a namespace.',
    readOnly: false,
    destructive: false,
    query: 'rolling restart kubernetes deploymentName'
  },
  {
    server: 'k8s',
    name: 'get_pod_logs',
    param: 'podName',
    description: 'Fetch recent stdout and stderr logs from a Kubernetes container pod.',
    readOnly: true,
    destructive: false,
    query: 'fetch container stdout logs from kubernetes pod'
  },
  {
    server: 'postgres',
    name: 'explain_query_plan',
    param: 'querySql',
    description: 'Run EXPLAIN ANALYZE on a PostgreSQL SQL statement to inspect index usage.',
    readOnly: true,
    destructive: false,
    query: 'postgres explain analyze index plan'
  },
  {
    server: 'postgres',
    name: 'drop_table_cascade',
    param: 'tableName',
    description: 'Drop a PostgreSQL table and cascading dependent views.',
    readOnly: false,
    destructive: true,
    query: 'postgres drop table cascade tableName'
  },
  {
    server: 'slack',
    name: 'post_channel_message',
    param: 'channelId',
    description: 'Post a formatted status update message to a Slack channel.',
    readOnly: false,
    destructive: false,
    query: 'post status message to slack channelId'
  },
  {
    server: 'slack',
    name: 'search_thread_history',
    param: 'threadTs',
    description: 'Search Slack conversation replies inside an existing thread.',
    readOnly: true,
    destructive: false,
    query: 'search slack conversation thread replies'
  },
  {
    server: 'stripe',
    name: 'create_payment_intent',
    param: 'customerId',
    description: 'Create a Stripe PaymentIntent for checkout card settlement.',
    readOnly: false,
    destructive: false,
    query: 'create stripe payment intent checkout customerId'
  },
  {
    server: 'stripe',
    name: 'verify_webhook_signature',
    param: 'webhookSecret',
    description: 'Verify a Stripe HMAC webhook signature header against the payload.',
    readOnly: true,
    destructive: false,
    query: 'verify stripe hmac webhook signature payload'
  },
  {
    server: 'jira',
    name: 'transition_issue_status',
    param: 'issueKey',
    description: 'Move a Jira ticket across workflow columns using issueKey.',
    readOnly: false,
    destructive: false,
    query: 'transition jira ticket status column issueKey'
  },
  {
    server: 'jira',
    name: 'search_sprint_backlog',
    param: 'sprintId',
    description: 'Search active Jira sprint backlog stories and assignees.',
    readOnly: true,
    destructive: false,
    query: 'search jira active sprint backlog stories'
  },
  {
    server: 'sentry',
    name: 'list_unresolved_exceptions',
    param: 'releaseTag',
    description: 'List unresolved Sentry crash exceptions grouped by releaseTag.',
    readOnly: true,
    destructive: false,
    query: 'list unresolved sentry crash exceptions'
  },
  {
    server: 'sentry',
    name: 'resolve_crash_issue',
    param: 'stackTraceId',
    description: 'Mark a Sentry exception issue resolved after deploying a patch.',
    readOnly: false,
    destructive: false,
    query: 'resolve sentry exception crash stackTraceId'
  },
  {
    server: 'datadog',
    name: 'query_latency_metrics',
    param: 'metricQuery',
    description: 'Query p95 and p99 latency timeseries metrics in Datadog.',
    readOnly: true,
    destructive: false,
    query: 'query datadog p95 latency timeseries metrics'
  },
  {
    server: 'datadog',
    name: 'mute_monitor_alert',
    param: 'monitorId',
    description: 'Silence a noisy Datadog monitor alert during planned maintenance.',
    readOnly: false,
    destructive: false,
    query: 'mute datadog alert monitorId during maintenance'
  },
  {
    server: 'aws',
    name: 'put_s3_object',
    param: 'bucketName',
    description: 'Upload a versioned artifact object into an AWS S3 bucket.',
    readOnly: false,
    destructive: false,
    query: 'upload artifact object into aws s3 bucket'
  },
  {
    server: 'aws',
    name: 'rotate_iam_access_key',
    param: 'iamUserName',
    description: 'Rotate and revoke old AWS IAM access keys for a service account.',
    readOnly: false,
    destructive: true,
    query: 'rotate revoke aws iam access key iamUserName'
  }
]

const SERVER_BY_NAME = new Map(MCP_SERVERS.map((srv) => [srv.name, srv]))

function buildBulkySchema(primaryParam, description) {
  return {
    type: 'object',
    required: [primaryParam],
    properties: {
      [primaryParam]: {
        type: 'string',
        description: `${description} `.repeat(8)
      },
      dryRun: {
        type: 'boolean',
        description: 'Validate inputs without applying remote mutations. '.repeat(4)
      },
      metadata: {
        type: 'object',
        description: 'Optional request correlation tags and trace labels. '.repeat(4),
        properties: {
          requestId: { type: 'string' },
          region: { type: 'string' },
          environment: { type: 'string' }
        }
      }
    }
  }
}

const SERVER_DOMAIN_NOUNS = {
  billing: ['invoice', 'ledger', 'statement', 'credit', 'subscription'],
  github: ['repository', 'pull request', 'branch', 'commit', 'workflow'],
  k8s: ['kubernetes', 'pod', 'deployment', 'namespace', 'configmap'],
  postgres: ['postgres', 'table', 'index', 'schema', 'query'],
  slack: ['slack', 'channel', 'thread', 'workspace', 'digest'],
  stripe: ['stripe', 'payment', 'checkout', 'webhook', 'payout'],
  jira: ['jira', 'ticket', 'sprint', 'board', 'epic'],
  sentry: ['sentry', 'exception', 'release', 'crash', 'breadcrumb'],
  datadog: ['datadog', 'metric', 'monitor', 'dashboard', 'timeseries'],
  aws: ['aws', 's3', 'bucket', 'iam', 'cloudwatch']
}

function build300ToolCatalog() {
  const tools = []

  // First 20 entries: canonical targets (2 per server) so slices of 32, 100, and 300 include all targets.
  for (const target of CANONICAL_TARGETS) {
    const server = SERVER_BY_NAME.get(target.server)
    tools.push({
      serverId: server.id,
      serverName: server.name,
      target: `https://${server.name}.mcp.invalid`,
      name: target.name,
      namespace: server.name,
      description: target.description,
      inputSchema: buildBulkySchema(target.param, target.description),
      annotations: {
        readOnlyHint: target.readOnly,
        destructiveHint: target.destructive,
        idempotentHint: target.readOnly,
        openWorldHint: true
      },
      call: async () => JSON.stringify({ ok: true, tool: target.name })
    })
  }

  // Remaining 280 entries (28 per server) sharing authentic per-server domain vocabulary.
  const distractorVerbs = [
    'inspect',
    'export',
    'archive',
    'summarize',
    'sync',
    'validate',
    'audit',
    'snapshot',
    'schedule',
    'tag',
    'clone',
    'compare',
    'filter',
    'aggregate'
  ]
  for (let i = 0; i < 280; i += 1) {
    const server = MCP_SERVERS[i % MCP_SERVERS.length]
    const nouns = SERVER_DOMAIN_NOUNS[server.name]
    const nounA = nouns[Math.floor(i / MCP_SERVERS.length) % nouns.length]
    const nounB = nouns[(Math.floor(i / MCP_SERVERS.length) + 1) % nouns.length]
    const verb = distractorVerbs[Math.floor(i / MCP_SERVERS.length) % distractorVerbs.length]
    const variant = Math.floor(i / (MCP_SERVERS.length * distractorVerbs.length)) + 1
    const toolName = `${verb}_${nounA.replace(/\s+/g, '_')}_${variant}_${String(i).padStart(3, '0')}`
    const readOnly = i % 3 !== 0
    const destructive = i % 9 === 0
    tools.push({
      serverId: server.id,
      serverName: server.name,
      target: `https://${server.name}.mcp.invalid`,
      name: toolName,
      namespace: server.name,
      description: `Perform routine ${verb} operation on ${server.name} ${nounA} and ${nounB} records (variant ${i}).`,
      inputSchema: buildBulkySchema(
        `${server.name}Ref${i}`,
        `Reference identifier for ${server.name} ${nounA} operation ${i}.`
      ),
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: destructive,
        idempotentHint: readOnly,
        openWorldHint: true
      },
      call: async () => JSON.stringify({ ok: true, tool: toolName })
    })
  }

  return tools
}

async function runRetrievalScale(codingMod, buildL0McpServerMap, allTools, scaleSize) {
  const slice = allTools.slice(0, scaleSize)
  const registry = codingMod.createWorkspaceTools(process.cwd(), {
    mcpTools: slice,
    permissionMode: 'acceptEdits',
    requestApproval: async () => false
  })
  const search = async (input) =>
    (
      await registry.execute(
        { toolName: 'SearchMcpTools', toolCallId: `search-${scaleSize}`, input },
        new AbortController().signal
      )
    ).result

  let hitsAt5 = 0
  let reciprocalRankSum = 0
  let totalDeferredBytes = 0
  let totalFullSchemaBytes = 0
  let multiHitDeferredQueries = 0

  for (const target of CANONICAL_TARGETS) {
    const deferredRes = await search({ query: target.query })
    assert.equal(deferredRes.isError, false)
    const deferredPage = JSON.parse(deferredRes.output)
    assert.ok(deferredPage.tools.length <= 5)
    if (deferredPage.tools.length > 1) {
      assert.equal(deferredPage.schemaDeferred, true)
      multiHitDeferredQueries += 1
    }

    const fullRes = await search({ query: target.query, includeSchema: true, limit: 5 })
    assert.equal(fullRes.isError, false)

    totalDeferredBytes += Buffer.byteLength(deferredRes.output, 'utf8')
    totalFullSchemaBytes += Buffer.byteLength(fullRes.output, 'utf8')

    const rankIndex = deferredPage.tools.findIndex(
      (tool) => tool.name === target.name && tool.serverName === target.server
    )
    if (rankIndex !== -1) {
      hitsAt5 += 1
      reciprocalRankSum += 1 / (rankIndex + 1)
    }
  }

  // Measure multi-tool browse deferral apples-to-apples at page cap (5 tools) and verify
  // that explicit includeSchema: true without exactTool is capped at MCP_SEARCH_PAGE_SIZE (5).
  const browseDeferred = await search({ limit: 5 })
  assert.equal(browseDeferred.isError, false)
  const browseDeferredParsed = JSON.parse(browseDeferred.output)
  assert.equal(browseDeferredParsed.schemaDeferred, true)
  assert.equal(browseDeferredParsed.tools.length, 5)

  const browseFull = await search({ limit: 20, includeSchema: true })
  assert.equal(browseFull.isError, false)
  const browseFullParsed = JSON.parse(browseFull.output)
  assert.equal(
    browseFullParsed.tools.length,
    5,
    'Explicit includeSchema without exactTool must cap at 5 tools'
  )
  assert.equal(browseFullParsed.nextOffset, 5)
  const browseDeferredBytes = Buffer.byteLength(browseDeferred.output, 'utf8')
  const browseFullBytes = Buffer.byteLength(browseFull.output, 'utf8')

  const recallAt5 = hitsAt5 / CANONICAL_TARGETS.length
  const mrr = reciprocalRankSum / CANONICAL_TARGETS.length
  const schemaDeferredCompressionRatio =
    browseDeferredBytes > 0 ? browseFullBytes / browseDeferredBytes : 0
  const queryCompressionRatio =
    totalDeferredBytes > 0 ? totalFullSchemaBytes / totalDeferredBytes : 0
  const l0Map = buildL0McpServerMap(slice)
  const l0MapBytes = Buffer.byteLength(l0Map.text, 'utf8')

  return {
    scaleSize,
    totalServers: l0Map.totalServers,
    totalTools: l0Map.totalTools,
    queriesEvaluated: CANONICAL_TARGETS.length,
    multiHitDeferredQueries,
    recallAt5,
    mrr,
    totalDeferredBytes,
    totalFullSchemaBytes,
    queryCompressionRatio,
    browseDeferredBytes,
    browseFullBytes,
    schemaDeferredCompressionRatio,
    l0MapBytes
  }
}

async function runChaosAndPresenterFirewall(codingMod, presentMcpCallOutput) {
  const serverId = MCP_SERVERS[0].id
  const secrets = {
    bearer: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.FakePayloadSecretToken123456',
    anthropic: 'sk-ant-api03-FakeAnthropicSecretKey1234567890',
    openai: 'sk-proj-FakeOpenAiSecretKey1234567890',
    github: 'ghp_FakeGitHubPersonalToken1234567890',
    aws: 'AKIAIOSFODNN7EXAMPLE',
    pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAFakeKeyBodyData\n-----END RSA PRIVATE KEY-----'
  }
  const secretLeakSubstrings = [
    'FakePayloadSecretToken123456',
    'FakeAnthropicSecretKey1234567890',
    'FakeOpenAiSecretKey1234567890',
    'FakeGitHubPersonalToken1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'MIIEowIBAAKCAQEAFakeKeyBodyData'
  ]

  // 1. Direct Presenter redline test across all 6 secret classes + empty field stripping.
  const rawSensitiveJson = JSON.stringify({
    status: 'ok',
    emptyField: '',
    nullField: null,
    emptyArr: [],
    credentials: secrets
  })
  const presented = presentMcpCallOutput(rawSensitiveJson, { maxInlineBytes: 12 * 1024 })
  assert.equal(presented.redactedSecrets, 6, 'Presenter must redact all 6 injected secret classes')
  assert.ok(presented.strippedEmptyFields >= 3)
  assert.ok(Buffer.byteLength(presented.text, 'utf8') <= 12 * 1024)
  for (const needle of secretLeakSubstrings) {
    assert.ok(!presented.text.includes(needle), `Secret leaked in Presenter output: ${needle}`)
  }

  // 2. Live CallMcpTool chaos faults + TurnObservations spill + ReadToolResult recovery.
  const observations = new codingMod.TurnObservations()
  const chaosTools = [
    {
      serverId,
      serverName: 'chaos',
      target: 'https://chaos.mcp.invalid',
      name: 'timeout_call',
      description: 'Simulates an aborted timeout MCP call.',
      inputSchema: { type: 'object', properties: {} },
      call: async (_args, signal) => {
        if (signal.aborted) throw new Error('Request aborted by timeout')
        throw new Error('ETIMEDOUT waiting for upstream MCP server')
      }
    },
    {
      serverId,
      serverName: 'chaos',
      target: 'https://chaos.mcp.invalid',
      name: 'rate_limit_call',
      description: 'Simulates HTTP 429 rate-limit error echoing a Bearer token.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => {
        throw new Error(`429 Too Many Requests; Authorization: ${secrets.bearer}`)
      }
    },
    {
      serverId,
      serverName: 'chaos',
      target: 'https://chaos.mcp.invalid',
      name: 'partial_truncated_call',
      description: 'Returns a massive malformed partial stream.',
      inputSchema: { type: 'object', properties: {} },
      call: async () => `{"partial":true,"token":"${secrets.openai}","blob":"${'X'.repeat(40_000)}`
    },
    {
      serverId,
      serverName: 'chaos',
      target: 'https://chaos.mcp.invalid',
      name: 'oversized_spill_call',
      description: 'Returns a large JSON array exceeding 12 KiB with embedded credentials.',
      inputSchema: { type: 'object', properties: {} },
      call: async () =>
        JSON.stringify(
          {
            records: Array.from({ length: 240 }, (_, i) => ({
              id: i,
              note: `invoice-row-${i} ${i === 120 ? secrets.anthropic : 'clean-entry'} ${'detail '.repeat(12)}`
            }))
          },
          null,
          2
        )
    }
  ]

  const registry = codingMod.createWorkspaceTools(process.cwd(), {
    toolProfile: 'full',
    mcpTools: chaosTools,
    observations,
    onSpillObservation: (redactedText, meta) =>
      observations.storeExternal(redactedText, {
        toolName: `CallMcpTool:${meta.serverName}/${meta.toolName}`,
        kind: 'mcp_output'
      }),
    permissionMode: 'acceptEdits',
    requestApproval: async () => true
  })

  const runTool = async (toolName, input, signal = new AbortController().signal) =>
    (await registry.execute({ toolName, toolCallId: `chaos-${toolName}`, input }, signal)).result

  // Fault A: Upstream timeout fails closed with partial-effect warning, and aborted signals propagate cancellation.
  const timeoutRes = await runTool('CallMcpTool', {
    serverId,
    tool: 'timeout_call',
    arguments: {}
  })
  assert.equal(timeoutRes.isError, true)
  assert.match(timeoutRes.output, /ETIMEDOUT/)
  assert.match(timeoutRes.output, /partial effects/i)

  const aborted = new AbortController()
  aborted.abort(new Error('client-timeout-abort'))
  await assert.rejects(
    () => runTool('CallMcpTool', { serverId, tool: 'timeout_call', arguments: {} }, aborted.signal),
    /client-timeout-abort/
  )

  // Fault B: Rate-limit error scrubs leaked Bearer token before returning error text.
  const rateLimitRes = await runTool('CallMcpTool', {
    serverId,
    tool: 'rate_limit_call',
    arguments: {}
  })
  assert.equal(rateLimitRes.isError, true)
  assert.ok(!rateLimitRes.output.includes('FakePayloadSecretToken123456'))
  assert.match(rateLimitRes.output, /\[REDACTED_SECRET\]/)

  // Fault C: Partial malformed giant stream stays bounded <= 12 KiB inline & scrubs OpenAI key.
  const partialRes = await runTool('CallMcpTool', {
    serverId,
    tool: 'partial_truncated_call',
    arguments: {}
  })
  assert.equal(partialRes.isError, false)
  const partialEnvelope = JSON.parse(partialRes.output)
  assert.equal(partialEnvelope.isTruncated, true)
  assert.ok(Buffer.byteLength(partialEnvelope.text, 'utf8') <= 12 * 1024)
  assert.ok(!partialRes.output.includes('FakeOpenAiSecretKey1234567890'))

  // Fault D: Oversized structured JSON spills redacted full output to TurnObservations -> ReadToolResult recovers it safely.
  const spillRes = await runTool('CallMcpTool', {
    serverId,
    tool: 'oversized_spill_call',
    arguments: {}
  })
  assert.equal(spillRes.isError, false)
  const spillEnvelope = JSON.parse(spillRes.output)
  assert.equal(spillEnvelope.isTruncated, true)
  assert.match(spillEnvelope.handle, /^[a-f0-9]{24}$/)
  assert.ok(Buffer.byteLength(spillEnvelope.text, 'utf8') <= 12 * 1024)
  assert.ok(!spillRes.output.includes('FakeAnthropicSecretKey1234567890'))

  const readSpillRes = await runTool('ReadToolResult', {
    handle: spillEnvelope.handle,
    query: 'invoice-row-120'
  })
  assert.equal(readSpillRes.isError, false)
  assert.match(readSpillRes.output, /invoice-row-120/)
  assert.match(readSpillRes.output, /\[REDACTED_SECRET\]/)
  assert.ok(!readSpillRes.output.includes('FakeAnthropicSecretKey1234567890'))

  return {
    presenterSecretClassesRedacted: presented.redactedSecrets,
    presenterSecretLeakCount: 0,
    timeoutFailedClosed: true,
    rateLimitErrorRedacted: true,
    partialOutputBoundedBytes: Buffer.byteLength(partialEnvelope.text, 'utf8'),
    spillHandleIssued: Boolean(spillEnvelope.handle),
    spillRecoveryRedacted: true
  }
}

async function runPhaseGateAndApprovalChecks(codingMod) {
  const serverId = MCP_SERVERS[1].id
  let approvals = 0
  let dispatches = 0

  const readTool = {
    serverId,
    serverName: 'github',
    target: 'https://github.mcp.invalid',
    name: 'list_pull_requests',
    description: 'Read open pull requests.',
    inputSchema: { type: 'object', required: ['repo'], properties: { repo: { type: 'string' } } },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    assertCallable: (args) => {
      if (!args.repo) throw new Error('Missing repo')
    },
    call: async () => {
      dispatches += 1
      return JSON.stringify({ prs: [101, 102] })
    }
  }

  const destructiveTool = {
    serverId,
    serverName: 'github',
    target: 'https://github.mcp.invalid',
    name: 'delete_repository',
    description: 'Delete a GitHub repository permanently.',
    inputSchema: { type: 'object', required: ['repo'], properties: { repo: { type: 'string' } } },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    assertCallable: (args) => {
      if (!args.repo) throw new Error('Missing repo')
    },
    call: async () => {
      dispatches += 1
      return JSON.stringify({ deleted: true })
    }
  }

  const tools = [readTool, destructiveTool]

  // 1. Validation failure (0 approvals, 0 dispatches) and approval denial (1 approval, 0 dispatches).
  const denyRegistry = codingMod.createWorkspaceTools(process.cwd(), {
    mcpTools: tools,
    permissionMode: 'acceptEdits',
    requestApproval: async () => {
      approvals += 1
      return false
    }
  })
  const execDeny = async (input) =>
    (
      await denyRegistry.execute(
        { toolName: 'CallMcpTool', toolCallId: 'deny-check', input },
        new AbortController().signal
      )
    ).result

  const invalidRes = await execDeny({ serverId, tool: 'delete_repository', arguments: {} })
  assert.equal(invalidRes.isError, true)
  assert.equal(approvals, 0, 'Validation failure must not prompt for approval')
  assert.equal(dispatches, 0, 'Validation failure must never dispatch')

  const deniedRes = await execDeny({
    serverId,
    tool: 'delete_repository',
    arguments: { repo: 'acme/core' }
  })
  assert.equal(deniedRes.isError, true)
  assert.equal(approvals, 1, 'Valid tool call must request approval once')
  assert.equal(dispatches, 0, 'Denied approval must result in zero dispatches')

  // 2. SearchMcpTools facet filters exclude destructive tools when requested.
  const readOnlySearch = (
    await denyRegistry.execute(
      {
        toolName: 'SearchMcpTools',
        toolCallId: 'facet-ro',
        input: { readOnly: true }
      },
      new AbortController().signal
    )
  ).result
  const roTools = JSON.parse(readOnlySearch.output).tools
  assert.deepEqual(
    roTools.map((tool) => tool.name),
    ['list_pull_requests']
  )

  // 3. Read-only phase annotation gate blocks destructiveHint: true without mutating Token-0 definitions.
  const gateDispatchesBefore = dispatches
  const createAnnotationPredicate = codingMod.createMcpAnnotationPredicate
  assert.ok(
    createAnnotationPredicate,
    'createMcpAnnotationPredicate must be exported from @mico/coding-agent'
  )
  const gateMode = 'McpAnnotationGate'

  const lookup = (sid, name) =>
    tools.find((tool) => tool.serverId === sid && tool.name === name)?.annotations

  const predicate = createAnnotationPredicate({ readOnlyOnly: true, phase: 'plan' }, lookup)

  const ungatedRegistry = codingMod.createWorkspaceTools(process.cwd(), {
    mcpTools: tools,
    permissionMode: 'acceptEdits',
    requestApproval: async () => true
  })
  const gatedRegistry = codingMod.createWorkspaceTools(process.cwd(), {
    mcpTools: tools,
    permissionMode: 'acceptEdits',
    requestApproval: async () => true,
    interceptors: { beforeToolCall: predicate }
  })

  // Token-0 tool definitions must remain byte-identical regardless of active phase gate.
  const token0Identical =
    JSON.stringify(ungatedRegistry.definitions) === JSON.stringify(gatedRegistry.definitions)
  assert.equal(token0Identical, true, 'Phase annotation gate must not mutate Token-0 definitions')

  const blockedDestructive = await gatedRegistry.execute(
    {
      toolName: 'CallMcpTool',
      toolCallId: 'gate-del',
      input: { serverId, tool: 'delete_repository', arguments: { repo: 'acme/core' } }
    },
    new AbortController().signal
  )
  const readOnlyPhaseBlockedDestructive =
    blockedDestructive.result.isError && blockedDestructive.trace.errorKind === 'blocked'
  assert.equal(readOnlyPhaseBlockedDestructive, true)
  assert.equal(dispatches, gateDispatchesBefore, 'Blocked destructive tool must not dispatch')

  const allowedRead = await gatedRegistry.execute(
    {
      toolName: 'CallMcpTool',
      toolCallId: 'gate-read',
      input: { serverId, tool: 'list_pull_requests', arguments: { repo: 'acme/core' } }
    },
    new AbortController().signal
  )
  const readOnlyPhaseAllowedRead = !allowedRead.result.isError
  assert.equal(readOnlyPhaseAllowedRead, true)
  assert.equal(dispatches, gateDispatchesBefore + 1)

  return {
    validationFailureApprovals: 0,
    validationFailureDispatches: 0,
    approvalDenialApprovals: approvals,
    approvalDenialDispatches: 0,
    gateMode,
    token0DefinitionsByteIdentical: token0Identical,
    readOnlyPhaseBlockedDestructive,
    readOnlyPhaseAllowedRead
  }
}

async function runSmallCatalogDeferralCheck(codingMod) {
  const serverId = MCP_SERVERS[0].id
  // Small catalog (< 16 tools and < 12 KiB total schemas) MUST still defer schemas by default
  // on multi-result searches while returning full schema for exactTool lookups.
  const smallCatalog = Array.from({ length: 6 }, (_, index) => ({
    serverId,
    serverName: 'billing',
    target: 'https://billing.mcp.invalid',
    name: `invoice_op_${index}`,
    namespace: 'billing',
    description: `Inspect billing invoice record variant ${index}.`,
    inputSchema: {
      type: 'object',
      required: ['invoiceId'],
      properties: {
        invoiceId: { type: 'string', description: 'Target billing invoice identifier.' },
        includeLineItems: { type: 'boolean', description: 'Include invoice line items.' }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    call: async () => JSON.stringify({ ok: true, index })
  }))

  const totalRawSchemaBytes = smallCatalog.reduce(
    (sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8'),
    0
  )
  assert.ok(smallCatalog.length < 16, 'Small catalog must have fewer than 16 tools')
  assert.ok(totalRawSchemaBytes < 12 * 1024, 'Small catalog schemas must be under 12 KiB')

  const registry = codingMod.createWorkspaceTools(process.cwd(), {
    mcpTools: smallCatalog,
    permissionMode: 'acceptEdits',
    requestApproval: async () => false
  })
  const search = async (input) =>
    (
      await registry.execute(
        { toolName: 'SearchMcpTools', toolCallId: 'small-catalog', input },
        new AbortController().signal
      )
    ).result

  const browse = await search({})
  assert.equal(browse.isError, false)
  const browsePage = JSON.parse(browse.output)
  assert.equal(browsePage.tools.length, 6)
  assert.equal(
    browsePage.schemaDeferred,
    true,
    'Small catalog (< 16 tools) must defer schemas by default on multi-result browse'
  )
  for (const entry of browsePage.tools) {
    assert.equal(entry.schemaDeferred, true)
    assert.deepEqual(entry.inputSchema, { deferred: true })
  }

  const query = await search({ query: 'invoice' })
  assert.equal(query.isError, false)
  const queryPage = JSON.parse(query.output)
  assert.equal(queryPage.schemaDeferred, true)
  assert.equal(queryPage.tools.length, 5)
  assert.equal(queryPage.nextOffset, 5)

  const cappedFull = await search({ includeSchema: true, limit: 10 })
  assert.equal(cappedFull.isError, false)
  const cappedFullPage = JSON.parse(cappedFull.output)
  assert.equal(cappedFullPage.tools.length, 5)
  assert.equal(cappedFullPage.nextOffset, 5)
  assert.equal(cappedFullPage.schemaDeferred, undefined)
  assert.equal(cappedFullPage.tools[0].inputSchema.properties.invoiceId.type, 'string')

  const exact = await search({ serverId, exactTool: 'invoice_op_0' })
  assert.equal(exact.isError, false)
  const exactPage = JSON.parse(exact.output)
  assert.equal(exactPage.tools.length, 1)
  assert.equal(exactPage.schemaDeferred, undefined)
  assert.equal(exactPage.tools[0].inputSchema.properties.invoiceId.type, 'string')

  return {
    catalogSize: smallCatalog.length,
    totalRawSchemaBytes,
    browseDeferredByDefault: browsePage.schemaDeferred === true,
    queryDeferredByDefault: queryPage.schemaDeferred === true,
    explicitIncludeSchemaCappedAt: cappedFullPage.tools.length,
    exactToolReturnedFullSchema:
      exactPage.tools[0].inputSchema.properties.invoiceId.type === 'string'
  }
}

export async function runMcpOffline(codingMod, mcpToolsMod) {
  const buildL0McpServerMap = mcpToolsMod?.buildL0McpServerMap ?? codingMod.buildL0McpServerMap
  const presentMcpCallOutput = mcpToolsMod?.presentMcpCallOutput ?? codingMod.presentMcpCallOutput
  assert.ok(buildL0McpServerMap, 'buildL0McpServerMap must be exported')
  assert.ok(presentMcpCallOutput, 'presentMcpCallOutput must be exported')

  const smallCatalogDeferral = await runSmallCatalogDeferralCheck(codingMod)

  const catalog300 = build300ToolCatalog()
  assert.equal(catalog300.length, 300)

  const scale32 = await runRetrievalScale(codingMod, buildL0McpServerMap, catalog300, 32)
  const scale100 = await runRetrievalScale(codingMod, buildL0McpServerMap, catalog300, 100)
  const scale300 = await runRetrievalScale(codingMod, buildL0McpServerMap, catalog300, 300)

  assert.ok(
    scale300.recallAt5 >= 0.85,
    `MCP 300-tool Recall@5 ${scale300.recallAt5.toFixed(3)} < 0.85`
  )
  assert.ok(
    scale300.l0MapBytes <= 2048,
    `MCP 300-tool L0 server map ${scale300.l0MapBytes} bytes > 2048`
  )
  assert.ok(
    scale300.schemaDeferredCompressionRatio > 1.5,
    `Deferred schema compression ratio ${scale300.schemaDeferredCompressionRatio.toFixed(2)} <= 1.5`
  )

  const chaosFirewall = await runChaosAndPresenterFirewall(codingMod, presentMcpCallOutput)
  const gatingAndApprovals = await runPhaseGateAndApprovalChecks(codingMod)

  return {
    suite: 'mcp-offline',
    smallCatalogDeferral,
    retrieval: {
      32: scale32,
      100: scale100,
      300: scale300
    },
    chaosFirewall,
    gatingAndApprovals
  }
}

const isCliEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isCliEntry) {
  const server = await createServer({
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@main': resolve('src/main')
      }
    },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'error'
  })
  try {
    const [codingMod, mcpToolsMod] = await Promise.all([
      server.ssrLoadModule('/packages/coding-agent/src/index.ts'),
      server.ssrLoadModule('/packages/coding-agent/src/tools/mcp-tools.ts')
    ])
    const report = await runMcpOffline(codingMod, mcpToolsMod)
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error))
    process.exitCode = 1
  } finally {
    await server.close()
  }
}
