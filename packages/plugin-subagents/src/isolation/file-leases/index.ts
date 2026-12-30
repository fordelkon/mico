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
  FileLeaseConflictError,
  FileLeaseRegistry,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  type FileLeaseInterceptorOptions
} from './registry'
