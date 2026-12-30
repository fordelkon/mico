import { mkdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { clearMacToolsCache, discoverMacTools, macToolPath } from './macos-tools'

afterEach(removeTemporaryPaths)

async function install(root: string, binary: string) {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, binary), 'fixture', { mode: 0o755 })
  return bin
}

describe('macOS tool discovery', () => {
  it('user updates a tool between commands when the inventory is warm, then permissions and executables are checked again', async () => {
    const home = await realpath(await createTemporaryWorkspace('mico-mac-warm-'))
    const cwd = join(home, 'work')
    const version = join(home, '.nvm/versions/node/v24.0.0')
    const bin = await install(version, 'node')
    const env = { HOME: home, PATH: '' }
    const path = async (denied: string[]) =>
      (await macToolPath(env, cwd, [bin], denied)).split(delimiter)
    expect(await path([])).toContain(bin)
    expect(await path([version])).not.toContain(bin)
    expect(await path([join(bin, 'node')])).not.toContain(bin)
    expect((await macToolPath(env, version, [bin])).split(delimiter)).not.toContain(bin)
    await unlink(join(bin, 'node'))
    expect(await path([])).not.toContain(bin)
  })

  it('user has several Node versions when the desktop has a minimal PATH, then the NVM default wins by numeric version', async () => {
    const home = await realpath(await createTemporaryWorkspace('mico-mac-node-'))
    const nvm = join(home, 'Custom NVM')
    const versions = join(nvm, 'versions/node')
    const newer = await install(join(versions, 'v22.1.0'), 'node')
    const selected = await install(join(versions, 'v20.12.0'), 'node')
    const earlier = await install(join(versions, 'v20.9.0'), 'node')
    await mkdir(join(nvm, 'alias'))
    await writeFile(join(nvm, 'alias/default'), '20\n')
    const env = { HOME: home, NVM_DIR: nvm, PATH: '' }
    const tools = await discoverMacTools(env)
    expect(
      tools
        .filter((tool) => tool.name === 'node' && tool.bin.startsWith(home))
        .map((tool) => tool.bin)
    ).toEqual([selected, earlier, newer])
    expect(tools).toContainEqual({ name: 'node', bin: selected, root: dirname(selected) })
    const cwd = join(home, 'work')
    const active = { ...env, PATH: newer }
    expect((await macToolPath(active, cwd)).split(delimiter)[0]).toBe(newer)
    expect((await macToolPath(active, cwd, [earlier])).split(delimiter)[0]).toBe(earlier)
    expect((await discoverMacTools(active, cwd, [earlier]))[0]?.bin).toBe(earlier)
    expect(active.PATH).toBe(newer)
  })

  it('user installs alternate Python and Rust versions when no shell profile runs, then the tools remain discoverable', async () => {
    const home = await realpath(await createTemporaryWorkspace('mico-mac-tools-'))
    const uv = join(home, 'uv python')
    const rustup = join(home, 'Rust')
    const python = await install(join(uv, 'cpython-3.13.2-macos-aarch64-none'), 'python3')
    const older = await install(join(uv, 'cpython-3.9.7-macos-aarch64-none'), 'python3')
    const rust = await install(join(rustup, 'toolchains/stable-aarch64-apple-darwin'), 'rustc')
    const env = { HOME: home, PATH: '', UV_PYTHON_INSTALL_DIR: uv, RUSTUP_HOME: rustup }
    const tools = await discoverMacTools(env)
    expect(tools).toContainEqual({ name: 'rust', bin: rust, root: dirname(rust) })
    expect(
      tools
        .filter((tool) => tool.name === 'python' && tool.bin.startsWith(home))
        .map((tool) => tool.bin)
    ).toEqual([python, older])
  })

  it('user has a system-only PATH when launching Mico, then pyenv wins over the Apple launcher', async () => {
    const home = await realpath(await createTemporaryWorkspace('mico-mac-pyenv-'))
    const python = await install(join(home, '.pyenv/versions/3.12.1'), 'python3')
    const env = { HOME: home, PATH: ['/usr/bin', '/bin'].join(delimiter) }
    const path = (await macToolPath(env, join(home, 'work'), [python])).split(delimiter)
    expect(path[0]).toBe(python)
    const tools = await discoverMacTools(env)
    expect(tools.some((tool) => tool.name === 'python' && tool.bin === '/usr/bin')).toBe(false)
    expect(tools).toContainEqual({ name: 'python', root: dirname(python), bin: python })
  })

  it('user opens a project when PATH or a tool symlink points inside it, then it cannot supply an executable', async () => {
    const home = await realpath(await createTemporaryWorkspace('mico-mac-path-'))
    const cwd = join(home, 'project')
    const injected = await install(cwd, 'git')
    const valid = await install(join(home, 'developer'), 'go')
    const alias = join(home, 'alias')
    await symlink(injected, alias, 'junction')
    const unknown = join(home, 'unlisted')
    await install(unknown, 'node')
    const env = {
      HOME: home,
      PATH: ['', '.', 'relative', injected, alias, valid, valid].join(delimiter)
    }
    const path = (await macToolPath(env, cwd, [join(unknown, 'bin'), alias])).split(delimiter)
    expect(path[0]).toBe(valid)
    expect(path.filter((item) => item === valid)).toHaveLength(1)
    for (const unsafe of ['', '.', 'relative', injected, alias, join(unknown, 'bin')]) {
      expect(path).not.toContain(unsafe)
    }
    const tools = await discoverMacTools(env, cwd)
    expect(tools).toContainEqual({ name: 'go', root: dirname(valid), bin: valid })
    expect(tools.some((tool) => tool.bin === alias || tool.bin === injected)).toBe(false)
  })

  it('user resolves macToolPath when tools change, then warm cache refreshes on updates', async () => {
    clearMacToolsCache()
    const home = await realpath(await createTemporaryWorkspace('mico-mac-cache-'))
    const cwd = await realpath(await createTemporaryWorkspace('mico-mac-cache-cwd-'))
    const goBin = join(home, 'go/bin')
    await mkdir(goBin, { recursive: true })
    const env = { HOME: home, PATH: '/usr/bin:/bin' }

    const initial = (await macToolPath(env, cwd, undefined, [], true)).split(delimiter)
    expect(initial).not.toContain(goBin)
    // Warm cache hit returns identical result.
    expect((await macToolPath(env, cwd, undefined, [], true)).split(delimiter)).toEqual(initial)

    // Installing `go` inside watched `~/go/bin` mutates directory stamp and invalidates cache immediately.
    await writeFile(join(goBin, 'go'), 'fixture', { mode: 0o755 })
    const afterInstall = (await macToolPath(env, cwd, undefined, [], true)).split(delimiter)
    expect(afterInstall).toContain(goBin)

    // Explicit `discoverMacTools` forces a refresh and reflects current executable state.
    await unlink(join(goBin, 'go'))
    const refreshed = await discoverMacTools(env, cwd)
    expect(refreshed.some((tool) => tool.bin === goBin)).toBe(false)
  })
})
