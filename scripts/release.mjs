import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import semver from 'semver'

const usage = 'Usage: pnpm release <version|patch|minor|major|beta> [--dry-run]'

export function resolveVersion(current, request) {
  const explicit = request.replace(/^v/, '')
  let version = explicit
  if (request === 'beta') version = semver.inc(current, 'prerelease', 'beta', '1')
  if (['patch', 'minor', 'major'].includes(request)) version = semver.inc(current, request)
  // The release workflow accepts canonical versions without build metadata.
  if (!version || semver.valid(version) !== version) {
    throw new Error(`Invalid release version "${request}". ${usage}`)
  }
  return version
}

function github(remote) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      remote
    )
  if (!match) throw new Error('Set a single GitHub HTTPS or SSH push URL for origin.')
  const env = { ...process.env, GH_REPO: match[1] }
  return (...args) => {
    const watch = args[0] === 'run' && args[1] === 'watch'
    return execFileSync('gh', args, {
      env,
      encoding: 'utf8',
      stdio: watch ? 'inherit' : ['ignore', 'pipe', 'inherit']
    })?.trim()
  }
}

async function verifyPublication(gh, tag, sha) {
  for (let attempt = 0; attempt < 24; attempt++) {
    if (attempt) await delay(5000)
    const runs = JSON.parse(
      gh(
        'run',
        'list',
        '--workflow',
        'release.yml',
        '--commit',
        sha,
        '--event',
        'push',
        '--json',
        'headBranch,databaseId,url'
      )
    )
    const run = runs.find((candidate) => candidate.headBranch === tag)
    if (!run) continue
    console.log(`Watching ${run.url}`)
    gh('run', 'watch', String(run.databaseId), '--exit-status', '--interval', '15')
    const result = JSON.parse(
      gh('release', 'view', tag, '--json', 'tagName,isDraft,isPrerelease,assets,url')
    )
    if (result.tagName !== tag || result.isDraft || result.isPrerelease !== tag.includes('-')) {
      throw new Error(`Unexpected publication status for ${tag}. Check ${result.url}.`)
    }
    for (const extension of ['.exe', '.dmg', '.zip']) {
      if (!result.assets.some(({ name }) => name.endsWith(extension))) {
        throw new Error(`Missing ${extension} asset for ${tag}. Check ${result.url}.`)
      }
    }
    return result.url
  }
  throw new Error(
    `No Release run found for ${tag}. Check gh run list --workflow release.yml --commit ${sha}.`
  )
}

export async function release(args, cwd = process.cwd(), connect = github) {
  const dryRun = args.includes('--dry-run')
  const requests = args.filter((arg) => arg !== '--dry-run')
  if (requests.length !== 1) throw new Error(usage)
  const file = join(cwd, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const version = resolveVersion(manifest.version, requests[0])
  const tag = `v${version}`
  console.log(
    `${dryRun ? 'Preview' : 'Release'}: ${manifest.version} -> ${version} (origin/main, ${tag})`
  )
  if (dryRun) return

  const git = (...params) =>
    execFileSync('git', params, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit']
    }).trim()
  if (git('branch', '--show-current') !== 'main' || git('status', '--porcelain')) {
    throw new Error('Switch to main with a clean working tree before releasing.')
  }
  const remote = git('remote', 'get-url', '--push', '--all', 'origin')
  if (remote.includes('\n')) throw new Error('Configure one push URL for origin before releasing.')
  const refs = git('ls-remote', '--refs', remote, 'refs/heads/main', `refs/tags/${tag}`)
  if (git('tag', '--list', tag) || refs.includes(`refs/tags/${tag}`)) {
    throw new Error(
      `Tag ${tag} already exists. Review the existing release or choose a new version.`
    )
  }
  if (!refs.includes(`${git('rev-parse', 'HEAD')}\trefs/heads/main`)) {
    throw new Error('Sync main with origin/main before releasing.')
  }
  const gh = connect(remote)
  if (
    gh('api', 'repos/{owner}/{repo}/actions/workflows/release.yml', '--jq', '.state') !== 'active'
  ) {
    throw new Error('Enable the Release workflow on GitHub before releasing.')
  }

  if (manifest.version !== version) {
    manifest.version = version
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
    git('commit', '-m', `chore(release): prepare ${tag}`, '--', 'package.json')
  }
  const sha = git('rev-parse', 'HEAD')
  git('tag', '-a', tag, '-m', `Release ${tag}`, sha)
  git(
    'push',
    '--atomic',
    '--no-follow-tags',
    'origin',
    `${sha}:refs/heads/main`,
    `refs/tags/${tag}`
  )
  console.log(`Pushed ${tag} at ${sha}. Waiting for GitHub Actions.`)
  return verifyPublication(gh, tag, sha)
}

if (import.meta.main) {
  try {
    const url = await release(process.argv.slice(2))
    if (url) console.log(`Published ${url}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
