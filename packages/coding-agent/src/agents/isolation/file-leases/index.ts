export {
  isGitMetadataPath,
  matchesAnyLeasePattern,
  normalizeWorkspaceRelativePath
} from './patterns'
export {
  FileLeaseConflictError,
  FileLeaseRegistry,
  createFileLeaseInterceptor,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  type FileLeaseInterceptorOptions
} from './registry'
