// Both native dependencies ship Node-API binaries. Do not rebuild them against
// a single Electron ABI, which also requires a C++ toolchain on Windows.
const Database = require('better-sqlite3')
const database = new Database(':memory:')
database.close()
if (process.platform === 'win32') {
  require('node-pty')
}
