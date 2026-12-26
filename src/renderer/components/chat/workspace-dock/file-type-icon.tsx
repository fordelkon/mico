import { FileCode2Icon, FileJson2Icon, FileTextIcon, ImageIcon, TerminalIcon } from 'lucide-react'
import type * as React from 'react'

const CODE_EXTENSIONS = new Set([
  'c',
  'cc',
  'cfg',
  'cjs',
  'cpp',
  'cs',
  'css',
  'cts',
  'cxx',
  'ex',
  'exs',
  'go',
  'gql',
  'graphql',
  'h',
  'hpp',
  'htm',
  'html',
  'java',
  'js',
  'jsx',
  'kt',
  'kts',
  'less',
  'lua',
  'mjs',
  'mts',
  'php',
  'prisma',
  'py',
  'rb',
  'rs',
  'sass',
  'scss',
  'sql',
  'svelte',
  'swift',
  'tla',
  'ts',
  'tsx',
  'vue',
  'zig'
])

const DATA_EXTENSIONS = new Set([
  'env',
  'ini',
  'json',
  'json5',
  'jsonc',
  'lock',
  'toml',
  'xml',
  'yaml',
  'yml'
])

const SHELL_EXTENSIONS = new Set(['bash', 'bat', 'cmd', 'fish', 'ps1', 'sh', 'zsh'])

const IMAGE_EXTENSIONS = new Set([
  'avif',
  'bmp',
  'gif',
  'heic',
  'ico',
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp'
])

function FileTypeIcon({
  fileName,
  className = 'size-3.5 shrink-0 text-text-tertiary'
}: {
  readonly fileName: string
  readonly className?: string
}): React.JSX.Element {
  const lower = fileName.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (lower === 'makefile' || lower === 'dockerfile' || lower === '.bashrc' || lower === '.zshrc') {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  const dotIndex = lower.lastIndexOf('.')
  const extension = dotIndex > 0 ? lower.slice(dotIndex + 1) : ''

  if (CODE_EXTENSIONS.has(extension)) {
    return <FileCode2Icon aria-hidden="true" className={className} />
  }
  if (DATA_EXTENSIONS.has(extension)) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (SHELL_EXTENSIONS.has(extension)) {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return <ImageIcon aria-hidden="true" className={className} />
  }
  return <FileTextIcon aria-hidden="true" className={className} />
}

export { FileTypeIcon }
