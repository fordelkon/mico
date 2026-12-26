import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import type { TerminalSessionSummary } from '@shared/ipc/schemas/terminal'

import { sanitizeExternalAppEnv } from '../external-apps'
import type { TerminalSessionRecord } from './types'

function clampDimension(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function isAbsoluteForPlatform(platform: NodeJS.Platform, candidate: string): boolean {
  return platform === 'win32' ? win32Path.isAbsolute(candidate) : posixPath.isAbsolute(candidate)
}

function validateWorkingDirectory(cwd: string, platform: NodeJS.Platform): void {
  if (cwd.length === 0 || cwd.includes('\0') || !isAbsoluteForPlatform(platform, cwd)) {
    throw new Error('Terminal working directory must be a valid absolute path.')
  }
}

function resolveCanonicalDirectory(cwd: string): string {
  let canonical: string
  try {
    canonical = realpathSync(cwd)
  } catch {
    throw new Error('Terminal working directory does not exist.')
  }
  const info = statSync(canonical)
  if (!info.isDirectory()) {
    throw new Error('Terminal working directory is not a directory.')
  }
  return canonical
}

function buildTerminalEnv(sourceEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized = sanitizeExternalAppEnv(sourceEnv)
  const lang = sanitized.LANG?.trim()
  return {
    ...sanitized,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: lang && lang.length > 0 ? lang : 'en_US.UTF-8'
  }
}

function isExecutableFile(candidatePath: string): boolean {
  try {
    accessSync(candidatePath, constants.X_OK)
    return statSync(candidatePath).isFile()
  } catch {
    return false
  }
}

function resolveDefaultPosixShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const configured = env.SHELL?.trim()
  if (configured && configured.length > 0 && isExecutableFile(configured)) {
    return configured
  }
  if (platform === 'darwin' && isExecutableFile('/bin/zsh')) {
    return '/bin/zsh'
  }
  if (isExecutableFile('/bin/bash')) {
    return '/bin/bash'
  }
  return '/bin/sh'
}

function resolvePosixShellArgs(shellPath: string): readonly string[] {
  const base = posixPath.basename(shellPath).toLowerCase()
  if (base === 'zsh' || base === 'bash' || base === 'fish') {
    return ['-l']
  }
  return ['-i']
}

function appendScrollback(current: string, chunk: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (chunk.length >= maxChars) {
    return chunk.slice(chunk.length - maxChars)
  }
  const combined = current + chunk
  if (combined.length <= maxChars) {
    return combined
  }
  return combined.slice(combined.length - maxChars)
}

function toSummary(record: TerminalSessionRecord): TerminalSessionSummary {
  return {
    id: record.id,
    projectId: record.projectId,
    name: record.name,
    status: record.status,
    exitCode: record.exitCode,
    createdAt: record.createdAt
  }
}

export {
  appendScrollback,
  buildTerminalEnv,
  clampDimension,
  resolveCanonicalDirectory,
  resolveDefaultPosixShell,
  resolvePosixShellArgs,
  toSummary,
  validateWorkingDirectory
}
