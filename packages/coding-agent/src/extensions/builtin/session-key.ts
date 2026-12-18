const DEFAULT_SESSION_KEY = '__default__'

export function resolveSessionKey(sessionId?: string): string {
  return sessionId && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY
}
