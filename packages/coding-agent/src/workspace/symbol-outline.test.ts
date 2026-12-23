import { describe, expect, it } from 'vitest'

import {
  extractExportOutline,
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineExtension,
  isOutlineSourceExtension
} from './symbol-outline'

describe('symbol-outline', () => {
  it('user extracts TypeScript outline when file has mixed exports, templates, and bottom exports, then exact line ranges and visibility match', () => {
    const source = [
      'import { join } from "node:path"',
      '',
      'const INTERNAL_LIMIT = 5',
      '',
      'export interface Config {',
      '  retries: number',
      '  timeoutMs: number',
      '}',
      '',
      'export type Mode =',
      '  | { kind: "fast" }',
      '  | { kind: "safe"; strict: boolean }',
      '',
      'export const enum Flag {',
      '  None = 0,',
      '  Verbose = 1',
      '}',
      '',
      'export class Runner {',
      '  format(name: string): string {',
      '    const closingRegex = /}/',
      '    const text = `hello ${name} {literal}`',
      '    /* export function fakeInsideComment() {} */',
      '    return closingRegex.test(text) ? text : `',
      'export function fakeInsideTemplate() {}',
      '`',
      '  }',
      '}',
      '',
      'export async function processBatch(',
      '  items: string[],',
      '  config: Config',
      '): Promise<number> {',
      '  return items.length + config.retries + INTERNAL_LIMIT',
      '}',
      '',
      'function internalHelper(value: number): number {',
      '  return value * 2',
      '}',
      '',
      'function bottomExported(input: string): string {',
      '  return input.trim()',
      '}',
      '',
      'const exportedConst = {',
      '  enabled: true',
      '}',
      '',
      'export declare namespace Metrics {',
      '  export function record(name: string): void',
      '}',
      '',
      'export { bottomExported, exportedConst }'
    ].join('\n')

    const allSymbols = extractSymbolOutline(source, '.ts')
    expect(allSymbols).toEqual([
      {
        kind: 'interface',
        name: 'Config',
        signature: 'export interface Config',
        startLine: 5,
        endLine: 8,
        exported: true
      },
      {
        kind: 'type',
        name: 'Mode',
        signature: 'export type Mode =',
        startLine: 10,
        endLine: 12,
        exported: true
      },
      {
        kind: 'enum',
        name: 'Flag',
        signature: 'export const enum Flag',
        startLine: 14,
        endLine: 17,
        exported: true
      },
      {
        kind: 'class',
        name: 'Runner',
        signature: 'export class Runner',
        startLine: 19,
        endLine: 28,
        exported: true
      },
      {
        kind: 'function',
        name: 'processBatch',
        signature:
          'export async function processBatch(items: string[], config: Config): Promise<number>',
        startLine: 30,
        endLine: 35,
        exported: true
      },
      {
        kind: 'function',
        name: 'internalHelper',
        signature: 'function internalHelper(value: number): number',
        startLine: 37,
        endLine: 39,
        exported: false
      },
      {
        kind: 'function',
        name: 'bottomExported',
        signature: 'function bottomExported(input: string): string',
        startLine: 41,
        endLine: 43,
        exported: true
      },
      {
        kind: 'const',
        name: 'exportedConst',
        signature: 'const exportedConst =',
        startLine: 45,
        endLine: 47,
        exported: true
      },
      {
        kind: 'namespace',
        name: 'Metrics',
        signature: 'export declare namespace Metrics',
        startLine: 49,
        endLine: 51,
        exported: true
      }
    ])

    const exportedOnly = extractSymbolOutline(source, '.ts', { includeUnexported: false })
    expect(exportedOnly.map((entry) => entry.name)).toEqual([
      'Config',
      'Mode',
      'Flag',
      'Runner',
      'processBatch',
      'bottomExported',
      'exportedConst',
      'Metrics'
    ])

    const capped = extractSymbolOutline(source, '.ts', { maxSymbols: 3 })
    expect(capped.map((entry) => [entry.name, entry.startLine, entry.endLine])).toEqual([
      ['Config', 5, 8],
      ['Mode', 10, 12],
      ['Flag', 14, 17]
    ])
  })

  it('user extracts Python outline when defs and classes include docstrings and multiline headers, then indent ranges and visibility match', () => {
    const source = [
      'from dataclasses import dataclass',
      '',
      'async def fetch_items(',
      '    limit: int = 10,',
      ') -> list[str]:',
      '    """Fetch items.',
      '',
      'Unindented text inside docstring.',
      '    """',
      '    return [str(i) for i in range(limit)]',
      '',
      '',
      'def _private_helper(value: int) -> int:',
      '    return value + 1',
      '',
      '@dataclass',
      'class Worker:',
      '    name: str',
      '',
      '    def run(self) -> str:',
      '        return self.name',
      '',
      'def noop(): pass'
    ].join('\n')

    expect(extractSymbolOutline(source, '.py')).toEqual([
      {
        kind: 'def',
        name: 'fetch_items',
        signature: 'async def fetch_items(limit: int = 10) -> list[str]',
        startLine: 3,
        endLine: 10,
        exported: true
      },
      {
        kind: 'def',
        name: '_private_helper',
        signature: 'def _private_helper(value: int) -> int',
        startLine: 13,
        endLine: 14,
        exported: false
      },
      {
        kind: 'class',
        name: 'Worker',
        signature: 'class Worker',
        startLine: 17,
        endLine: 21,
        exported: true
      },
      {
        kind: 'def',
        name: 'noop',
        signature: 'def noop()',
        startLine: 23,
        endLine: 23,
        exported: true
      }
    ])

    const publicOnly = extractSymbolOutline(source, '.py', { includeUnexported: false })
    expect(publicOnly.map((entry) => entry.name)).toEqual(['fetch_items', 'Worker', 'noop'])
  })

  it('user extracts Go outline when file has functions, methods, types, and raw strings, then capitalization visibility and ranges match', () => {
    const source = [
      'package server',
      '',
      'type Server struct {',
      '\tAddr string',
      '}',
      '',
      'type internalConfig struct {',
      '\tretries int',
      '}',
      '',
      'func (s *Server) Handle(path string) error {',
      '\traw := `',
      '}',
      '`',
      '\t_ = raw',
      '\treturn nil',
      '}',
      '',
      'func helper() int {',
      '\treturn 1',
      '}'
    ].join('\n')

    expect(extractSymbolOutline(source, '.go')).toEqual([
      {
        kind: 'type',
        name: 'Server',
        signature: 'type Server struct',
        startLine: 3,
        endLine: 5,
        exported: true
      },
      {
        kind: 'type',
        name: 'internalConfig',
        signature: 'type internalConfig struct',
        startLine: 7,
        endLine: 9,
        exported: false
      },
      {
        kind: 'func',
        name: 'Handle',
        signature: 'func (s *Server) Handle(path string) error',
        startLine: 11,
        endLine: 17,
        exported: true
      },
      {
        kind: 'func',
        name: 'helper',
        signature: 'func helper() int',
        startLine: 19,
        endLine: 21,
        exported: false
      }
    ])
  })

  it('user extracts Rust outline when file has structs, traits, impls, lifetimes, and where clauses, then exact ranges and kinds match', () => {
    const source = [
      "pub struct Engine<'a> {",
      "    name: &'a str,",
      '}',
      '',
      'pub enum State {',
      '    Idle,',
      '    Running,',
      '}',
      '',
      'pub trait Runner {',
      '    fn run(&self);',
      '}',
      '',
      "impl<'a> Runner for Engine<'a> {",
      '    fn run(&self) {}',
      '}',
      '',
      'pub async fn execute<T>(item: T) -> T',
      'where',
      '    T: Clone,',
      '{',
      "    let brace = '{';",
      '    let raw = r#"}"#;',
      '    /* outer /* nested } */ comment */',
      '    let _ = (brace, raw);',
      '    item.clone()',
      '}',
      '',
      'fn private_helper() -> usize {',
      '    42',
      '}'
    ].join('\n')

    expect(extractSymbolOutline(source, '.rs')).toEqual([
      {
        kind: 'struct',
        name: 'Engine',
        signature: "pub struct Engine<'a>",
        startLine: 1,
        endLine: 3,
        exported: true
      },
      {
        kind: 'enum',
        name: 'State',
        signature: 'pub enum State',
        startLine: 5,
        endLine: 8,
        exported: true
      },
      {
        kind: 'trait',
        name: 'Runner',
        signature: 'pub trait Runner',
        startLine: 10,
        endLine: 12,
        exported: true
      },
      {
        kind: 'impl',
        name: 'Runner for Engine',
        signature: "impl<'a> Runner for Engine<'a>",
        startLine: 14,
        endLine: 16,
        exported: true
      },
      {
        kind: 'fn',
        name: 'execute',
        signature: 'pub async fn execute<T>(item: T) -> T where T: Clone',
        startLine: 18,
        endLine: 27,
        exported: true
      },
      {
        kind: 'fn',
        name: 'private_helper',
        signature: 'fn private_helper() -> usize',
        startLine: 29,
        endLine: 31,
        exported: false
      }
    ])
  })

  it('user extracts a named symbol source block when verifying a symbol across languages, then exact lines return and missing symbols yield null', () => {
    const tsSource = [
      'export const VERSION = "1.0.0"',
      '',
      'function compute(x: number): number {',
      '  return x + 1',
      '}',
      '',
      'export function run(x: number): number {',
      '  return compute(x)',
      '}'
    ].join('\n')

    expect(extractSymbolSourceBlock(tsSource, '.ts', 'compute')).toEqual({
      startLine: 3,
      endLine: 5,
      text: ['function compute(x: number): number {', '  return x + 1', '}'].join('\n')
    })

    const rustSource = [
      'pub struct Parser {',
      '    pos: usize,',
      '}',
      '',
      'impl Parser {',
      '    pub fn new() -> Self { Self { pos: 0 } }',
      '}'
    ].join('\n')

    expect(extractSymbolSourceBlock(rustSource, '.rs', 'Parser')).toEqual({
      startLine: 1,
      endLine: 3,
      text: ['pub struct Parser {', '    pos: usize,', '}'].join('\n')
    })

    const pySource = [
      'class Greeter:',
      '    def greet(self) -> str:',
      '        return "hi"',
      '',
      'def after() -> None:',
      '    pass'
    ].join('\n')

    expect(extractSymbolSourceBlock(pySource, '.py', 'Greeter')).toEqual({
      startLine: 1,
      endLine: 3,
      text: ['class Greeter:', '    def greet(self) -> str:', '        return "hi"'].join('\n')
    })

    expect(extractSymbolSourceBlock(tsSource, '.ts', 'missingSymbol')).toBeNull()
    expect(extractSymbolSourceBlock('# heading', '.md', 'heading')).toBeNull()
  })

  it('user extracts compact export outlines when building workspace snapshots, then language rules and eight-symbol cap stay intact', () => {
    expect(isOutlineSourceExtension('.TS')).toBe(true)
    expect(isOutlineSourceExtension('.rs')).toBe(true)
    expect(isOutlineSourceExtension('.md')).toBe(false)

    const manyExports = Array.from(
      { length: 10 },
      (_, i) => `export function fn${i}(x: number) { return x }`
    ).join('\n')
    expect(extractExportOutline(manyExports, '.ts')).toHaveLength(8)
    expect(extractExportOutline(manyExports, '.ts')[0]).toBe('fn fn0(x: number)')

    expect(
      extractExportOutline(
        'def _hidden():\n    pass\nasync def fetch():\n    pass\nclass Client:\n    pass\n',
        '.py'
      )
    ).toEqual(['fetch', 'Client'])

    expect(
      extractExportOutline('func helper() {}\nfunc (s *S) Serve() {}\nfunc Start() {}\n', '.go')
    ).toEqual(['Serve', 'Start'])

    expect(
      extractExportOutline(
        'fn hidden() {}\npub async fn serve() {}\npub struct Config {}\npub trait Store {}\n',
        '.rs'
      )
    ).toEqual(['serve', 'Config', 'Store'])

    expect(extractExportOutline('module.exports = { load, save: () => 1 }\n', '.cjs')).toEqual([
      'load',
      'save'
    ])

    const typedExports = [
      'export interface Config { enabled: boolean }',
      "export type Mode = 'fast' | 'safe'",
      'export const enum Flag { None = 0 }',
      'export let retries = 3'
    ].join('\n')
    expect(extractExportOutline(typedExports, '.ts')).toEqual([
      'let retries',
      'enum Flag',
      'interface Config',
      'type Mode'
    ])

    const groupedModule = [
      'function helper() { return 1 }',
      'function internalBar() { return 2 }',
      'function mainDefault() { return 3 }',
      'type HiddenType = string',
      'export {',
      '  // grouped bottom exports',
      '  helper,',
      '  internalBar as baz,',
      '  /* alias default keeps original identifier */',
      '  mainDefault as default,',
      '  type HiddenType',
      '}'
    ].join('\n')
    const groupedOutline = extractExportOutline(groupedModule, '.ts')
    expect(groupedOutline).toEqual(['helper', 'baz', 'mainDefault', 'type HiddenType'])
    expect(groupedOutline).not.toContain('internalBar')

    expect(
      extractExportOutline(
        [
          "export { alpha, beta as gamma } from './source'",
          "export type { Delta } from './source'"
        ].join('\n'),
        '.ts'
      )
    ).toEqual(['alpha', 'gamma', 'type Delta'])

    expect(
      extractExportOutline(
        [
          'export declare function parseToken(src: string): void',
          'export declare const VERSION: string',
          'export const multiLineConfig: {',
          '  host: string',
          '  port: number',
          '} = { host: "localhost", port: 8080 }',
          "export * from './shared'",
          "export * as helpers from './helpers'"
        ].join('\n'),
        '.mts'
      )
    ).toEqual([
      'fn parseToken(src: string)',
      'const VERSION',
      'const multiLineConfig',
      "* from './shared'",
      '* as helpers'
    ])
    expect(
      extractExportOutline(
        'const load = () => 1\nmodule.exports = { load, save: () => 2 }\n',
        '.cts'
      )
    ).toEqual(['load', 'save'])
    expect(
      extractExportOutline('export function Button(props) { return props }\n', '.jsx')
    ).toEqual(['fn Button(props)'])
  })

  it('user extracts Markdown, JSON, and YAML outlines when files have fences, nested blocks, and 2-space sections, then exact line ranges match', () => {
    expect(isOutlineExtension('.md')).toBe(true)
    expect(isOutlineExtension('.mdx')).toBe(true)
    expect(isOutlineExtension('.json')).toBe(true)
    expect(isOutlineExtension('.yaml')).toBe(true)
    expect(isOutlineExtension('.yml')).toBe(true)
    expect(isOutlineSourceExtension('.md')).toBe(false)

    const markdown = [
      '---',
      'title: Spec',
      '---',
      '# Overview',
      'Intro text.',
      '```md',
      '# Fake Heading Inside Fence',
      '```',
      '## Architecture',
      'Details.',
      '### Storage',
      'SQLite.',
      '#### Schema',
      'Columns.',
      '## Deployment',
      'Steps.'
    ].join('\n')

    expect(extractSymbolOutline(markdown, '.md')).toEqual([
      {
        kind: 'h1',
        name: 'Overview',
        signature: '# Overview',
        startLine: 4,
        endLine: 16,
        exported: true
      },
      {
        kind: 'h2',
        name: 'Architecture',
        signature: '## Architecture',
        startLine: 9,
        endLine: 14,
        exported: true
      },
      {
        kind: 'h3',
        name: 'Storage',
        signature: '### Storage',
        startLine: 11,
        endLine: 14,
        exported: true
      },
      {
        kind: 'h4',
        name: 'Schema',
        signature: '#### Schema',
        startLine: 13,
        endLine: 14,
        exported: true
      },
      {
        kind: 'h2',
        name: 'Deployment',
        signature: '## Deployment',
        startLine: 15,
        endLine: 16,
        exported: true
      }
    ])

    const jsonDoc = [
      '{',
      '  "name": "mico",',
      '  "scripts": {',
      '    "build": "vite build",',
      '    "nested": { "brace": "}" }',
      '  },',
      '  "keywords": [',
      '    "agent"',
      '  ]',
      '}'
    ].join('\n')

    expect(extractSymbolOutline(jsonDoc, '.json')).toEqual([
      {
        kind: 'key',
        name: 'name',
        signature: '"name": "mico"',
        startLine: 2,
        endLine: 2,
        exported: true
      },
      {
        kind: 'key',
        name: 'scripts',
        signature: '"scripts": {...}',
        startLine: 3,
        endLine: 6,
        exported: true
      },
      {
        kind: 'key',
        name: 'keywords',
        signature: '"keywords": [...]',
        startLine: 7,
        endLine: 9,
        exported: true
      }
    ])

    const yamlDoc = [
      'name: ci',
      'on:',
      '  push:',
      '    branches: [main]',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    script: |',
      '      ignored_key: value',
      '  lint:',
      '    runs-on: macos-latest'
    ].join('\n')

    expect(extractSymbolOutline(yamlDoc, '.yml')).toEqual([
      {
        kind: 'key',
        name: 'name',
        signature: 'name: ci',
        startLine: 1,
        endLine: 1,
        exported: true
      },
      { kind: 'key', name: 'on', signature: 'on:', startLine: 2, endLine: 4, exported: true },
      {
        kind: 'section',
        name: 'push',
        signature: 'push:',
        startLine: 3,
        endLine: 4,
        exported: false
      },
      { kind: 'key', name: 'jobs', signature: 'jobs:', startLine: 5, endLine: 11, exported: true },
      {
        kind: 'section',
        name: 'test',
        signature: 'test:',
        startLine: 6,
        endLine: 9,
        exported: false
      },
      {
        kind: 'section',
        name: 'lint',
        signature: 'lint:',
        startLine: 10,
        endLine: 11,
        exported: false
      }
    ])
  })

  it('user extracts SQL, CSS, and HTML/Vue/Svelte outlines when files have migrations, rules, and landmarks, then JumpTables stay accurate', () => {
    const sqlDoc = [
      '-- migration: 001_init_users',
      'CREATE TABLE IF NOT EXISTS users (',
      '  id INTEGER PRIMARY KEY,',
      "  note TEXT DEFAULT ';'",
      ');',
      '',
      'CREATE UNIQUE INDEX idx_users_id ON users(id);',
      'CREATE TRIGGER audit_users AFTER INSERT ON users',
      'BEGIN',
      '  INSERT INTO logs VALUES (NEW.id);',
      'END;'
    ].join('\n')

    expect(extractSymbolOutline(sqlDoc, '.sql')).toEqual([
      {
        kind: 'migration',
        name: 'migration: 001_init_users',
        signature: '-- migration: 001_init_users',
        startLine: 1,
        endLine: 1,
        exported: true
      },
      {
        kind: 'table',
        name: 'users',
        signature: 'CREATE TABLE IF NOT EXISTS users',
        startLine: 2,
        endLine: 5,
        exported: true
      },
      {
        kind: 'index',
        name: 'idx_users_id',
        signature: 'CREATE UNIQUE INDEX idx_users_id ON users(id)',
        startLine: 7,
        endLine: 7,
        exported: true
      },
      {
        kind: 'trigger',
        name: 'audit_users',
        signature: 'CREATE TRIGGER audit_users AFTER INSERT ON users',
        startLine: 8,
        endLine: 11,
        exported: true
      }
    ])

    const scssDoc = [
      '@use "tokens";',
      ':root {',
      '  --gap: 8px;',
      '}',
      '@layer base {',
      '  body { margin: 0; }',
      '}',
      '@keyframes fade {',
      '  from { opacity: 0; }',
      '}',
      '@media (min-width: 768px) {',
      '  .card { padding: 16px; }',
      '}',
      '.button {',
      '  color: blue;',
      '}'
    ].join('\n')

    expect(
      extractSymbolOutline(scssDoc, '.scss').map((e) => [e.kind, e.name, e.startLine, e.endLine])
    ).toEqual([
      ['root', ':root', 2, 4],
      ['layer', '@layer base', 5, 7],
      ['keyframes', '@keyframes fade', 8, 10],
      ['media', '@media (min-width: 768px)', 11, 13],
      ['selector', '.button', 14, 16]
    ])

    const vueDoc = [
      '<template>',
      '  <main id="app-main">',
      '    <UserCard id="hero" />',
      '  </main>',
      '</template>',
      '<script setup lang="ts">',
      'const fake = "<section id=\\"ignored\\"></section>"',
      '</script>',
      '<style scoped>',
      '.hero { color: red; }',
      '</style>'
    ].join('\n')

    expect(
      extractSymbolOutline(vueDoc, '.vue').map((e) => [e.kind, e.name, e.startLine, e.endLine])
    ).toEqual([
      ['template', 'template', 1, 5],
      ['landmark', 'main#app-main', 2, 4],
      ['component', 'UserCard#hero', 3, 3],
      ['script', 'script', 6, 8],
      ['style', 'style', 9, 11]
    ])
  })

  it('user extracts C/C++, Java, Swift, and Shell outlines when scanning systems and script files, then symbols and ranges match', () => {
    const cppDoc = [
      '#include <string>',
      'struct Packet {',
      '  int size;',
      '};',
      'enum class Status {',
      '  Ok,',
      '  Err',
      '};',
      'static int compute_checksum(const Packet& p) {',
      '  return p.size * 2;',
      '}'
    ].join('\n')

    expect(
      extractSymbolOutline(cppDoc, '.cpp').map((e) => [
        e.kind,
        e.name,
        e.startLine,
        e.endLine,
        e.exported
      ])
    ).toEqual([
      ['struct', 'Packet', 2, 4, true],
      ['enum', 'Status', 5, 8, true],
      ['function', 'compute_checksum', 9, 11, false]
    ])

    const javaDoc = [
      'package demo;',
      'public class AuthService {',
      '  public boolean verify(String token) {',
      '    return token != null;',
      '  }',
      '  private void reset() {',
      '    return;',
      '  }',
      '}'
    ].join('\n')

    expect(
      extractSymbolOutline(javaDoc, '.java').map((e) => [
        e.kind,
        e.name,
        e.startLine,
        e.endLine,
        e.exported
      ])
    ).toEqual([
      ['class', 'AuthService', 2, 9, true],
      ['method', 'verify', 3, 5, true],
      ['method', 'reset', 6, 8, false]
    ])

    const swiftDoc = [
      'protocol Store {',
      '  func load() -> String',
      '}',
      'public struct Cache: Store {',
      '  public func load() -> String {',
      '    return "ok"',
      '  }',
      '  private func prune() {',
      '  }',
      '}'
    ].join('\n')

    expect(
      extractSymbolOutline(swiftDoc, '.swift').map((e) => [
        e.kind,
        e.name,
        e.startLine,
        e.endLine,
        e.exported
      ])
    ).toEqual([
      ['protocol', 'Store', 1, 3, true],
      ['func', 'load', 2, 2, true],
      ['struct', 'Cache', 4, 10, true],
      ['func', 'load', 5, 7, true],
      ['func', 'prune', 8, 9, false]
    ])

    const shDoc = [
      '#!/usr/bin/env bash',
      'deploy_app() {',
      '  cat <<EOF',
      'fake_fn() {',
      '}',
      'EOF',
      '  echo "done"',
      '}',
      'function _helper {',
      '  echo "private"',
      '}'
    ].join('\n')

    expect(
      extractSymbolOutline(shDoc, '.sh').map((e) => [
        e.kind,
        e.name,
        e.startLine,
        e.endLine,
        e.exported
      ])
    ).toEqual([
      ['function', 'deploy_app', 2, 8, true],
      ['function', '_helper', 9, 11, false]
    ])
  })
})
