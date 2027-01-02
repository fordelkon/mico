import { describe, expect, it } from 'vitest'
import type { SkillMetadata, SkillSnapshot } from '../../knowledge/skills/snapshot'
import { skillDiscovery } from './skill-discovery'

describe('skillDiscovery', () => {
  it('user loads a large skill catalog over 4 KiB when discovering skills, then Ring-1 emits a domain cluster map and BM25 suggests accurately', () => {
    const makeSkill = (overrides: Partial<SkillMetadata> & { name: string }): SkillMetadata => ({
      id: `user-agents:${overrides.name}`,
      name: overrides.name,
      description: overrides.description ?? 'General skill.',
      source: overrides.source ?? 'user-agents',
      baseDirectory: `/skills/${overrides.name}`,
      disableModelInvocation: overrides.disableModelInvocation ?? false,
      userInvocable: true,
      domain: overrides.domain,
      tags: overrides.tags,
      whenNotToUse: overrides.whenNotToUse
    })

    const fillerSkills: SkillMetadata[] = Array.from({ length: 14 }, (_, i) =>
      makeSkill({
        name: `ops-task-${i}`,
        domain: 'ops',
        description: `Operations checklist item ${i}. ${'details '.repeat(55)}`
      })
    )
    const snapshot: SkillSnapshot = {
      skills: [
        ...fillerSkills,
        makeSkill({
          name: 'react-ui-polish',
          domain: 'frontend',
          tags: ['ui', 'ts'],
          description:
            'Polish React UI layouts in TS. Do not use for DB migrations — use db-migrate instead.'
        }),
        makeSkill({
          name: 'db-migrate',
          domain: 'database',
          tags: ['db', 'sql'],
          description: 'Verify DB schema migrations and SQL rollback safety.'
        }),
        makeSkill({
          name: 'zh-audit',
          domain: 'security',
          description: '审计支付接口权限与密钥安全'
        })
      ],
      diagnostics: [],
      load: async () => '',
      loadForUser: async () => '',
      readResource: async () => '',
      readDocument: () => ({ content: '', body: '' }),
      readSkillBody: async () => ''
    }

    const discovery = skillDiscovery(snapshot)
    expect(Buffer.byteLength(discovery.summary, 'utf8')).toBeLessThanOrEqual(4096 + 200)
    expect(discovery.summary).toContain('ops(14):')
    expect(discovery.summary).toContain('frontend(1): react-ui-polish')
    expect(discovery.summary).toContain('database(1): db-migrate')
    expect(discovery.summary).toMatch(/\bUse LoadSkill\b.*\b[Uu]se SearchSkills\b/)

    // 2-char tech token (`db`) + negative trigger prevents `react-ui-polish` from hijacking DB queries.
    const dbSuggestion = discovery.suggest('Need help with DB migrations')
    expect(dbSuggestion).toContain('user-agents:db-migrate')
    expect(dbSuggestion).not.toContain('user-agents:react-ui-polish')

    // 2-char tech tokens (`ui`, `ts`) match frontend skill.
    const uiSuggestion = discovery.suggest('Fix UI spacing in TS')
    expect(uiSuggestion).toContain('user-agents:react-ui-polish')

    // CJK bigram matching works.
    const cjkSuggestion = discovery.suggest('请帮忙审计支付接口权限')
    expect(cjkSuggestion).toContain('user-agents:zh-audit')

    // Abstention injects 0 matches on unrelated prompts.
    expect(discovery.suggest('Compile a quantum Fortran kernel')).toBe('')
  })
})
