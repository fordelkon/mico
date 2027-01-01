import { mkdir, realpath, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import { clearMxcToolsCache, resolveMxcTools } from './windows'

afterEach(removeTemporaryPaths)

async function install(root: string, executable: string) {
  const target = join(root, executable)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, '')
}

const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const target = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'

async function installRust(root: string) {
  await install(root, 'bin/cargo.exe')
  await install(root, 'bin/rustc.exe')
  await mkdir(join(root, 'lib/rustlib', target, 'lib'), { recursive: true })
}

describe('MXC tool discovery', () => {
  it('user switches Node when NVM has multiple versions, then only the chosen version is mounted', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-nvm-'))
    const nvm = join(root, 'NVM')
    const active = join(nvm, 'v24.19.0')
    const newer = join(nvm, 'v26.15.1')
    const link = join(root, 'nodejs')
    const hidden = join(nvm, 'v28.0.0')
    const outside = join(root, 'private')
    for (const version of [active, newer, hidden, outside]) await install(version, 'node.exe')
    await symlink(active, link, 'junction')
    await symlink(outside, join(nvm, 'v30.0.0'), 'junction')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: { USERPROFILE: join(root, 'home'), NVM_HOME: nvm, PATH: link }
    }
    const tools = await resolveMxcTools([hidden], host, [], true)
    expect(tools.installations.filter((tool) => tool.name === 'node')).toEqual([
      { name: 'node', root: active, bin: active },
      { name: 'node', root: newer, bin: newer }
    ])
    expect(tools.paths).toContain(active)
    expect(tools.paths).not.toContain(newer)
    expect(tools.readonlyPaths).not.toContain(newer)
    expect(tools.readonlyPaths).not.toContain(nvm)
    const pinned = await resolveMxcTools([], host, [newer])
    expect(pinned.paths).toContain(newer)
    expect(pinned.readonlyPaths).not.toContain(active)
    await unlink(link)
    await symlink(newer, link, 'junction')
    const switched = await resolveMxcTools([hidden], host)
    expect(switched.paths).toContain(newer)
    expect(switched.readonlyPaths).not.toContain(active)
    await unlink(join(newer, 'node.exe'))
    const removed = await resolveMxcTools([hidden, active], host, [newer])
    expect(removed.installations.filter((tool) => tool.name === 'node')).toEqual([])
  })

  it('user installs multiple compilers when using uv and rustup, then discovery honors active versions and skips proxies', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-versions-'))
    const uv = join(root, 'uv')
    const rustup = join(root, 'rustup')
    const stable = join(rustup, 'toolchains', 'stable-' + target)
    const nightly = join(rustup, 'toolchains', 'nightly-2026-01-02-' + target)
    const python = join(uv, 'cpython-3.12.14-windows-x86_64-none')
    const newer = join(uv, 'cpython-3.13.1-windows-x86_64-none')
    await installRust(stable)
    await installRust(nightly)
    await install(python, 'python.exe')
    await install(newer, 'python.exe')
    await symlink(python, join(uv, 'cpython-3.12-windows-x86_64-none'), 'junction')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: {
        USERPROFILE: join(root, 'home'),
        UV_PYTHON_INSTALL_DIR: uv,
        RUSTUP_HOME: rustup,
        RUSTUP_TOOLCHAIN: 'nightly-2026-01-02',
        PATH: python
      }
    }
    const tools = await resolveMxcTools([], host, [], true)
    expect(tools.installations.filter((t) => t.name === 'python').map((t) => t.root)).toEqual([
      python,
      newer
    ])
    expect(tools.installations.filter((t) => t.name === 'rust').map((t) => t.root)).toEqual([
      nightly,
      stable
    ])
    expect(tools.paths).toContain(join(nightly, 'bin'))
    expect(tools.readonlyPaths).not.toContain(stable)
    expect(tools.readonlyPaths).not.toContain(newer)
    const runtime = await resolveMxcTools([], host)
    expect(runtime.readonlyPaths).toEqual(tools.readonlyPaths)
  })

  it('user customizes PATH when multiple tools are installed, then only dedicated installations are authorized', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-path-'))
    const git = join(root, 'Git')
    const go = join(root, 'go1.25.0')
    const jdk = join(root, 'jdk-25')
    const shims = join(root, 'private')
    await install(git, 'cmd/git.exe')
    await install(go, 'bin/go.exe')
    await install(jdk, 'bin/java.exe')
    await install(shims, 'bin/java.exe')
    await install(shims, 'node.exe')
    await install(shims, 'python.exe')
    const tools = await resolveMxcTools([], {
      execPath: join(root, 'Mico.exe'),
      env: {
        USERPROFILE: join(root, 'home'),
        PATH: [shims, join(shims, 'bin'), join(git, 'cmd'), join(go, 'bin'), join(jdk, 'bin')].join(
          ';'
        )
      }
    })
    expect(tools.env).toMatchObject({ JAVA_HOME: jdk, GOROOT: go })
    expect(tools.paths).toContain(join(git, 'cmd'))
    expect(tools.readonlyPaths).not.toContain(shims)
  })

  it('user has rustup when building offline, then Cargo gets the linker and SDK', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-rust-'))
    const home = join(root, 'home')
    const programs = join(root, 'Program Files')
    const rust = join(home, '.rustup', 'toolchains', 'stable-' + target)
    const vc = join(programs, 'Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.44')
    const sdk = join(programs, 'Windows Kits/10/Lib/10.0.26100.0')
    const shims = join(home, '.cargo', 'bin')
    const linker = join(vc, 'bin', 'Host' + arch, arch)
    await install(shims, 'cargo.exe')
    await installRust(rust)
    await install(linker, 'link.exe')
    await install(sdk, join('um', arch, 'kernel32.lib'))
    const { paths, readonlyPaths, env } = await resolveMxcTools([], {
      execPath: join(root, 'Mico.exe'),
      env: { USERPROFILE: home, ProgramFiles: programs, PATH: shims }
    })
    expect(paths).toContain(join(rust, 'bin'))
    expect(paths).toContain(linker)
    expect(paths).not.toContain(shims)
    expect(env.LIB).toBe(
      [join(vc, 'lib', arch), join(sdk, 'um', arch), join(sdk, 'ucrt', arch)].join(';')
    )
    expect([...readonlyPaths]).toEqual(expect.arrayContaining([rust, vc, sdk]))
    expect(readonlyPaths).not.toContain(home)
    expect(readonlyPaths).not.toContain(join(home, '.cargo'))
  })

  it('user moves rustup when installing Rust, then settings take precedence without exposing Cargo credentials', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-rust-custom-'))
    const rustup = join(root, 'Rust Tools')
    const rust = join(rustup, 'toolchains', 'stable-' + target)
    const selected = join(root, 'selected')
    const shims = join(root, 'cargo-home')
    await installRust(rust)
    await installRust(selected)
    await install(shims, 'bin/cargo.exe')
    await install(shims, 'bin/rustc.exe')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: { USERPROFILE: join(root, 'home'), RUSTUP_HOME: rustup, CARGO_HOME: shims }
    }
    const automatic = await resolveMxcTools([], host)
    expect(automatic.paths).toContain(join(rust, 'bin'))
    expect(automatic.readonlyPaths).not.toContain(rustup)
    expect(automatic.env).not.toHaveProperty('CARGO_HOME')
    const manual = await resolveMxcTools(
      [],
      { ...host, env: { USERPROFILE: host.env.USERPROFILE } },
      [rustup]
    )
    expect(manual.paths).toContain(join(rust, 'bin'))
    expect(manual.readonlyPaths).not.toContain(rustup)
    const configured = await resolveMxcTools([], host, [shims, selected])
    expect(configured.paths).toContain(join(selected, 'bin'))
    expect(configured.readonlyPaths).not.toContain(rust)
    expect(configured.readonlyPaths).not.toContain(shims)
    const blocked = await resolveMxcTools([selected, rustup], host, [selected, rustup])
    expect(blocked.readonlyPaths).not.toContain(selected)
    expect(blocked.readonlyPaths).not.toContain(rust)
  })

  it('user configures tools when installs are outside Program Files, then only recognized roots get read access', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-custom-'))
    const git = join(root, 'git')
    const go = join(root, 'go')
    const java = join(root, 'jdk')
    const unknown = join(root, 'unknown')
    await install(git, 'cmd/git.exe')
    await install(go, 'bin/go.exe')
    await install(java, 'bin/java.exe')
    await install(unknown, 'custom.exe')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: { USERPROFILE: join(root, 'home'), JAVA_HOME: java, GOROOT: go, PATH: unknown }
    }
    const tools = await resolveMxcTools([], host, [git, unknown])
    expect(tools.env).toMatchObject({ JAVA_HOME: java, GOROOT: go })
    expect(tools.paths).toContain(join(git, 'cmd'))
    expect(tools.readonlyPaths).not.toContain(unknown)
    expect(tools.readonlyPaths).not.toContain(root)
    const blocked = await resolveMxcTools([root], host, [git])
    expect(blocked.env).not.toHaveProperty('JAVA_HOME')
    expect(blocked.paths).not.toContain(join(git, 'cmd'))
  })

  it('user has custom paths when tools resolve, then redirects and denies stay blocked', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-layout-'))
    const home = join(root, 'home')
    const programs = join(root, 'Programs')
    const python = join(home, 'uv/python/cpython-3.12.14-windows-x86_64-none')
    const node = join(root, 'tools/nodejs')
    const go = join(programs, 'Go')
    const privateTools = join(home, 'private')
    await install(python, 'python.exe')
    await install(node, 'node.exe')
    await install(go, 'bin/go.exe')
    await install(privateTools, 'cmd/git.exe')
    await symlink(privateTools, join(programs, 'Git'), 'junction')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: {
        USERPROFILE: home,
        APPDATA: home,
        ProgramFiles: programs,
        PATH: [privateTools, node].join(';'),
        API_TOKEN: 'hidden'
      }
    }
    const tools = await resolveMxcTools([], host, [join(programs, 'Git'), home])
    expect(tools.paths).toContain(node)
    expect(tools.paths).toContain(python)
    expect(tools.paths).toContain(join(go, 'bin'))
    expect(tools.env).not.toHaveProperty('API_TOKEN')
    expect(tools.readonlyPaths).not.toContain(privateTools)
    expect(tools.readonlyPaths).not.toContain(join(programs, 'Git'))
    expect(tools.readonlyPaths).not.toContain(programs)
    const blocked = await resolveMxcTools([programs, home, dirname(node)], host)
    expect(blocked.paths).not.toContain(node)
    expect(blocked.readonlyPaths).not.toContain(python)
    expect(blocked.readonlyPaths).not.toContain(go)
  })

  it('user resolves MXC tools when binaries change, then warm cache refreshes cleanly', async () => {
    clearMxcToolsCache()
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-cache-'))
    const home = join(root, 'home')
    const go = join(root, 'go')
    await install(go, 'bin/go.exe')
    const host = {
      execPath: join(root, 'Mico.exe'),
      env: { USERPROFILE: home, GOROOT: go, PATH: join(go, 'bin') }
    }

    const first = await resolveMxcTools([], host)
    expect(first.paths).toContain(join(go, 'bin'))
    // Callers can edit their own snapshot without corrupting the cached installation.
    first.paths.clear()
    first.readonlyPaths.clear()
    first.env.GOROOT = 'mutated'
    for (const tool of first.installations) tool.bin = 'mutated'

    const second = await resolveMxcTools([], host)
    expect(second.paths).toContain(join(go, 'bin'))
    expect(second.readonlyPaths).toContain(go)
    expect(second.env.GOROOT).toBe(go)
    expect(second.installations).toContainEqual({ name: 'go', root: go, bin: join(go, 'bin') })

    // Removing the binary invalidates the watched stamp immediately.
    await unlink(join(go, 'bin/go.exe'))
    const afterRemove = await resolveMxcTools([], host)
    expect(afterRemove.paths).not.toContain(join(go, 'bin'))
  })
})
