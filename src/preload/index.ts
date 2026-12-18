import { contextBridge, ipcRenderer } from 'electron'

import { createDesktopApi } from './desktop-api'

const api = createDesktopApi(ipcRenderer, process.platform)

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.api = api
}
