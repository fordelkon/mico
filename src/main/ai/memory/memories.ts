/**
 * Persistent main-process memory store (`Memories`).
 *
 * Architectural rationale:
 * - Independent tombstone storage (`QuoteMem` + `evolving-profile`): deleting a
 *   key frees its slot in the 200-record active cap while moving a revisioned
 *   tombstone with `rejectedFingerprint` into `tombstones` (cap 1,000), blocking
 *   silent re-learning of identical forgotten conclusions unless updated or
 *   explicitly re-verified (`verificationState: 'verified'`).
 * - Structured search abstention (`Brain4Agent`): `search()` returns
 *   `{ records: [], truncated: false, abstained: true, unmatchedTerms }` when no
 *   record satisfies quality/term coverage.
 * - Pre-edit file lookup (`mex-memory/mex`): `forFilePath()` resolves a path to
 *   a workspace-relative POSIX path, finds project memories bound via `evidence`
 *   with staleness checked, prioritizes `feedback` then `project` records, and
 *   returns up to 3 concise annotated records.
 */
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

import {
  MAX_RECALLED_TOPICS,
  MemoryPreviewItemSchema,
  MemoryPreviewSchema,
  MemorySettingsSchema,
  type MemoryRequest,
  type MemoryView
} from '@shared/ipc/schemas/memory'
import { JsonDocument } from '@main/data/atomic-json'

import {
  MAX_MEMORY_SEARCH_BYTES,
  MemoryForgetInputSchema,
  MemoryRememberInputSchema,
  MemorySearchInputSchema,
  type MemoryContext,
  type MemoryForgetInput,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  type MemoryScope,
  type MemorySearchInput,
  type MemorySearchResult
} from '@mico/coding-agent'
import { applyStaleAnnotation, findStaleMemoryAnnotations } from './evidence'
import { formatRecallSummaries, rankSearchRecordsDetailed, selectRecallRecords } from './recall'
import { assertSafeMemoryWrite } from './safety'
import {
  MAX_MEMORY_DOCUMENT_BYTES,
  MAX_MEMORY_RECORDS,
  MAX_MEMORY_TOMBSTONES,
  MemoryDocumentSchema,
  type ActiveRecord,
  type MemoryDocument,
  type MemoryTombstone
} from './schema'

const NO_PROJECT_WORKSPACE = '(no project workspace)'
const MAX_FILE_PATH_MEMORIES = 3

const FILE_LOOKUP_CATEGORY_PRIORITY = {
  feedback: 0,
  project: 1,
  reference: 2,
  user: 3
} satisfies Record<MemoryRecord['category'], number>

interface PartitionedMemoryDocument {
  active: ActiveRecord[]
  tombstones: MemoryTombstone[]
}

interface NextMemoryDocument {
  version: 1
  records: ActiveRecord[]
  tombstones?: MemoryTombstone[]
}

interface MemoriesOptions {
  directory: string
}

type RecallSettings = MemoryView['settings']

async function loadRecallSettings(directory: string): Promise<JsonDocument<RecallSettings>> {
  const filePath = join(directory, 'preferences.json')
  try {
    const value: unknown = JSON.parse(await readFile(filePath, 'utf8'))
    return new JsonDocument(filePath, MemorySettingsSchema.parse(value))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return new JsonDocument(filePath, {
        automatic: true,
        project: true,
        topics: MAX_RECALLED_TOPICS
      })
    throw new Error(
      'Cannot read memory preferences. Check preferences.json in the memory folder and retry.',
      { cause: error }
    )
  }
}

interface MemoryBinding {
  projectId?: string | null
  cwd?: string | null
}

interface BoundScope {
  scope: MemoryScope
  filename: string
  projectId?: string
}

