import './assets/tailwind.css'
import './assets/main.css'

import * as React from 'react'
import { createRoot } from 'react-dom/client'

import App from './App'
import { hasDesktopApi } from './api'
import { AppearanceProvider } from './components/appearance-provider'
import { applyThemeToDocument, preheatAppearance } from './stores/appearance-store'
import { fetchPreferences } from './stores/preferences-store'
import { loadWorkspaces } from './stores/workspace-store'

/**
 * L1 window boot preparation: kicks off startup IPC prefetches in parallel with
 * persisted appearance preheat and writes root theme attributes before first
 * paint so the window opens without flash.
 */
async function prepareWindow(): Promise<void> {
  try {
    if (hasDesktopApi()) {
      void loadWorkspaces().catch(() => undefined)
      void fetchPreferences().catch(() => undefined)
      await preheatAppearance()
    } else {
      applyThemeToDocument()
    }
  } catch {
    // Fall back to local/system appearance so startup never stalls on IPC errors.
    applyThemeToDocument()
  }
}

async function bootstrap(): Promise<void> {
  await prepareWindow()
  const rootElement = document.getElementById('root')
  if (!rootElement) return
  createRoot(rootElement).render(
    <React.StrictMode>
      <AppearanceProvider>
        <App />
      </AppearanceProvider>
    </React.StrictMode>
  )
}

void bootstrap()
