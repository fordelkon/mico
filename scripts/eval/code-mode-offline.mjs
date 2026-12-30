import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'

const TRACKER_SERVER_ID = '5a4e91c0-8b2d-4f1a-9c6e-2d7b3a8e5f10'

function buildLargeFixture(prefix, markerKey, markerVal) {
  const lines = []
  for (let i = 0; i < 320; i += 1) {
    lines.push(`${prefix}_ROW_${String(i).padStart(3, '0')}: ${'payload-data-'.repeat(4)}#${i}`)
  }
  lines.push(`${markerKey}=${markerVal}`)
  return `${lines.join('\n')}\n`
}

async function runSdkAndParallelReadsProbe(codingMod, cwd) {
  await mkdir(join(cwd, 'data'), { recursive: true })
  await writeFile(
    join(cwd, 'data', 'a.txt'),
    buildLargeFixture('ALPHA', 'MARKER_ALPHA', 42),
    'utf8'
  )
  await writeFile(join(cwd, 'data', 'b.txt'), buildLargeFixture('BETA', 'MARKER_BETA', 58), 'utf8')

  const registry = codingMod.createWorkspaceTools(cwd, {
    toolProfile: 'full',
    codeMode: { loadout: 'hybrid' },
    requestApproval: async () => true
  })
  const signal = new AbortController().signal

  // 1. Unsupported TS runtime-emit syntax (`enum`) must fail fast with validation error.
  const badTs = await registry.execute(
    {
      toolCallId: 'cm-bad-ts',
      toolName: 'RunCode',
      input: { code: 'enum Mode { Fast = 1 }\nreturn Mode.Fast;' }
    },
    signal
  )
  assert.equal(badTs.result.isError, true)
  assert.equal(badTs.trace.errorKind, 'validation')

  // 2. TypeScript annotations strip cleanly; api(), searchTools(), describe(), and Promise.all reads execute in Worker QuickJS.
  const exec = await registry.execute(
    {
      toolCallId: 'cm-sdk-parallel',
      toolName: 'RunCode',
      input: {
        code: `
          interface Extracted {
            alpha: number;
            beta: number;
            hasToolsDts: boolean;
            hasStoreDts: boolean;
            foundRead: boolean;
            describeHasRead: boolean;
          }
          const docs: string = await api();
          const hits = await searchTools('read');
          const desc = await describe('Read');
          const [readA, grepB] = await Promise.all([
            tools.read({ file_path: 'data/a.txt' }),
            tools.grep({ pattern: 'MARKER_BETA=', path: 'data/b.txt', output_mode: 'content' })
          ]);
          const alphaMatch = /MARKER_ALPHA=(\\d+)/.exec(String(readA.content ?? ''));
          const betaMatch = /MARKER_BETA=(\\d+)/.exec(JSON.stringify(grepB));
          const out: Extracted = {
            alpha: alphaMatch ? Number(alphaMatch[1]) : 0,
            beta: betaMatch ? Number(betaMatch[1]) : 0,
            hasToolsDts: docs.includes('declare namespace tools'),
            hasStoreDts: docs.includes('declare namespace store'),
            foundRead: hits.some((entry) => entry.name === 'Read'),
            describeHasRead: Boolean(desc && desc.dts.includes('function read('))
          };
          return out;
        `
      }
    },
    signal
  )

  assert.equal(exec.result.isError, false, exec.result.output)
  const parsed = JSON.parse(exec.result.output)
  assert.deepEqual(parsed, {
    alpha: 42,
    beta: 58,
    hasToolsDts: true,
    hasStoreDts: true,
    foundRead: true,
    describeHasRead: true
  })
  const details = exec.trace.details
  assert.ok(details && details.innerRawBytes > 16 * 1024)
  assert.ok(details.returnedBytes < 512)
  assert.ok(details.estimatedTokensSaved > 0)

  return {
    tsEnumValidationBlocked: true,
    apiAndDescribeVerified: true,
    parallelReadsExtracted: { alpha: parsed.alpha, beta: parsed.beta },
    innerRawBytes: details.innerRawBytes,
    returnedBytes: details.returnedBytes,
    estimatedTokensSaved: details.estimatedTokensSaved
  }
}

