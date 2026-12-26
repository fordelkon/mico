import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'

const require = createRequire(import.meta.url)
const { Arch } = require('electron-builder')
const { default: afterPack } = require('./prune-native-prebuilds.cjs')

async function packagedApp(platform, arch) {
  const appOutDir = await mkdtemp(join(tmpdir(), 'mico-packaged-'))
  onTestFinished(() => rm(appOutDir, { recursive: true, force: true }))
  const modules = 'app.asar.unpacked/node_modules'
  const sqlite = `${modules}/better-sqlite3/prebuilds`
  const resources = join(appOutDir, 'resources')
  const add = async (file) => {
    const path = join(resources, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'fixture')
  }
  await add(`${sqlite}/${platform}-${arch}.node`)
  await add(`${sqlite}/other-target.node`)
  return {
    add,
    sqlite: join(resources, sqlite),
    run: () => afterPack({ appOutDir, arch: Arch[arch], electronPlatformName: platform })
  }
}

describe('native packaging', () => {
  it.each(['x64', 'arm64'])(
    'user packages Windows %s when the runtime is incomplete, then the hook identifies missing target files',
    async (arch) => {
      const app = await packagedApp('win32', arch)
      const bin = `mxc/bin/${arch}`
      const binding = `app.asar.unpacked/node_modules/@koromix/koffi-win32-${arch}`
      await expect(app.run()).rejects.toThrow('mxc_ffi.dll')
      await app.add(`${bin}/mxc_ffi.dll`)
      await app.add(`${bin}/wslcsdk.dll`)
      await app.add(`${binding}/index.js`)
      await expect(app.run()).rejects.toThrow('wxc-exec.exe')
      await app.add(`${bin}/wxc-exec.exe`)
      await expect(app.run()).rejects.toThrow('koffi.node')
      await app.add(`${binding}/win32_${arch}/koffi.node`)
      await app.run()
      expect(await readdir(app.sqlite)).toEqual([`win32-${arch}.node`])
    }
  )

  it('user packages Linux when MXC is absent, then only the matching SQLite prebuilds remain', async () => {
    const app = await packagedApp('linux', 'x64')
    await app.add('app.asar.unpacked/node_modules/better-sqlite3/prebuilds/linuxmusl-x64.node')
    await app.run()
    expect((await readdir(app.sqlite)).sort()).toEqual(['linux-x64.node', 'linuxmusl-x64.node'])
  })
})
