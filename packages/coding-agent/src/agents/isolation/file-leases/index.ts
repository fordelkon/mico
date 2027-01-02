export {
  type CompiledLeasePattern,
  compileLeasePattern,
  isGitMetadataPath,
  leasePatternsOverlap,
  matchesAnyCompiledLeasePattern,
  matchesAnyLeasePattern,
  matchesCompiledLease,
  normalizeWorkspaceRelativePath,
  PROTECTED_GIT_METADATA_SEGMENTS
} from './patterns'
export {
  createFileLeaseInterceptor,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  FileLeaseConflictError,
  type FileLeaseInterceptorOptions,
  FileLeaseRegistry
} from './registry'
