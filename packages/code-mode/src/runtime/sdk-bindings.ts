import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'
import * as z from 'zod'

import { JsonObjectSchema } from '../contracts/limits'
import type { CodeModeSdkBindingManifest, CodeModeWorkerManifest } from '../contracts/manifest'
import { NAMESPACE_PROXY_GUARD_FACTORY_SOURCE } from '../contracts/preludes'
import type { CodeModeUnifiedRpcRequest } from '../contracts/rpc'

import {
  createRejectedPromise,
  extractJsonFromQuickJs,
  extractOptionalArgsJsonObject,
  extractOptionalStringArg,
  extractRequiredStringArg,
  formatConsoleArg
} from './marshal'
import type { PristineIntrinsics } from './quickjs'

const StringArraySchema = z.array(z.string().min(1))

type ConsoleBindingCallbacks = {
  readonly isFatal: () => boolean
  readonly onConsoleLine: (stream: 'stdout' | 'stderr', line: string) => void
}

type SdkBindingCallbacks = ConsoleBindingCallbacks & {
  readonly dispatchRpc: (request: CodeModeUnifiedRpcRequest) => QuickJSHandle
}

type NamespaceProxyWrapper = {
  readonly wrap: (
    namespacePath: string,
    rawObj: QuickJSHandle,
    isServerContainer?: boolean
  ) => QuickJSHandle
  readonly dispose: () => void
}

function attachNamespaceMethod(
  context: QuickJSContext,
  target: QuickJSHandle,
  name: string,
  fn: (...args: QuickJSHandle[]) => QuickJSHandle | void
): void {
  const fnHandle = context.newFunction(name, (...args) => fn(...args))
  context.setProp(target, name, fnHandle)
  fnHandle.dispose()
}

function createNamespaceProxyWrapper(vm: QuickJSContext): NamespaceProxyWrapper {
  const factoryEval = vm.evalCode(
    NAMESPACE_PROXY_GUARD_FACTORY_SOURCE,
    'code-mode-namespace-proxy.js',
    { type: 'global' }
  )
  if (factoryEval.error) {
    factoryEval.error.dispose()
    return {
      wrap: (_path, rawObj) => rawObj,
      dispose: () => {}
    }
  }
  const factoryHandle = factoryEval.value
  return {
    wrap(namespacePath, rawObj, isServerContainer = false) {
      const pathHandle = vm.newString(namespacePath)
      const flagHandle = isServerContainer ? vm.true : vm.false
      try {
        const result = vm.callFunction(factoryHandle, vm.undefined, pathHandle, rawObj, flagHandle)
        if (result.error) {
          result.error.dispose()
          return rawObj
        }
        return result.value
      } finally {
        pathHandle.dispose()
      }
    },
    dispose() {
      if (factoryHandle.alive) factoryHandle.dispose()
    }
  }
}

function attachGuardedNamespace(
  vm: QuickJSContext,
  proxyWrapper: NamespaceProxyWrapper,
  parent: QuickJSHandle,
  propName: string,
  namespacePath: string,
  rawObj: QuickJSHandle,
  isServerContainer = false
): void {
  const wrapped = proxyWrapper.wrap(namespacePath, rawObj, isServerContainer)
  try {
    vm.setProp(parent, propName, wrapped)
  } finally {
    if (wrapped !== rawObj && wrapped.alive) wrapped.dispose()
    if (rawObj.alive) rawObj.dispose()
  }
}

function installConsoleBinding(
  vm: QuickJSContext,
  vmIntrinsics: PristineIntrinsics,
  callbacks: ConsoleBindingCallbacks
): void {
  const { isFatal, onConsoleLine } = callbacks
  const consoleObj = vm.newObject()
  const makeLogHandler =
    (stream: 'stdout' | 'stderr') =>
    (...args: QuickJSHandle[]): void => {
      if (isFatal()) return
      const rendered = args.map((arg) => formatConsoleArg(vm, vmIntrinsics, arg)).join(' ')
      onConsoleLine(stream, rendered)
    }
  attachNamespaceMethod(vm, consoleObj, 'log', makeLogHandler('stdout'))
  attachNamespaceMethod(vm, consoleObj, 'info', makeLogHandler('stdout'))
  attachNamespaceMethod(vm, consoleObj, 'warn', makeLogHandler('stderr'))
  attachNamespaceMethod(vm, consoleObj, 'error', makeLogHandler('stderr'))
  vm.setProp(vm.global, 'console', consoleObj)
  consoleObj.dispose()
}

/**
 * Installs 1:1 QuickJS runtime globals directly from a host or projected worker manifest
 * so every function declared in the generated `.d.ts` exists at runtime with zero drift.
 */
