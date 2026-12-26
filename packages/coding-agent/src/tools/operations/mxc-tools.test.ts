import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'
import { resolveMxcTools } from './mxc-tools'

afterEach(removeTemporaryPaths)

async function install(root: string, executable: string) {
  const target = join(root, executable)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, '')
}

describe('MXC tool discovery', () => {
  it('user has rustup when building offline, then Cargo gets the linker and SDK', async () => {
    const root = await realpath(await createTemporaryWorkspace('mico-mxc-rust-'))
    const home = join(root, 'home')
    const programs = join(root, 'Program Files')
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const triple = arch === 'arm64' ? 'aarch64' : 'x86_64'
    const rust = join(home, '.rustup', 'toolchains', 'stable-' + triple + '-pc-windows-msvc')
    const vc = join(programs, 'Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.44')
    const sdk = join(programs, 'Windows Kits/10/Lib/10.0.26100.0')
    const shims = join(home, '.cargo', 'bin')
    const linker = join(vc, 'bin', 'Host' + arch, arch)
    await install(shims, 'cargo.exe')
    await install(rust, 'bin/cargo.exe')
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
    const tools = await resolveMxcTools([], host)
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
})