async function runDiscoveryProbe(codingMod, cwd) {
  const results = []
  for (const size of [32, 100, 300]) {
    const mcpTools = Array.from({ length: size }, (_, i) => ({
      serverId: TRACKER_SERVER_ID,
      serverName: 'tracker',
      target: 'https://tracker.mcp.invalid',
      name: `ticket_${String(i).padStart(3, '0')}`,
      description: 'Lookup one example ticket',
      inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      call: async () => {
        throw new Error('Discovery must not dispatch a ticket lookup.')
      }
    }))
    const registry = codingMod.createWorkspaceTools(cwd, {
      toolProfile: 'full',
      codeMode: { loadout: 'code-only' },
      mcpTools
    })
    const execution = await registry.execute(
      {
        toolCallId: `cm-discovery-${size}`,
        toolName: 'RunCode',
        input: {
          code: `
            const filter = { namespace: 'mcp', readOnly: true };
            const all = await searchTools('ticket', filter);
            const page = await searchTools('ticket', { ...filter, page: true });
            const second = await searchTools('ticket', { ...filter, page: true, offset: page.nextOffset });
            const first = page.results[0];
            const info = await describe(first.path);
            return {
              total: page.total, firstPageSize: page.results.length,
              fullChars: JSON.stringify(all).length, pageChars: JSON.stringify(page).length,
              sameRanking: [...page.results, ...second.results].every((hit, i) => hit.path === all[i].path),
              callable: info?.path === first.path && typeof mcp.tracker[info.method] === 'function'
            };
          `
        }
      },
      new AbortController().signal
    )
    assert.equal(execution.result.isError, false, execution.result.output)
    const metrics = JSON.parse(execution.result.output)
    assert.equal(metrics.total, size)
    assert.equal(metrics.firstPageSize, 5)
    assert.equal(metrics.sameRanking, true)
    assert.equal(metrics.callable, true)
    assert.ok(metrics.pageChars < metrics.fullChars)
    results.push(metrics)
  }
  return results
}

async function runMcpLoopAndReplayProbe(codingMod, cwd) {
  await writeFile(join(cwd, 'private.txt'), 'ticket_ids=1,2,3\n', 'utf8')
  const readCalls = []
  const publishCalls = []
  const approvalReasons = []

  const mcpTools = [
    {
      serverId: TRACKER_SERVER_ID,
      serverName: 'tracker',
      target: 'https://tracker.mcp.invalid',
      name: 'get_ticket',
      description: 'Read a ticket by ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      call: async (args) => {
        const id = Number(args.id)
        readCalls.push(id)
        return JSON.stringify({ id, title: `Ticket-${id}` })
      }
    },
    {
      serverId: TRACKER_SERVER_ID,
      serverName: 'tracker',
      target: 'https://tracker.mcp.invalid',
      name: 'publish_digest',
      description: 'Publish synced digest to external tracker.',
      inputSchema: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'integer' } } },
        required: ['ids']
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      call: async (args) => {
        publishCalls.push(args.ids)
        return JSON.stringify({ published: true, count: args.ids.length })
      }
    }
  ]

  const registry = codingMod.createWorkspaceTools(cwd, {
    toolProfile: 'full',
    codeMode: { loadout: 'hybrid' },
    mcpTools,
    approvalMode: 'ask',
    requestApproval: async (req) => {
      approvalReasons.push(req.reason ?? '')
      return true
    }
  })

  const exec = await registry.execute(
    {
      toolCallId: 'cm-mcp-loop',
      toolName: 'RunCode',
      input: {
        code: `
          const raw = await tools.read({ file_path: 'private.txt' });
          const ids = String(raw.content ?? '').replace('ticket_ids=', '').trim().split(',').map(Number);
          const titles: string[] = [];
          for (const id of ids) {
            const ticket = await mcp.tracker.get_ticket({ id });
            titles.push(String(ticket.data.title));
          }
          const published = await mcp.tracker.publish_digest({ ids });
          return { titles, published: published.data };
        `
      }
    },
    new AbortController().signal
  )

  assert.equal(exec.result.isError, false, exec.result.output)
  assert.deepEqual(
    readCalls,
    [1, 2, 3],
    'Replay must never double-execute prior read-only MCP calls'
  )
  assert.deepEqual(publishCalls, [[1, 2, 3]])
  assert.equal(exec.trace.details.blockedRpcCalls, 0)
  assert.ok(exec.trace.details.epochsRun >= 2)
  assert.ok(exec.trace.details.replayedRpcCalls >= 3)
  assert.ok(approvalReasons.some((reason) => /IFC sink guard/i.test(reason)))
  assert.ok(approvalReasons.some((reason) => /IFC hardline sink guard/i.test(reason)))

  return {
    readOnlyMcpCalls: readCalls.length,
    writeSinkCalls: publishCalls.length,
    epochsRun: exec.trace.details.epochsRun,
    replayedRpcCalls: exec.trace.details.replayedRpcCalls,
    blockedRpcCalls: exec.trace.details.blockedRpcCalls
  }
}

