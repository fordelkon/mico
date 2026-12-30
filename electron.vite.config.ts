import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { resolve } from 'path'
import type { Plugin } from 'vite'

const FONT_FACE_BLOCK_RE = /@font-face\s*\{[^}]*\}/g
const FONT_SRC_DECL_RE = /(src\s*:\s*)([^;}]+)/gi
const WOFF2_URL_RE = /\.woff2(?:[?#][^)'"\s]*)?(?:['"]|\s|\)|$)/i
const LEGACY_FONT_URL_RE = /url\([^)]*\.(?:woff|ttf)(?:[?#][^)]*)?\)/i

function splitTopLevelCommas(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: '"' | "'" | null = null
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]
    if (quote) {
      if (ch === '\\') {
        index += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      parts.push(value.slice(start, index))
      start = index + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

function stripLegacyFontFormatsFromCss(css: string): string {
  return css.replace(FONT_FACE_BLOCK_RE, (block) => {
    if (!WOFF2_URL_RE.test(block)) return block
    return block.replace(FONT_SRC_DECL_RE, (match, prefix: string, srcValue: string) => {
      if (!WOFF2_URL_RE.test(srcValue)) return match
      const kept = splitTopLevelCommas(srcValue)
        .map((entry) => entry.trim())
        .filter((entry) => {
          if (!entry) return false
          if (WOFF2_URL_RE.test(entry)) return true
          return !LEGACY_FONT_URL_RE.test(entry)
        })
      if (kept.length === 0) return match
      return `${prefix}${kept.join(', ')}`
    })
  })
}

/**
 * Electron bundles modern Chromium which always supports WOFF2. Strip legacy
 * `.woff` and `.ttf` fallbacks from `@font-face` `src:` rules whenever a
 * `.woff2` source is already present so Vite never emits hundreds of dead font
 * files into `out/renderer/assets/`.
 */
function stripLegacyFontFormatsPlugin(): Plugin {
  return {
    name: 'mico:strip-legacy-font-formats',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?', 1)[0]
      if (!cleanId.endsWith('.css')) return null
      if (!code.includes('@font-face') || !code.includes('.woff2')) return null
      const transformed = stripLegacyFontFormatsFromCss(code)
      if (transformed === code) return null
      return { code: transformed, map: null }
    }
  }
}

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@main': resolve('src/main'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      externalizeDeps: {
        exclude: [
          '@mico/protocol',
          '@mico/ai-providers',
          '@mico/agent-core',
          '@mico/coding-agent',
          '@mico/agent-runtime',
          '@mico/plugin-code-mode',
          '@mico/plugin-context',
          '@mico/plugin-governance',
          '@mico/plugin-knowledge',
          '@mico/plugin-subagents'
        ]
      },
      rollupOptions: {
        input: {
          index: resolve('src/main/main.ts'),
          'code-mode-worker': resolve('packages/plugin-code-mode/src/sandbox/worker-entry.ts')
        }
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: {
        exclude: ['@mico/protocol']
      }
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    build: {
      assetsInlineLimit: 0,
      minify: true,
      cssMinify: 'lightningcss'
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), tailwindcss(), stripLegacyFontFormatsPlugin()]
  }
})
