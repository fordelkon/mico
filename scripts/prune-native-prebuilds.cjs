const fs = require('node:fs/promises')
const path = require('node:path')
const { Arch } = require('electron-builder')

async function checkWindowsRuntime(resources, arch) {
  const bin = path.join(resources, 'mxc', 'bin', arch)
  const koffi = path.join(
    resources,
    'app.asar.unpacked',
    'node_modules',
    '@koromix',
    `koffi-win32-${arch}`
  )
  for (const file of [
    path.join(bin, 'mxc_ffi.dll'),
    path.join(bin, 'wxc-exec.exe'),
    path.join(bin, 'wslcsdk.dll'),
    path.join(koffi, 'index.js'),
    path.join(koffi, `win32_${arch}`, 'koffi.node')
  ]) {
    const info = await fs.lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info?.isFile() || !info.size) {
      throw new Error(`Missing or empty Windows sandbox runtime file for ${arch} at ${file}`)
    }
  }
}

exports.default = async function pruneNativePrebuilds(context) {
  const arch = Arch[context.arch]
  const platform = context.electronPlatformName
  const resourcesDirectory =
    platform === 'darwin'
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          'Contents',
          'Resources'
        )
      : path.join(context.appOutDir, 'resources')
  if (platform === 'win32') await checkWindowsRuntime(resourcesDirectory, arch)
  const prebuildsDirectory = path.join(
    resourcesDirectory,
    'app.asar.unpacked',
    'node_modules',
    'better-sqlite3',
    'prebuilds'
  )
  const allowedPrebuilds = new Set(
    platform === 'linux'
      ? [`linux-${arch}.node`, `linuxmusl-${arch}.node`]
      : [`${platform}-${arch}.node`]
  )
  const entries = await fs.readdir(prebuildsDirectory, { withFileTypes: true })
  const availablePrebuilds = new Set(
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
  )

  for (const expectedPrebuild of allowedPrebuilds) {
    if (!availablePrebuilds.has(expectedPrebuild)) {
      throw new Error(`Missing better-sqlite3 prebuild for packaged target: ${expectedPrebuild}`)
    }
  }

  for (const entry of entries) {
    if (entry.isFile() && !allowedPrebuilds.has(entry.name)) {
      await fs.rm(path.join(prebuildsDirectory, entry.name))
    }
  }
}
