import { randomUUID } from 'node:crypto'

import {
  TERMINAL_SCROLLBACK_MAX_CHARS,
  type TerminalAttachResponse,
  type TerminalEvent,
  type TerminalSessionSummary
} from '@shared/ipc/schemas/terminal'

import { createDefaultTerminalProcess } from './pty-session'
import {
  appendScrollback,
  buildTerminalEnv,
  clampDimension,
  toSummary,
  validateWorkingDirectory
} from './shell-env'
import {
  type CreateTerminalSessionInput,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MAX_TERMINALS_PER_PROJECT,
  MAX_TOTAL_TERMINALS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  OUTPUT_FLUSH_INTERVAL_MS,
  OUTPUT_FLUSH_MAX_CHARS,
  type TerminalEventListener,
  type TerminalProcessFactory,
  type TerminalProcessHandle,
  type TerminalSessionRecord,
  type WorkspaceTerminalManagerOptions
} from './types'

/**
 * Manages workspace-scoped interactive PTY terminal sessions with bounded
 * scrollback replay, 16 ms / 16 KiB output batching, and deterministic teardown.
 */
class WorkspaceTerminalManager {
  private readonly sessions = new Map<string, TerminalSessionRecord>()
  private readonly listeners = new Set<TerminalEventListener>()
  private readonly processFactory: TerminalProcessFactory
  private readonly platform: NodeJS.Platform
  private readonly sourceEnv: NodeJS.ProcessEnv
  private readonly shell: string | undefined
  private readonly now: () => number
  private readonly createId: () => string
  private readonly flushIntervalMs: number
  private readonly flushMaxChars: number
  private readonly maxScrollbackChars: number
  private readonly maxPerProject: number
  private readonly maxTotal: number
  private disposed = false

  constructor(options: WorkspaceTerminalManagerOptions = {}) {
    this.processFactory = options.processFactory ?? createDefaultTerminalProcess
    this.platform = options.platform ?? process.platform
    this.sourceEnv = options.env ?? process.env
    this.shell = options.shell
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
    this.flushIntervalMs = options.flushIntervalMs ?? OUTPUT_FLUSH_INTERVAL_MS
    this.flushMaxChars = options.flushMaxChars ?? OUTPUT_FLUSH_MAX_CHARS
    this.maxScrollbackChars = options.maxScrollbackChars ?? TERMINAL_SCROLLBACK_MAX_CHARS
    this.maxPerProject = options.maxPerProject ?? MAX_TERMINALS_PER_PROJECT
    this.maxTotal = options.maxTotal ?? MAX_TOTAL_TERMINALS
  }

  list(projectId: string): readonly TerminalSessionSummary[] {
    const summaries: TerminalSessionSummary[] = []
    for (const record of this.sessions.values()) {
      if (record.projectId === projectId) {
        summaries.push(toSummary(record))
      }
    }
    return summaries
  }

  create(input: CreateTerminalSessionInput): TerminalAttachResponse {
    this.assertActive()
    validateWorkingDirectory(input.cwd, this.platform)

    let projectCount = 0
    for (const existing of this.sessions.values()) {
      if (existing.projectId === input.projectId) {
        projectCount += 1
      }
    }
    if (projectCount >= this.maxPerProject) {
      throw new Error(`Maximum of ${this.maxPerProject} terminals reached for this workspace.`)
    }
    if (this.sessions.size >= this.maxTotal) {
      throw new Error(`Maximum of ${this.maxTotal} active terminals reached.`)
    }

    const id = this.createId()
    const cols = clampDimension(
      input.cols,
      DEFAULT_TERMINAL_COLS,
      MIN_TERMINAL_COLS,
      MAX_TERMINAL_COLS
    )
    const rows = clampDimension(
      input.rows,
      DEFAULT_TERMINAL_ROWS,
      MIN_TERMINAL_ROWS,
      MAX_TERMINAL_ROWS
    )
    const trimmedName = input.name?.trim()
    const name =
      trimmedName && trimmedName.length > 0 ? trimmedName : this.nextAutoName(input.projectId)

    const proc = this.spawnProcess(input.cwd, cols, rows)
    const record: TerminalSessionRecord = {
      id,
      projectId: input.projectId,
      cwd: input.cwd,
      name,
      createdAt: this.now(),
      cols,
      rows,
      status: 'connected',
      exitCode: null,
      scrollback: '',
      pendingOutput: '',
      flushTimer: null,
      process: proc,
      unsubscribeData: () => undefined,
      unsubscribeExit: () => undefined,
      generation: 1
    }

    this.sessions.set(id, record)
    this.bindProcess(record, proc, record.generation)

    return {
      session: toSummary(record),
      scrollback: record.scrollback
    }
  }

  attach(sessionId: string): TerminalAttachResponse {
    const record = this.requireSession(sessionId)
    this.flushPendingOutput(record)
    return {
      session: toSummary(record),
      scrollback: record.scrollback
    }
  }

