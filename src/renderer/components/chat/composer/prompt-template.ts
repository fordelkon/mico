import type { PromptTemplate } from '@shared/ipc/schemas/workspace-settings'

function visiblePrompts(prompts: PromptTemplate[], projectId?: string) {
  const choices = new Map<string, PromptTemplate>()
  for (const prompt of prompts) {
    if (prompt.projectId === projectId || (!prompt.projectId && !choices.has(prompt.name))) {
      choices.set(prompt.name, prompt)
    }
  }
  return [...choices.values()]
}

const placeholder = /\{\{([a-zA-Z][a-zA-Z0-9_-]{0,39})\}\}/g

function promptVariables(content: string) {
  return [...new Set(Array.from(content.matchAll(placeholder), (match) => match[1]))]
}

function expandPrompt(content: string, values: ReadonlyMap<string, string>) {
  return content.replace(placeholder, (token, name: string) => values.get(name) ?? token)
}

export { visiblePrompts, promptVariables, expandPrompt }
