import {
  checkWrittenFileSyntax,
  type CheckWrittenFileSyntaxOptions
} from '@mico/coding-agent/primitives'
import { describe, expect, it } from 'vitest'
import { checkYamlSyntax } from './yaml-syntax-check'

describe('checkYamlSyntax', () => {
  it('user validates single, multi-document, and empty YAML when checking syntax, then checkYamlSyntax returns null', () => {
    const singleYaml = [
      'defaults: &defaults',
      '  retries: 3',
      'service:',
      '  <<: *defaults',
      '  name: worker'
    ].join('\n')
    const multiYaml = [
      '---',
      'apiVersion: v1',
      'kind: ConfigMap',
      '---',
      'apiVersion: v1',
      'kind: Service'
    ].join('\n')

    expect(checkYamlSyntax(singleYaml)).toBeNull()
    expect(checkYamlSyntax(multiYaml)).toBeNull()
    expect(checkYamlSyntax('')).toBeNull()
  })

  it('user validates malformed YAML when syntax errors occur, then formatted diagnostics are returned', () => {
    const unclosedFlow = 'items: [1, 2\n'
    const brokenSecondDoc = 'first: ok\n---\nsecond:\n\tbad_tab: true\n'
    const duplicateKey = 'port: 8080\nport: 9090\n'

    const flowErr = checkYamlSyntax(unclosedFlow)
    const multiErr = checkYamlSyntax(brokenSecondDoc)
    const dupErr = checkYamlSyntax(duplicateKey)

    expect(flowErr).toEqual(expect.any(String))
    expect(flowErr?.length).toBeGreaterThan(0)
    expect(multiErr).toContain('Tabs are not allowed')
    expect(dupErr).toContain('unique')
  })

  it('user passes checkYamlSyntax to checkWrittenFileSyntax when checking yaml and yml files, then valid passes and invalid reports errors', async () => {
    const options: CheckWrittenFileSyntaxOptions = { checkYaml: checkYamlSyntax }
    const signal = new AbortController().signal

    const singleYaml = 'service:\n  name: worker\n'
    const multiYml = '---\nkind: ConfigMap\n---\nkind: Service\n'
    const unclosedFlow = 'items: [1, 2\n'
    const brokenSecondDoc = 'first: ok\n---\nsecond:\n\tbad_tab: true\n'
    const duplicateKey = 'port: 8080\nport: 9090\n'

    await expect(
      checkWrittenFileSyntax('config.yaml', singleYaml, signal, options)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax('manifests.yml', multiYml, signal, options)
    ).resolves.toBeNull()
    await expect(checkWrittenFileSyntax('empty.yaml', '', signal, options)).resolves.toBeNull()

    const flowErr = await checkWrittenFileSyntax('flow.yaml', unclosedFlow, signal, options)
    const multiErr = await checkWrittenFileSyntax('multi.yml', brokenSecondDoc, signal, options)
    const dupErr = await checkWrittenFileSyntax('dup.yaml', duplicateKey, signal, options)

    expect(flowErr).toEqual(expect.any(String))
    expect(flowErr?.length).toBeGreaterThan(0)
    expect(multiErr).toContain('Tabs are not allowed')
    expect(dupErr).toContain('unique')

    // Fail-open when signal is already aborted or checkYaml is omitted.
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      checkWrittenFileSyntax('flow.yaml', unclosedFlow, aborted.signal, options)
    ).resolves.toBeNull()
    await expect(checkWrittenFileSyntax('flow.yaml', unclosedFlow, signal)).resolves.toBeNull()
  })
})
