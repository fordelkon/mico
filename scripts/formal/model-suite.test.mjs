import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { collectModels } from './model-suite.mjs'

it.each([
  ['Queue.cfg', 'Orphan TLA+ configuration'],
  ['Queue.tla', 'Missing TLA+ configuration']
])(
  'user leaves %s alone when moving a model, then verification rejects the incomplete pair',
  (file, reason) => {
    const root = mkdtempSync(join(tmpdir(), 'mico-model-suite-'))
    try {
      const models = join(root, 'models')
      mkdirSync(models)
      writeFileSync(join(root, 'unrelated.cfg'), '')
      writeFileSync(join(models, file), '')
      expect(() => collectModels(root)).toThrow(reason)
      writeFileSync(join(models, file === 'Queue.cfg' ? 'Queue.tla' : 'Queue.cfg'), '')
      expect(collectModels(root)).toEqual([join(models, 'Queue.tla')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