function computeRejectedFingerprint(summary: string, content: string): string {
  const normalized = `${summary}\n${content}`
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function partitionDocument(document: MemoryDocument): PartitionedMemoryDocument {
  const active: ActiveRecord[] = []
  const tombstones: MemoryTombstone[] = [...(document.tombstones ?? [])]
  for (const entry of document.records) {
    if (entry.deleted) tombstones.push(entry)
    else active.push(entry)
  }
  return { active, tombstones }
}

function normalizePosixEvidencePath(rawPath: string): string | null {
  const normalizedSlashes = rawPath.trim().replaceAll('\\', '/')
  if (!normalizedSlashes) return null
  const normalized = posix.normalize(normalizedSlashes).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

async function normalizeLookupFilePath(
  rawPath: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const normalizedSlashes = trimmed.replaceAll('\\', '/')
  if (!isAbsolute(trimmed) && !normalizedSlashes.startsWith('/')) {
    return normalizePosixEvidencePath(trimmed)
  }
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return null
  const lexicalRoot = resolve(cwd)
  const lexicalCandidate = resolve(trimmed)
  const lexicalRel = relative(lexicalRoot, lexicalCandidate)
  if (
    lexicalRel &&
    !lexicalRel.startsWith(`..${sep}`) &&
    !lexicalRel.startsWith('../') &&
    !lexicalRel.startsWith('..\\') &&
    lexicalRel !== '..' &&
    !isAbsolute(lexicalRel)
  ) {
    return normalizePosixEvidencePath(lexicalRel.split(sep).join('/'))
  }
  // Handle macOS /var -> /private/var symlink prefixes via canonical realpath comparison.
  try {
    const canonicalRoot = await realpath(lexicalRoot)
    const canonicalCandidate = await realpath(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (
      canonicalRel &&
      !canonicalRel.startsWith(`..${sep}`) &&
      !canonicalRel.startsWith('../') &&
      !canonicalRel.startsWith('..\\') &&
      canonicalRel !== '..' &&
      !isAbsolute(canonicalRel)
    ) {
      return normalizePosixEvidencePath(canonicalRel.split(sep).join('/'))
    }
  } catch {
    return null
  }
  return null
}

/** One main-process owner per directory; each scope shares one serialized document. */
class Memories {
  readonly #directory: string
  #settingsDocument?: Promise<JsonDocument<RecallSettings>>
  readonly #documents = new Map<string, Promise<JsonDocument<MemoryDocument>>>()

  constructor({ directory }: MemoriesOptions) {
    this.#directory = resolve(directory)
  }

  async #settings(): Promise<JsonDocument<RecallSettings>> {
    this.#settingsDocument ??= loadRecallSettings(this.#directory)
    try {
      return await this.#settingsDocument
    } catch (error) {
      this.#settingsDocument = undefined
      throw error
    }
  }

  async manage(request: MemoryRequest, cwd?: string): Promise<MemoryView> {
    const { projectId } = request
    const { scopes } = this.#bind(projectId)
    const settings = await this.#settings()
    const context = this.openContext({ projectId, cwd })
    let preview: MemoryView['preview']
    if (request.action === 'configure') {
      await settings.update(() => MemorySettingsSchema.parse(request.settings))
    } else if (request.action === 'preview') {
      const lines = await context.preferences(request.query)
      preview = MemoryPreviewSchema.parse(
        lines
          ? lines.split('\n').map((line) => MemoryPreviewItemSchema.parse(JSON.parse(line)))
          : []
      )
    } else if (request.action === 'save') {
      const { key, scope, summary, content, category, expectedRevision } = request
      if (!content.trim() || Buffer.byteLength(content) > 4096)
        throw new Error('Enter memory content between 1 byte and 4 KiB.')
      const previous = expectedRevision
        ? (await this.#records(scopes)).find((item) => item.scope === scope && item.key === key)
        : undefined
      if (expectedRevision && !previous)
        throw new Error('This memory was removed. Refresh the list and choose another memory.')
      await context.remember({
        key,
        scope,
        summary,
        content,
        category,
        expectedRevision,
        provenance: { sourceKind: 'user' },
        verificationState: 'unverified',
        evidence: previous?.evidence
      })
    } else if (request.action === 'forget') {
      const { key, scope, expectedRevision } = request
      await context.forget({ key, scope, expectedRevision })
    }
    return { records: await this.#records(scopes), settings: settings.value, preview }
  }

  #bind(projectId?: string | null) {
    if (
      projectId !== undefined &&
      projectId !== null &&
      (!projectId.trim() || projectId.length > 512)
    )
      throw new Error(
        'The memory project identity is invalid. Select a registered project and retry.'
      )
    const user: BoundScope = { scope: 'user', filename: 'user.json' }
    const project: BoundScope | undefined = projectId
      ? {
          scope: 'project',
          projectId,
          filename: `project-${createHash('sha256').update(projectId).digest('hex')}.json`
        }
      : undefined
    const scopes = project ? [project, user] : [user]
    const select = (scope: MemoryScope): BoundScope => {
      if (scope === 'user') return user
      if (!project)
        throw new Error(
          'Project memory is unavailable here. Select a registered project and retry.'
        )
      return project
    }
    return { user, project, scopes, select }
  }

  openContext({ projectId, cwd }: MemoryBinding = {}): MemoryContext {
    const { user, project, scopes, select } = this.#bind(projectId)
    return {
      preferences: async (requestText = '', options) => {
        const settings = (await this.#settings()).value
        if (!settings.automatic) return ''
        const records = await this.#records(settings.project ? scopes : [user])
        const selected = selectRecallRecords(records, requestText)
        const activeCwd = options?.cwd ?? cwd
        const candidates = [
          ...selected.exactTopics,
          ...selected.preferences,
          ...selected.relatedTopics
        ]
        const staleAnnotations = await findStaleMemoryAnnotations(candidates, activeCwd)
        return formatRecallSummaries(selected, staleAnnotations, settings.topics)
      },
      search: async (input, options) => this.#search(input, scopes, select, options?.cwd ?? cwd),
      remember: async (input, signal) => {
        const parsed = MemoryRememberInputSchema.parse(input)
        return this.#mutate(select(parsed.scope), parsed, false, signal)
      },
      forget: async (input, signal) => {
        const parsed = MemoryForgetInputSchema.parse(input)
        return this.#mutate(select(parsed.scope), parsed, true, signal)
      },
      forFilePath: async (filePath, options) => {
        if (!project) return []
        const settings = (await this.#settings()).value
        if (!settings.automatic || !settings.project) return []
        const activeCwd = options?.cwd ?? cwd
        const normalizedTarget = await normalizeLookupFilePath(filePath, activeCwd)
        if (!normalizedTarget) return []
        const projectRecords = await this.#records([project])
        const matching = projectRecords
          .filter((record) =>
            record.evidence?.some(
              (entry) => normalizePosixEvidencePath(entry.filePath) === normalizedTarget
            )
          )
          .sort(
            (left, right) =>
              FILE_LOOKUP_CATEGORY_PRIORITY[left.category] -
                FILE_LOOKUP_CATEGORY_PRIORITY[right.category] ||
              right.updatedAt - left.updatedAt ||
              left.key.localeCompare(right.key, 'en')
          )
          .slice(0, MAX_FILE_PATH_MEMORIES)
        if (!matching.length) return []
        const staleAnnotations = await findStaleMemoryAnnotations(matching, activeCwd)
        return matching.map((record) => applyStaleAnnotation(record, staleAnnotations))
      }
    }
  }

  async #search(
    input: MemorySearchInput,
    scopes: readonly BoundScope[],
    select: (scope: MemoryScope) => BoundScope,
    cwd?: string | null
  ): Promise<MemorySearchResult> {
    const { query, scope, limit = 10 } = MemorySearchInputSchema.parse(input)
    const ranked = rankSearchRecordsDetailed(
      await this.#records(scope ? [select(scope)] : scopes),
      query
    )
    if (ranked.abstained || ranked.records.length === 0) {
      return {
        records: [],
        truncated: false,
        abstained: true,
        unmatchedTerms: ranked.unmatchedTerms
      }
    }
    const staleAnnotations = await findStaleMemoryAnnotations(ranked.records, cwd)
    const result: MemorySearchResult = { records: [], truncated: false }
    // Reserve the longer 'false' flag. An untruncated response must fit too.
    let bytes = Buffer.byteLength(JSON.stringify(result))
    for (const rawRecord of ranked.records) {
      if (result.records.length >= limit) {
        result.truncated = true
        break
      }
      const record = applyStaleAnnotation(rawRecord, staleAnnotations)
      const size = Buffer.byteLength(JSON.stringify(record)) + (result.records.length ? 1 : 0)
      if (bytes + size > MAX_MEMORY_SEARCH_BYTES) {
        result.truncated = true
        continue
      }
      result.records.push(record)
      bytes += size
    }
    return result
  }

  async #records(scopes: readonly BoundScope[]): Promise<MemoryRecord[]> {
    const documents = await Promise.all(scopes.map((scope) => this.#document(scope)))
    return scopes.flatMap((scope, index) =>
      documents[index].value.records
        .filter((record): record is ActiveRecord => !record.deleted)
        .sort(
          (left, right) =>
            right.updatedAt - left.updatedAt || left.key.localeCompare(right.key, 'en')
        )
        .map(({ deleted: _deleted, ...record }) => {
          const scoped = { ...record, scope: scope.scope }
          if (scope.projectId) return { ...scoped, projectId: scope.projectId }
          return scoped
        })
    )
  }

  async #mutate(
    scope: BoundScope,
    input: MemoryRememberInput | MemoryForgetInput,
    deleted: boolean,
    signal?: AbortSignal
  ): Promise<MemoryReceipt> {
    signal?.throwIfAborted()
    const remembered = deleted ? undefined : MemoryRememberInputSchema.parse(input)
    if (remembered) assertSafeMemoryWrite(remembered)
    const document = await this.#document(scope)
    const committed = await document.update((current) => {
      // Check inside the shared queue: an earlier write may have changed this key.
      signal?.throwIfAborted()
      const { active, tombstones } = partitionDocument(current)
      const existingActive = active.find(({ key }) => key === input.key)
      const existingTombstone = tombstones.find(({ key }) => key === input.key)
      const existing = existingActive ?? existingTombstone
      if (!existingActive && !deleted && active.length >= MAX_MEMORY_RECORDS)
        throw new Error(
          `This memory scope has reached its ${MAX_MEMORY_RECORDS}-record active limit. Update or forget an existing key instead.`
        )
      const revision = existing?.revision ?? 0
      if ((input.expectedRevision ?? 0) !== revision || (deleted && Boolean(existingTombstone))) {
        if (existingTombstone)
          throw new Error(
            `Memory "${input.key}" was deleted (current revision ${revision}). Only recreate it when explicitly requested by the user, using expectedRevision ${revision}.`
          )
        throw new Error(
          `Memory "${input.key}" changed (current revision ${revision}). Search again and retry with its revision.`
        )
      }
      if (deleted && !existingActive)
        throw new Error(
          `Memory "${input.key}" was not found in ${scope.scope} memory. Check the key and scope with SearchMemory.`
        )
      if (revision === Number.MAX_SAFE_INTEGER)
        throw new Error('This memory reached its revision limit. Use a new memory key.')
      if (!deleted && remembered && existingTombstone?.rejectedFingerprint) {
        const incomingFingerprint = computeRejectedFingerprint(
          remembered.summary,
          remembered.content
        )
        if (
          existingTombstone.rejectedFingerprint === incomingFingerprint &&
          remembered.verificationState !== 'verified'
        ) {
          throw new Error(
            `Memory "${input.key}" matches a previously forgotten conclusion. Update the summary or content, or pass verificationState: "verified" after verifying it is still valid.`
          )
        }
      }

      const updatedAt = Date.now()
      const nextRevision = revision + 1
      let nextActive = active.filter(({ key }) => key !== input.key)
      let nextTombstones = tombstones.filter(({ key }) => key !== input.key)

      if (deleted || !remembered) {
        const tombstone: MemoryTombstone = {
          key: input.key,
          revision: nextRevision,
          updatedAt,
          deleted: true
        }
        if (existingActive) {
          tombstone.rejectedFingerprint = computeRejectedFingerprint(
            existingActive.summary,
            existingActive.content
          )
        }
        nextTombstones.push(tombstone)
        if (nextTombstones.length > MAX_MEMORY_TOMBSTONES) {
          nextTombstones.sort(
            (left, right) =>
              left.updatedAt - right.updatedAt || left.key.localeCompare(right.key, 'en')
          )
          nextTombstones = nextTombstones.slice(nextTombstones.length - MAX_MEMORY_TOMBSTONES)
        }
      } else {
        const nowIso = new Date(updatedAt).toISOString()
        const createdAt = existingActive?.createdAt ? existingActive.createdAt : nowIso
        const liveRecord: ActiveRecord = {
          key: input.key,
          revision: nextRevision,
          updatedAt,
          deleted: false,
          category: remembered.category,
          summary: remembered.summary,
          content: remembered.content,
          createdAt,
          lastVerifiedAt: nowIso
        }
        if (remembered.evidence?.length) liveRecord.evidence = remembered.evidence
        if (remembered.provenance) liveRecord.provenance = remembered.provenance
        if (remembered.verificationState)
          liveRecord.verificationState = remembered.verificationState
        nextActive = [...nextActive, liveRecord]
      }

      const rawNext: NextMemoryDocument = {
        version: 1,
        records: nextActive
      }
      if (nextTombstones.length > 0) {
        rawNext.tombstones = nextTombstones
      }
      const next = MemoryDocumentSchema.parse(rawNext)
      if (Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_MEMORY_DOCUMENT_BYTES)
        throw new Error(
          'Memory storage exceeds its 2 MiB limit. Shorten existing memories before retrying.'
        )
      return next
    })
    const committedEntry = deleted
      ? committed.tombstones?.find(({ key }) => key === input.key)
      : committed.records.find(({ key }) => key === input.key)
    if (!committedEntry)
      throw new Error('The memory write did not produce a receipt. Search before retrying.')
    return {
      scope: scope.scope,
      key: committedEntry.key,
      revision: committedEntry.revision,
      deleted: committedEntry.deleted
    }
  }

  #document(scope: BoundScope): Promise<JsonDocument<MemoryDocument>> {
    const cached = this.#documents.get(scope.filename)
    if (cached) return cached
    const pending = this.#loadDocument(join(this.#directory, scope.filename))
    this.#documents.set(scope.filename, pending)
    void pending.catch(() => {
      if (this.#documents.get(scope.filename) === pending) this.#documents.delete(scope.filename)
    })
    return pending
  }

  async #loadDocument(filePath: string): Promise<JsonDocument<MemoryDocument>> {
    let value: MemoryDocument
    try {
      const metadata = await stat(filePath)
      if (metadata.size > MAX_MEMORY_DOCUMENT_BYTES)
        throw new Error(
          'Memory storage exceeds its 2 MiB limit. Restore a valid memory document and retry.'
        )
      const text = await readFile(filePath, 'utf8')
      if (Buffer.byteLength(text, 'utf8') > MAX_MEMORY_DOCUMENT_BYTES)
        throw new Error(
          'Memory storage exceeds its 2 MiB limit. Restore a valid memory document and retry.'
        )
      const parsed: unknown = JSON.parse(text)
      value = MemoryDocumentSchema.parse(parsed)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        value = { version: 1, records: [] }
      else
        throw new Error(
          'Cannot load memory storage. Restore a valid memory document or fix directory access, then retry.',
          { cause: error }
        )
    }
    return new JsonDocument(filePath, value, { mode: 0o600 })
  }
}

export { Memories }
