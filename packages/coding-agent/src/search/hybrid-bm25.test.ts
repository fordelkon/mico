import { describe, expect, it } from 'vitest'

import {
  createHybridBm25Index,
  searchHybridBm25,
  splitNegativeClauses,
  tokenizeDocument
} from './hybrid-bm25'

describe('hybrid-bm25 search engine', () => {
  it('user queries with 2-char technical tokens and camelCase when searching, then exact domains rank cleanly', () => {
    for (const token of [
      'ui',
      'db',
      'ci',
      'cd',
      'go',
      'pr',
      'ts',
      'js',
      'k8s',
      's3',
      'ip',
      'os',
      'ai',
      'ml',
      'qa',
      'sh',
      'py',
      'rb',
      'rs',
      'io'
    ]) {
      expect(searchHybridBm25([], token).unmatchedTerms).toEqual([token])
    }

    const docs = [
      {
        item: 'k8s-deploy',
        id: 'k8s-deploy',
        name: 'deployK8sCluster',
        description: 'Deploy k8s workloads and ci/cd pipelines to s3 storage.'
      },
      {
        item: 'ui-review',
        id: 'ui-review',
        name: 'reviewUiStyles',
        description: 'Inspect ui components in ts and js modules.'
      },
      {
        item: 'db-audit',
        id: 'db-audit',
        name: 'audit_db_migrations',
        description: 'Verify db schema migrations and sql indexes.'
      }
    ]

    const k8sResult = searchHybridBm25(docs, 'how do I deploy k8s ci cd to s3')
    expect(k8sResult.abstained).toBe(false)
    expect(k8sResult.ranked[0]?.id).toBe('k8s-deploy')

    const uiResult = searchHybridBm25(docs, 'ui ts')
    expect(uiResult.abstained).toBe(false)
    expect(uiResult.ranked[0]?.id).toBe('ui-review')

    const dbResult = searchHybridBm25(docs, 'db migrations')
    expect(dbResult.abstained).toBe(false)
    expect(dbResult.ranked[0]?.id).toBe('db-audit')
  })

  it('user queries in Chinese with question stopwords when searching, then Han bigrams match without noise', () => {
    const docs = [
      {
        item: 'db-migrate',
        id: 'db-migrate',
        name: 'db-migrate',
        description: '检查数据库迁移脚本是否安全'
      },
      {
        item: 'css-lint',
        id: 'css-lint',
        name: 'css-lint',
        description: '检查前端样式表与动画性能'
      }
    ]

    const result = searchHybridBm25(docs, '请问如何帮我检查数据库迁移是否安全吗')
    expect(result.abstained).toBe(false)
    expect(result.ranked[0]?.id).toBe('db-migrate')
    expect(result.ranked[0]?.matchedTerms).not.toContain('请问')
    expect(result.ranked[0]?.matchedTerms).toContain('数据')
  })

  it('user types a 1-edit typo on longer tokens when searching, then Damerau-Levenshtein matches the target', () => {
    expect(tokenizeDocument('migrations deployments caching')).toEqual(
      tokenizeDocument('migrate deploying cached')
    )
    expect(tokenizeDocument('getInvoiceStatus')).toEqual(['get', 'invoic', 'status'])

    const docs = [
      {
        item: 'billing',
        id: 'billing',
        name: 'refund_invoice',
        description: 'Process customer invoice refunds and settlement checks.'
      },
      {
        item: 'notes',
        id: 'notes',
        name: 'save_note',
        description: 'Create markdown notes.'
      }
    ]

    const result = searchHybridBm25(docs, 'invocie')
    expect(result.abstained).toBe(false)
    expect(result.ranked[0]?.id).toBe('billing')
  })

  it('user searches across fields when normalization changes length, then proximity counts one space per nonempty field', () => {
    const index = createHybridBm25Index([
      { item: 1, id: 'near', name: 'schema', description: `${'ﬀ'.repeat(16)} rollback` },
      {
        item: 2,
        id: 'far',
        name: 'schema',
        identifiers: ['ﬀ'.repeat(16) + 'x'],
        description: 'rollback'
      }
    ])
    const result = index.search('schema rollback')
    expect(result.ranked.map(({ id, proximityBoosted }) => [id, proximityBoosted])).toEqual([
      ['near', true],
      ['far', false]
    ])
    expect(index.search('schema schema rollback')).toEqual(result)
  })

  it('user searches terms appearing close together when ranking, then 40-char proximity boosts the tighter match', () => {
    const docs = [
      {
        item: 'far',
        id: 'far',
        name: 'doc_far',
        description: `schema ${'placeholder '.repeat(12)}rollback procedure`
      },
      {
        item: 'near',
        id: 'near',
        name: 'doc_near',
        description: `general notes before schema rollback procedure ${'placeholder '.repeat(12)}`
      }
    ]

    const result = searchHybridBm25(docs, 'schema rollback')
    expect(result.abstained).toBe(false)
    expect(result.ranked[0]?.id).toBe('near')
    expect(result.ranked[0]?.proximityBoosted).toBe(true)
    expect(result.ranked[1]?.proximityBoosted).toBe(false)
    expect(result.ranked[0]!.score).toBeGreaterThan(result.ranked[1]!.score)
  })

  it('user queries two distinct spellings mapping to one doc token when ranking, then duplicate matched tokens do not self-boost proximity', () => {
    const docs = [
      {
        item: 'billing',
        id: 'billing',
        name: 'billing',
        description: 'Process customer invoice refunds cleanly.'
      }
    ]

    // Both "invoice" (exact) and "invocie" (1-edit fuzzy) resolve to the same doc token "invoic".
    const result = searchHybridBm25(docs, 'invoice invocie')
    expect(result.abstained).toBe(false)
    expect(result.ranked[0]?.id).toBe('billing')
    expect(result.ranked[0]?.proximityBoosted).toBe(false)
  })

  it('user queries an excluded topic when a doc has negative triggers, then negative penalty suppresses inversion and surfaces hints', () => {
    const split = splitNegativeClauses(
      'Review React web animations. Do not use for Python or database migrations — use db-migrate instead.'
    )
    expect(split.positive).toBe('Review React web animations.')
    expect(split.negative).toContain('database migrations')
    expect(split.siblingHints).toContain('db-migrate')

    const zhSplit = splitNegativeClauses(
      '审查前端动画交互，不适用于后端数据库迁移（请改用 db-audit）。'
    )
    expect(zhSplit.positive).toBe('审查前端动画交互')
    expect(zhSplit.negative).toContain('数据库迁移')
    expect(zhSplit.siblingHints).toContain('db-audit')

    const docs = [
      {
        item: 'frontend',
        id: 'frontend',
        name: 'frontend-review',
        description:
          'Review CSS and React code. Do not use for SQL or database migrations — use db-migrate instead.',
        excludes: ['terraform']
      },
      {
        item: 'db-migrate',
        id: 'db-migrate',
        name: 'db-migrate',
        description: 'Plan and audit SQL database migrations safely.'
      }
    ]

    const sqlQuery = searchHybridBm25(docs, 'SQL database migrations')
    expect(sqlQuery.ranked.map((hit) => hit.id)).toEqual(['db-migrate'])
    expect(sqlQuery.disambiguationHints).toContain('db-migrate')

    const onlyExcluded = searchHybridBm25([docs[0]], 'terraform')
    expect(onlyExcluded.abstained).toBe(true)
    expect(onlyExcluded.ranked).toEqual([])
  })

  it('user searches for absent terms when corpus lacks evidence, then search abstains and reports unmatched terms', () => {
    const docs = [
      {
        item: 'git-commit',
        id: 'git-commit',
        name: 'git-commit',
        description: 'Stage and format conventional git commits.'
      }
    ]

    const missing = searchHybridBm25(docs, 'quantum blockchain compiler')
    expect(missing.abstained).toBe(true)
    expect(missing.corpusMissing).toBe(true)
    expect(missing.ranked).toEqual([])
    expect(missing.unmatchedTerms).toEqual(['quantum', 'blockchain', 'compiler'])

    const emptyCorpus = searchHybridBm25([], 'deploy')
    expect(emptyCorpus.abstained).toBe(true)
    expect(emptyCorpus.corpusMissing).toBe(true)
    expect(emptyCorpus.unmatchedTerms).toEqual(['deploy'])
  })
})
