/**
 * Root `@mico/protocol` entrypoint — strictly ZERO runtime `zod` imports.
 * Safe for Electron preload, renderer, browser, and Node consumers.
 * Import runtime Zod schemas from `@mico/protocol/schemas`.
 */
export * from './attributed-context'
export * from './context-budget'
export * from './ipc-result'
export * from './knowledge-safety'
export * from './line-diff'
export * from './reasoning'
export * from './text-truncation'
export * from './tool-capabilities'
export * from './tool-presentation'
export * from './types'
export * from './verification-patterns'