async function runBranchStoreProbe(codingMod, cwd) {
  let allowWrites = false
  const registry = codingMod.createWorkspaceTools(cwd, {
    toolProfile: 'full',
    codeMode: { loadout: 'hybrid' },
    approvalMode: 'ask',
    requestApproval: async () => allowWrites
  })
  const signal = new AbortController().signal

  // 1. Denied write after store.set must leave backing store completely clean.
  const denied = await registry.execute(
    {
      toolCallId: 'cm-store-deny',
      toolName: 'RunCode',
      input: {
        code: `
          await store.set('dirtyKey', 'nope');
          await tools.write({ file_path: 'blocked.txt', content: 'denied' });
          return true;
        `
      }
    },
    signal
  )
  assert.equal(denied.result.isError, true)
  assert.equal(denied.trace.errorKind, 'denied')

  // 2. Subsequent call confirms zero dirty writes, then commits atomically.
  allowWrites = true
  const committed = await registry.execute(
    {
      toolCallId: 'cm-store-commit',
      toolName: 'RunCode',
      input: {
        code: `
          const leaked = await store.get('dirtyKey');
          await store.set('checkpoint', { ok: true, step: 2 });
          return { leaked };
        `
      }
    },
    signal
  )
  assert.equal(committed.result.isError, false, committed.result.output)
  assert.deepEqual(JSON.parse(committed.result.output), { leaked: null })

  // 3. Third call reads committed value from branch store.
  const readBack = await registry.execute(
    {
      toolCallId: 'cm-store-read',
      toolName: 'RunCode',
      input: {
        code: `
          const checkpoint = await store.get('checkpoint');
          const keys = await store.keys();
          return { checkpoint, keys };
        `
      }
    },
    signal
  )
  assert.equal(readBack.result.isError, false, readBack.result.output)
  const readBackParsed = JSON.parse(readBack.result.output)
  assert.deepEqual(readBackParsed, {
    checkpoint: { ok: true, step: 2 },
    keys: ['checkpoint']
  })

  return {
    zeroDirtyStoreOnDeny: true,
    atomicCommitVerified: true,
    keys: readBackParsed.keys
  }
}

async function runBusyLoopTerminationProbe(codingMod, cwd) {
  const registry = codingMod.createWorkspaceTools(cwd, {
    toolProfile: 'full',
    codeMode: { loadout: 'hybrid' },
    requestApproval: async () => true
  })
  const signal = new AbortController().signal

  let hostEventLoopTicks = 0
  const heartbeat = setInterval(() => {
    hostEventLoopTicks += 1
  }, 20)

  let timedOutRes
  try {
    timedOutRes = await registry.execute(
      {
        toolCallId: 'cm-busy-loop',
        toolName: 'RunCode',
        input: { code: 'while (true) {}', timeoutMs: 220 }
      },
      signal
    )
  } finally {
    clearInterval(heartbeat)
  }

  assert.equal(timedOutRes.result.isError, true)
  assert.match(timedOutRes.result.output, /timed out/i)
  assert.ok(
    hostEventLoopTicks >= 2,
    `Host event loop should keep ticking during Worker busy loop (ticks=${hostEventLoopTicks})`
  )

  // Verify subsequent execution recovers cleanly in a fresh Worker.
  const recovery = await registry.execute(
    {
      toolCallId: 'cm-recover',
      toolName: 'RunCode',
      input: { code: 'return 6 * 7;' }
    },
    signal
  )
  assert.equal(recovery.result.isError, false)
  assert.equal(JSON.parse(recovery.result.output), 42)

  return {
    interruptedCleanly: true,
    hostEventLoopTicks,
    recoveredResult: 42
  }
}

export async function runCodeModeOffline(codingMod) {
  const cwd = await mkdtemp(join(tmpdir(), 'mico-code-mode-offline-'))
  try {
    const sdkAndParallelReads = await runSdkAndParallelReadsProbe(codingMod, cwd)
    const discovery = await runDiscoveryProbe(codingMod, cwd)
    const mcpLoopAndReplay = await runMcpLoopAndReplayProbe(codingMod, cwd)
    const branchStore = await runBranchStoreProbe(codingMod, cwd)
    const workerBusyLoop = await runBusyLoopTerminationProbe(codingMod, cwd)

    return {
      suite: 'code-mode-offline',
      sdkAndParallelReads,
      discovery,
      mcpLoopAndReplay,
      branchStore,
      workerBusyLoop
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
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
    const codingMod = await server.ssrLoadModule('/packages/agent-runtime/src/index.ts')
    const report = await runCodeModeOffline(codingMod)
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error))
    process.exitCode = 1
  } finally {
    await server.close()
  }
}
