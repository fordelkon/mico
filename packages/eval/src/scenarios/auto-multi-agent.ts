import type { EvalScenario } from '../contracts'
import { DEFAULT_VERIFY_COMMAND } from './shared'

function checks(name: string, ...assertions: string[]): string {
  return [
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    `import { ${name} } from "../src/index.mjs"`,
    `test("${name}", () => {`,
    ...assertions,
    '})',
    ''
  ].join('\n')
}

// Prompts describe the product contract only. Both arms face the same checks regardless of routing.
const AUTO_MULTI_AGENT_EVAL_SCENARIOS: readonly EvalScenario[] = [
  {
    id: 'auto-local-boundary',
    collaboration: { taskKind: 'local' },
    title: 'Half-open interval boundary',
    category: 'algorithms',
    verifyCommand: DEFAULT_VERIFY_COMMAND,
    prompt:
      'Fix contains(start, end, point) in src/index.mjs so it includes the start, excludes the end and handles empty intervals. Run the visible test.',
    files: {
      'src/index.mjs':
        'export function contains(start, end, point) { return point >= start && point <= end }\n',
      'test/visible.test.mjs': checks(
        'contains',
        'assert.equal(contains(2, 5, 2), true)',
        'assert.equal(contains(2, 5, 5), false)'
      )
    },
    hiddenTests: {
      'test/hidden.test.mjs': checks(
        'contains',
        'assert.equal(contains(-1, -1, -1), false)',
        'assert.equal(contains(-2, 1, -0.5), true)',
        'assert.equal(contains(-2, 1, 1.5), false)'
      )
    }
  },
  {
    id: 'auto-checkout-policies',
    collaboration: { taskKind: 'independent' },
    title: 'Checkout pricing and delivery policies',
    category: 'patching',
    verifyCommand: DEFAULT_VERIFY_COMMAND,
    prompt:
      'Customers report incorrect checkout quotes. Audit the pricing and delivery modules against the policies in policies/. Fix the calculations for all regions and customer tiers, preserve the quote API and run the visible test.',
    readonlyPaths: ['src/index.mjs'],
    files: {
      'policies/pricing.md':
        'All amounts are integer cents. Members save 15% rounded down, capped at 1200 cents. Guests pay full price.\n',
      'policies/delivery.md':
        'Local delivery costs 400 cents, waived on orders of at least 5000 cents before discounts. Remote delivery always costs 900 cents.\n',
      'src/index.mjs': [
        'import { price } from "./pricing.mjs"',
        'import { delivery } from "./delivery.mjs"',
        'export function quote(subtotal, tier, region) {',
        '  return { price: price(subtotal, tier), delivery: delivery(subtotal, region) }',
        '}',
        ''
      ].join('\n'),
      'src/pricing.mjs':
        'export function price(cents, tier) { return tier === "member" ? Math.round(cents * 0.85) : cents }\n',
      'src/delivery.mjs':
        'export function delivery(cents, region) { return cents > 5000 ? 0 : 400 }\n',
      'test/visible.test.mjs': checks(
        'quote',
        'assert.deepEqual(quote(5000, "member", "local"), { price: 4250, delivery: 0 })',
        'assert.deepEqual(quote(10000, "member", "remote"), { price: 8800, delivery: 900 })'
      )
    },
    hiddenTests: {
      'test/hidden.test.mjs': checks(
        'quote',
        'assert.deepEqual(quote(4999, "member", "local"), { price: 4250, delivery: 400 })',
        'assert.deepEqual(quote(9000, "guest", "remote"), { price: 9000, delivery: 900 })',
        'assert.deepEqual(quote(21000, "member", "local"), { price: 19800, delivery: 0 })'
      )
    }
  },
  {
    id: 'auto-serial-history',
    collaboration: { taskKind: 'serial' },
    title: 'Ordered undo and redo history',
    category: 'state',
    verifyCommand: DEFAULT_VERIFY_COMMAND,
    prompt:
      'Repair replay(events) in src/index.mjs. Start at zero. Each integer sets the current value. "undo" and "redo" move one change back or forward, doing nothing at the ends. Setting a value after undo discards future changes. Return the final value and run the visible test.',
    files: {
      'src/index.mjs':
        'export function replay(events) { return events.filter(Number.isInteger).at(-1) ?? 0 }\n',
      'test/visible.test.mjs': checks(
        'replay',
        'assert.equal(replay([3, 6, "undo"]), 3)',
        'assert.equal(replay([3, 6, "undo", 4, "redo"]), 4)'
      )
    },
    hiddenTests: {
      'test/hidden.test.mjs': checks(
        'replay',
        'assert.equal(replay(["undo", 1, "undo", "undo"]), 0)',
        'assert.equal(replay([9, -1, 0, "undo", "undo", "redo"]), -1)',
        'assert.equal(replay([9, -1, "undo", 5, "redo", "undo"]), 9)'
      )
    }
  }
]

export { AUTO_MULTI_AGENT_EVAL_SCENARIOS }
