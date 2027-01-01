export {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  applyStaleAnnotation,
  buildBannerMap,
  type MemoryEvidenceVerification,
  recordIdentity
} from './annotations'
export { normalizeLookupFilePath, normalizePosixEvidencePath } from './filesystem'
export {
  type EnrichedEvidenceMetadata,
  enrichEvidenceMetadata,
  resolveEvidenceFiles
} from './resolve'
export { verifyMemoryEvidence } from './verify'
