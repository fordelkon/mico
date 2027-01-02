/**
 * Strips Electron-internal environment variables before spawning external tools
 * or interactive workspace shells.
 */
function stripElectronEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (key.toUpperCase().startsWith('ELECTRON_')) continue
    sanitized[key] = value
  }
  return sanitized
}

export { stripElectronEnv }