  write(sessionId: string, data: string): void {
    const record = this.requireSession(sessionId)
    if (record.status !== 'connected' || data.length === 0) return
    record.process.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const record = this.requireSession(sessionId)
    const clampedCols = clampDimension(cols, record.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)
    const clampedRows = clampDimension(rows, record.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS)
    record.cols = clampedCols
    record.rows = clampedRows
    if (record.status === 'connected') {
      record.process.resize(clampedCols, clampedRows)
    }
  }

  kill(sessionId: string): void {
    const record = this.sessions.get(sessionId)
    if (!record) return
    this.sessions.delete(sessionId)
    this.teardownRecordProcess(record)
  }

  restart(sessionId: string): TerminalAttachResponse {
    this.assertActive()
    const record = this.requireSession(sessionId)
    validateWorkingDirectory(record.cwd, this.platform)

    this.teardownRecordProcess(record)
    record.scrollback = ''
    record.status = 'exited'
    record.exitCode = null

    const nextGeneration = record.generation
    const nextProcess = this.spawnProcess(record.cwd, record.cols, record.rows)
    record.process = nextProcess
    record.status = 'connected'
    record.exitCode = null
    this.bindProcess(record, nextProcess, nextGeneration)

    return {
      session: toSummary(record),
      scrollback: ''
    }
  }

  subscribe(listener: TerminalEventListener): () => void {
    if (this.disposed) {
      return () => undefined
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const activeRecords = [...this.sessions.values()]
    this.sessions.clear()
    this.listeners.clear()
    for (const record of activeRecords) {
      try {
        this.teardownRecordProcess(record)
      } catch (error) {
        console.error('Failed to dispose workspace terminal session cleanly.', error)
      }
    }
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error('Terminal manager has been disposed.')
    }
  }

  private requireSession(sessionId: string): TerminalSessionRecord {
    const record = this.sessions.get(sessionId)
    if (!record) {
      throw new Error('Terminal session not found.')
    }
    return record
  }

  private nextAutoName(projectId: string): string {
    const existingNames = new Set<string>()
    for (const record of this.sessions.values()) {
      if (record.projectId === projectId) {
        existingNames.add(record.name)
      }
    }
    let index = 1
    while (existingNames.has(`Terminal ${index}`)) {
      index += 1
    }
    return `Terminal ${index}`
  }

  private spawnProcess(cwd: string, cols: number, rows: number): TerminalProcessHandle {
    return this.processFactory({
      cwd,
      cols,
      rows,
      env: buildTerminalEnv(this.sourceEnv),
      platform: this.platform,
      shell: this.shell
    })
  }

  private bindProcess(
    record: TerminalSessionRecord,
    proc: TerminalProcessHandle,
    generation: number
  ): void {
    record.unsubscribeData = proc.onData((chunk) => {
      if (
        this.disposed ||
        this.sessions.get(record.id) !== record ||
        record.generation !== generation
      ) {
        return
      }
      this.enqueueOutput(record, chunk)
    })

    record.unsubscribeExit = proc.onExit((exitCode) => {
      if (
        this.disposed ||
        this.sessions.get(record.id) !== record ||
        record.generation !== generation
      ) {
        return
      }
      this.flushPendingOutput(record)
      record.status = 'exited'
      record.exitCode = exitCode
      this.emit({
        type: 'exit',
        sessionId: record.id,
        exitCode
      })
    })
  }

  private teardownRecordProcess(record: TerminalSessionRecord): void {
    record.generation += 1
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer)
      record.flushTimer = null
    }
    record.pendingOutput = ''
    record.unsubscribeData()
    record.unsubscribeExit()
    record.unsubscribeData = () => undefined
    record.unsubscribeExit = () => undefined
    record.process.kill()
  }

  private enqueueOutput(record: TerminalSessionRecord, chunk: string): void {
    if (chunk.length === 0) return
    record.scrollback = appendScrollback(record.scrollback, chunk, this.maxScrollbackChars)
    record.pendingOutput += chunk
    if (record.pendingOutput.length >= this.flushMaxChars) {
      this.flushPendingOutput(record)
      return
    }
    if (record.flushTimer === null) {
      record.flushTimer = setTimeout(() => {
        record.flushTimer = null
        this.flushPendingOutput(record)
      }, this.flushIntervalMs)
    }
  }

  private flushPendingOutput(record: TerminalSessionRecord): void {
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer)
      record.flushTimer = null
    }
    if (record.pendingOutput.length === 0) return
    const data = record.pendingOutput
    record.pendingOutput = ''
    this.emit({
      type: 'data',
      sessionId: record.id,
      data
    })
  }

  private emit(event: TerminalEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event)
      } catch (error) {
        console.error('Terminal event listener threw an error.', error)
      }
    }
  }
}

export { WorkspaceTerminalManager }
