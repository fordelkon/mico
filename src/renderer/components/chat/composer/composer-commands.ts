const localCommands = [
  {
    kind: 'command',
    id: 'compact',
    name: 'compact',
    token: '/compact',
    label: 'Compact context',
    description: 'Summarize this conversation to free context space.'
  },
  {
    kind: 'command',
    id: 'context',
    name: 'context',
    token: '/context',
    label: 'Context usage',
    description: 'Inspect token usage and the available context window.'
  }
] as const

type LocalCommandDraft = {
  token: (typeof localCommands)[number]['token']
  start: number
  end: number
  arguments: string
}

/** Recognize the local command independently of menu queries and catalog readiness. */
function readLocalCommand(draft: string): LocalCommandDraft | null {
  const trimmed = draft.trim()
  if (!trimmed.startsWith('/')) return null
  const name = trimmed.split(/\s/, 1)[0]
  const command = localCommands.find(({ token }) => token === name)
  if (!command) return null
  const start = draft.length - draft.trimStart().length
  return {
    token: command.token,
    start,
    end: start + command.token.length,
    arguments: trimmed.slice(command.token.length).trimStart()
  }
}

export { localCommands, readLocalCommand, type LocalCommandDraft }