function installSdkBindings(
  vm: QuickJSContext,
  vmIntrinsics: PristineIntrinsics,
  manifest: CodeModeSdkBindingManifest | CodeModeWorkerManifest,
  callbacks: SdkBindingCallbacks
): void {
  const { dispatchRpc } = callbacks

  installConsoleBinding(vm, vmIntrinsics, callbacks)

  const proxyWrapper = createNamespaceProxyWrapper(vm)
  try {
    // 1. tools.<method>(args)
    const toolsObj = vm.newObject()
    for (const binding of manifest.tools) {
      attachNamespaceMethod(vm, toolsObj, binding.method, (argsHandle) => {
        const parsed = extractOptionalArgsJsonObject(
          vm,
          vmIntrinsics,
          argsHandle,
          `tools.${binding.method} args`
        )
        if (!parsed.ok) return createRejectedPromise(vm, parsed.error)
        return dispatchRpc({
          kind: 'tool',
          toolName: binding.toolName,
          namespace: 'tools',
          method: binding.method,
          args: parsed.args
        })
      })
    }
    attachGuardedNamespace(vm, proxyWrapper, vm.global, 'tools', 'tools', toolsObj)

    // 2. mcp.<serverSlug>.<toolIdent>(args)
    const mcpObj = vm.newObject()
    for (const server of manifest.mcpServers) {
      const serverObj = vm.newObject()
      for (const method of server.methods) {
        attachNamespaceMethod(vm, serverObj, method.method, (argsHandle) => {
          const parsed = extractOptionalArgsJsonObject(
            vm,
            vmIntrinsics,
            argsHandle,
            `mcp.${server.serverSlug}.${method.method} args`
          )
          if (!parsed.ok) return createRejectedPromise(vm, parsed.error)
          return dispatchRpc({
            kind: 'tool',
            toolName: method.callToolName,
            namespace: 'mcp',
            method: `${server.serverSlug}.${method.method}`,
            args: {
              serverId: method.serverId,
              tool: method.toolName,
              arguments: parsed.args
            }
          })
        })
      }
      attachGuardedNamespace(
        vm,
        proxyWrapper,
        mcpObj,
        server.serverSlug,
        `mcp.${server.serverSlug}`,
        serverObj
      )
    }
    attachGuardedNamespace(vm, proxyWrapper, vm.global, 'mcp', 'mcp', mcpObj, true)

    // 3. agents.{spawn, send, wait, stop, list}
    if (manifest.agents.length > 0) {
      const agentsObj = vm.newObject()
      for (const op of manifest.agents) {
        attachNamespaceMethod(vm, agentsObj, op, (argsHandle) => {
          const parsed = extractOptionalArgsJsonObject(
            vm,
            vmIntrinsics,
            argsHandle,
            `agents.${op} args`
          )
          if (!parsed.ok) return createRejectedPromise(vm, parsed.error)
          return dispatchRpc({ kind: 'agent', op, args: parsed.args })
        })
      }
      attachGuardedNamespace(vm, proxyWrapper, vm.global, 'agents', 'agents', agentsObj)
    }

    // 4. store.{get, set, delete, keys}
    if (manifest.store.length > 0) {
      const storeObj = vm.newObject()
      for (const op of manifest.store) {
        if (op === 'get') {
          attachNamespaceMethod(vm, storeObj, 'get', (keyHandle) => {
            const key = extractRequiredStringArg(vm, keyHandle, 'store.get key')
            if (!key.ok) return createRejectedPromise(vm, key.error)
            return dispatchRpc({ kind: 'store', op: 'get', key: key.value })
          })
        } else if (op === 'set') {
          attachNamespaceMethod(vm, storeObj, 'set', (keyHandle, valueHandle) => {
            const key = extractRequiredStringArg(vm, keyHandle, 'store.set key')
            if (!key.ok) return createRejectedPromise(vm, key.error)
            const value = extractJsonFromQuickJs(vm, vmIntrinsics, valueHandle)
            if (!value.ok) return createRejectedPromise(vm, `store.set value: ${value.error}`)
            if (value.value === undefined) {
              return createRejectedPromise(
                vm,
                'store.set value must be a JSON value (use store.delete(key) to remove a key).'
              )
            }
            return dispatchRpc({ kind: 'store', op: 'set', key: key.value, value: value.value })
          })
        } else if (op === 'delete') {
          attachNamespaceMethod(vm, storeObj, 'delete', (keyHandle) => {
            const key = extractRequiredStringArg(vm, keyHandle, 'store.delete key')
            if (!key.ok) return createRejectedPromise(vm, key.error)
            return dispatchRpc({ kind: 'store', op: 'delete', key: key.value })
          })
        } else {
          attachNamespaceMethod(vm, storeObj, 'keys', (prefixHandle) => {
            const prefix = extractOptionalStringArg(vm, prefixHandle, 'store.keys prefix')
            if (!prefix.ok) return createRejectedPromise(vm, prefix.error)
            if (prefix.value !== undefined) {
              return dispatchRpc({ kind: 'store', op: 'keys', prefix: prefix.value })
            }
            return dispatchRpc({ kind: 'store', op: 'keys' })
          })
        }
      }
      attachGuardedNamespace(vm, proxyWrapper, vm.global, 'store', 'store', storeObj)
    }

    // 5. Discovery globals: api(...targets), searchTools(queryOrOptions?, options?), describe(nameOrRefs)
    for (const op of manifest.discovery) {
      if (op === 'api') {
        attachNamespaceMethod(vm, vm.global, 'api', (...argHandles) => {
          if (argHandles.length === 0) {
            return dispatchRpc({ kind: 'discover', op: 'api', args: {} })
          }
          const targets: JsonValue[] = []
          for (let i = 0; i < argHandles.length; i += 1) {
            const handle = argHandles[i]
            if (vm.typeof(handle) === 'undefined') continue
            const extracted = extractJsonFromQuickJs(vm, vmIntrinsics, handle)
            if (!extracted.ok) {
              return createRejectedPromise(vm, `api arg[${i}]: ${extracted.error}`)
            }
            if (extracted.value !== undefined && extracted.value !== null) {
              targets.push(extracted.value)
            }
          }
          if (targets.length === 0) {
            return dispatchRpc({ kind: 'discover', op: 'api', args: {} })
          }
          return dispatchRpc({ kind: 'discover', op: 'api', args: { targets } })
        })
      } else if (op === 'searchTools') {
        attachNamespaceMethod(
          vm,
          vm.global,
          'searchTools',
          (queryOrOptionsHandle, optionsHandle) => {
            if (
              queryOrOptionsHandle !== undefined &&
              vm.typeof(queryOrOptionsHandle) === 'object'
            ) {
              const extracted = extractJsonFromQuickJs(vm, vmIntrinsics, queryOrOptionsHandle)
              if (!extracted.ok) {
                return createRejectedPromise(vm, `searchTools options: ${extracted.error}`)
              }
              if (extracted.value === null) {
                const opts = extractOptionalArgsJsonObject(
                  vm,
                  vmIntrinsics,
                  optionsHandle,
                  'searchTools options'
                )
                if (!opts.ok) return createRejectedPromise(vm, opts.error)
                return dispatchRpc({ kind: 'discover', op: 'searchTools', args: opts.args })
              }
              const parsed = JsonObjectSchema.safeParse(extracted.value)
              if (!parsed.success) {
                return createRejectedPromise(vm, 'searchTools options must be a plain JSON object.')
              }
              return dispatchRpc({ kind: 'discover', op: 'searchTools', args: parsed.data })
            }
            const query = extractOptionalStringArg(vm, queryOrOptionsHandle, 'searchTools query')
            if (!query.ok) return createRejectedPromise(vm, query.error)
            const opts = extractOptionalArgsJsonObject(
              vm,
              vmIntrinsics,
              optionsHandle,
              'searchTools options'
            )
            if (!opts.ok) return createRejectedPromise(vm, opts.error)
            const args: JsonObject = { ...opts.args }
            if (query.value !== undefined) args.query = query.value
            return dispatchRpc({ kind: 'discover', op: 'searchTools', args })
          }
        )
      } else {
        attachNamespaceMethod(vm, vm.global, 'describe', (...argHandles) => {
          if (argHandles.length === 0) {
            return createRejectedPromise(
              vm,
              'describe(nameOrRefs) requires a non-empty string or string[].'
            )
          }
          if (argHandles.length === 1) {
            const first = argHandles[0]
            if (vm.typeof(first) === 'string') {
              return dispatchRpc({
                kind: 'discover',
                op: 'describe',
                args: { name: vm.getString(first) }
              })
            }
            const extracted = extractJsonFromQuickJs(vm, vmIntrinsics, first)
            if (!extracted.ok) {
              return createRejectedPromise(vm, `describe nameOrRefs: ${extracted.error}`)
            }
            const parsedArray = StringArraySchema.safeParse(extracted.value)
            if (!parsedArray.success) {
              return createRejectedPromise(
                vm,
                'describe(nameOrRefs) requires a non-empty string or array of non-empty strings.'
              )
            }
            return dispatchRpc({
              kind: 'discover',
              op: 'describe',
              args: { names: parsedArray.data }
            })
          }
          const names: string[] = []
          for (let i = 0; i < argHandles.length; i += 1) {
            const arg = extractRequiredStringArg(vm, argHandles[i], `describe arg[${i}]`)
            if (!arg.ok) return createRejectedPromise(vm, arg.error)
            names.push(arg.value)
          }
          return dispatchRpc({ kind: 'discover', op: 'describe', args: { names } })
        })
      }
    }
  } finally {
    proxyWrapper.dispose()
  }
}

export {
  type ConsoleBindingCallbacks,
  installConsoleBinding,
  installSdkBindings,
  type SdkBindingCallbacks
}
