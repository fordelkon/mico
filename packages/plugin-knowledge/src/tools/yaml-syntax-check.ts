import { parseAllDocuments } from 'yaml'

/**
 * Validates single- and multi-document YAML syntax using `yaml`'s `parseAllDocuments`.
 * Returns `null` when all documents parse cleanly, or a newline-joined diagnostic string
 * compatible with `CheckWrittenFileSyntaxOptions['checkYaml']`.
 */
function checkYamlSyntax(content: string): string | null {
  const documents = parseAllDocuments(content)
  const messages = documents
    .flatMap((doc) => doc.errors)
    .map((error) => error.message.trim())
    .filter((message) => message.length > 0)
  return messages.length === 0 ? null : messages.join('\n')
}

export { checkYamlSyntax }
