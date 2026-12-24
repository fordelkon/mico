import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { release, resolveVersion } from './release.mjs'

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'mico-release-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  const remote = join(root, 'origin.git')
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '-b', 'main', cwd])
  git('config', 'user.name', 'Release Test')
  git('config', 'user.email', 'release@example.com')
  git('config', 'commit.gpgSign', 'false')
  git('config', 'tag.gpgSign', 'false')
  git('init', '--quiet', '--bare', remote)
  git('remote', 'add', 'origin', remote)
  const file = join(cwd, 'package.json')
  writeFileSync(file, '{"name":"Mico","version":"1.0.0"}\n')
  git('add', 'package.json')
  git('commit', '-qm', 'Initial version')
  git('push', '--quiet', 'origin', 'main')
  return { cwd, git, remote, file }
}

// Only GitHub is external. Both refs and the tagged manifest come from the pushed repository.
const github =
  (assets) =>
  () =>
  (...args) => {
    switch (args.slice(0, 2).join(' ')) {
      case 'api repos/{owner}/{repo}/actions/workflows/release.yml':
        return 'active'
      case 'run list':
        return JSON.stringify([
          { headBranch: 'v0.0.1-beta.1', databaseId: 41 },
          { headBranch: 'v0.0.1', databaseId: 42, url: 'https://example.com/runs/42' }
        ])
      case 'run watch':
        if (args[2] !== '42') throw new Error('Unexpected run')
        return ''
      case 'release view':
        return JSON.stringify({
          tagName: 'v0.0.1',
          isDraft: false,
          isPrerelease: false,
          url: 'https://example.com/releases/v0.0.1',
          assets: assets.map((name) => ({ name }))
        })
      default:
        throw new Error('Unexpected GitHub command')
    }
  }

describe('Release', () => {
  it.each([
    ['1.2.3', 'patch', '1.2.4'],
    ['1.2.3', 'minor', '1.3.0'],
    ['1.2.3', 'major', '2.0.0'],
    ['1.2.3', 'beta', '1.2.4-beta.1'],
    ['1.2.4-beta.1', 'beta', '1.2.4-beta.2'],
    ['1.2.4-beta.2', 'patch', '1.2.4'],
    ['1.0.0', 'v0.0.1-beta.1', '0.0.1-beta.1']
  ])('user starts at %s when requesting %s then targets %s', (current, request, target) => {
    expect(resolveVersion(current, request)).toBe(target)
  })

  it.each(['01.2.3', '1.0', '1.2.3+build', '0.1.2-beta.01', 'latest'])(
    'user requests %s when choosing a version then sees an error',
    (request) => {
      expect(() => resolveVersion('1.0.0', request)).toThrow(/version/i)
    }
  )

  it('user previews a release when offline then keeps the original checkout', async () => {
    const { cwd, git } = repository()
    const head = git('rev-parse', 'HEAD')
    git('remote', 'remove', 'origin')
    await release(['0.0.1', '--dry-run'], cwd)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('status', '--porcelain')).toBe('')
    expect(git('tag')).toBe('')
  })

  it('user has local edits when releasing then keeps them out of the release', async () => {
    const { cwd, file, git } = repository()
    writeFileSync(file, '{"version":"1.2.3"}')
    await expect(release(['patch'], cwd)).rejects.toThrow(/clean/)
    expect(readFileSync(file, 'utf8')).toBe('{"version":"1.2.3"}')
    expect(git('tag')).toBe('')
  })

  it('user reuses a remote tag when releasing then keeps the original commit', async () => {
    const { cwd, git } = repository()
    const head = git('rev-parse', 'HEAD')
    git('push', '--quiet', 'origin', 'HEAD:refs/tags/v0.0.1')
    await expect(release(['0.0.1'], cwd)).rejects.toThrow(/already exists/)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('status', '--porcelain')).toBe('')
  })

  it('user has unpushed commits when releasing then keeps them local', async () => {
    const { cwd, git } = repository()
    git('commit', '-qm', 'Unpublished work', '--allow-empty')
    await expect(release(['patch'], cwd)).rejects.toThrow(/Sync main/)
    expect(git('tag')).toBe('')
    expect(git('status', '--porcelain')).toBe('')
  })

  it('user checks a release when the ZIP is missing then sees a failure', async () => {
    const { cwd } = repository()
    await expect(release(['0.0.1'], cwd, github(['setup.exe', 'app.dmg']))).rejects.toThrow(
      /Missing .zip/
    )
  })

  it('user publishes when other runs exist then sees the verified release for the new tag', async () => {
    const { cwd, git, remote } = repository()
    await expect(
      release(['0.0.1'], cwd, github(['setup.exe', 'app.dmg', 'app.zip']))
    ).resolves.toBe('https://example.com/releases/v0.0.1')
    const origin = (...args) => git('--git-dir', remote, ...args)
    expect(origin('rev-parse', 'v0.0.1^{commit}')).toBe(origin('rev-parse', 'main'))
    expect(JSON.parse(origin('show', 'v0.0.1:package.json'))).toEqual({
      name: 'Mico',
      version: '0.0.1'
    })
    expect(git('status', '--porcelain')).toBe('')
  })
})
