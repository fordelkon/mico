import {
  type CodeModeExecutionLimits,
  JOBS_PER_POLL,
  resolveNormalizedLimits,
  WORKER_RUNTIME_KIND
} from './limits'

const FNV1A_64_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV1A_64_PRIME = 0x100000001b3n
const FNV1A_64_MASK = 0xffffffffffffffffn

/**
 * Deterministic prelude installing mulberry32 PRNG (`Math.random`), a monotonic
 * virtual clock (`Date.now()` / `new Date()`), and removing non-deterministic GC
 * introspection APIs (`WeakRef`, `FinalizationRegistry`).
 */
const DETERMINISTIC_PRELUDE_FACTORY_SOURCE = `(function __micoInstallDeterministic(__getNow, __seed) {
  "use strict";
  const imul = Math.imul;
  let state = (__seed >>> 0);
  const nextRandom = function random() {
    state = (state + 0x6d2b79f5) | 0;
    let t = imul(state ^ (state >>> 15), 1 | state);
    t = (t + imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Object.defineProperty(Math, 'random', {
    value: nextRandom,
    writable: false,
    enumerable: false,
    configurable: false
  });

  const OriginalDate = Date;
  const reflectConstruct = Reflect.construct;
  function DeterministicDate(...args) {
    if (!new.target) {
      return new OriginalDate(__getNow()).toString();
    }
    const effectiveArgs = args.length === 0 ? [__getNow()] : args;
    return reflectConstruct(OriginalDate, effectiveArgs, new.target);
  }
  DeterministicDate.prototype = OriginalDate.prototype;
  Object.defineProperty(OriginalDate.prototype, 'constructor', {
    value: DeterministicDate,
    writable: true,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(DeterministicDate, 'length', {
    value: 7,
    writable: false,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(DeterministicDate, 'name', {
    value: 'Date',
    writable: false,
    enumerable: false,
    configurable: true
  });
  DeterministicDate.now = function now() {
    return __getNow();
  };
  DeterministicDate.parse = OriginalDate.parse;
  DeterministicDate.UTC = OriginalDate.UTC;
  Object.defineProperty(globalThis, 'Date', {
    value: DeterministicDate,
    writable: true,
    enumerable: false,
    configurable: true
  });

  delete globalThis.WeakRef;
  delete globalThis.FinalizationRegistry;
})`

/**
 * Strict realm prototype lockdown executed before user code:
 * - BFS-freezes built-in prototypes, namespaces, and constructors reachable from `globalThis`
 *   (without freezing `globalThis` itself so user scripts can declare globals freely).
 * - Explicitly includes hidden intrinsics (`GeneratorFunction`, `AsyncFunction`,
 *   `AsyncGeneratorFunction`, `%TypedArray%`, iterator prototypes).
 * - Installs override-mistake-safe accessors for `constructor`, `name`, `message`,
 *   `toString`, `valueOf`, and `toJSON` so user scripts can subclass `Error` or define
 *   instance overrides while prototype poisoning throws `TypeError`.
 */
const PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE = `(function __micoLockdown() {
  "use strict";
  const defineProperty = Object.defineProperty;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getOwnPropertyNames = Object.getOwnPropertyNames;
  const getOwnPropertySymbols = Object.getOwnPropertySymbols;
  const getPrototypeOf = Object.getPrototypeOf;
  const freeze = Object.freeze;
  const isFrozen = Object.isFrozen;
  const TypeErrorCtor = TypeError;

  const overrideSafeNames = [
    'constructor',
    'name',
    'message',
    'toString',
    'valueOf',
    'toJSON'
  ];

  const visited = new Set();
  const queue = [];

  const enqueue = (candidate) => {
    if (candidate === null || candidate === undefined) return;
    if (candidate === globalThis) return;
    const kind = typeof candidate;
    if (kind !== 'object' && kind !== 'function') return;
    if (visited.has(candidate)) return;
    visited.add(candidate);
    queue.push(candidate);
  };

  for (const key of getOwnPropertyNames(globalThis)) {
    const desc = getOwnPropertyDescriptor(globalThis, key);
    if (!desc) continue;
    enqueue(desc.value);
    enqueue(desc.get);
    enqueue(desc.set);
  }
  for (const sym of getOwnPropertySymbols(globalThis)) {
    const desc = getOwnPropertyDescriptor(globalThis, sym);
    if (!desc) continue;
    enqueue(desc.value);
    enqueue(desc.get);
    enqueue(desc.set);
  }

  // Hidden intrinsics not directly attached to globalThis.
  try { enqueue(getPrototypeOf(function* () {})); } catch {}
  try { enqueue(getPrototypeOf(async function () {})); } catch {}
  try { enqueue(getPrototypeOf(async function* () {})); } catch {}
  try { enqueue(getPrototypeOf((function* () {})())); } catch {}
  try { enqueue(getPrototypeOf((async function* () {})())); } catch {}
  try { enqueue(getPrototypeOf(Int8Array)); } catch {}
  try { enqueue(getPrototypeOf([][Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(''[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new Map()[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new Set()[Symbol.iterator]())); } catch {}
  try { enqueue(getPrototypeOf(new RegExp('a')[Symbol.matchAll]('a'))); } catch {}

  const installOverrideSafeSetter = (target, prop) => {
    const desc = getOwnPropertyDescriptor(target, prop);
    if (!desc || !desc.configurable || !('value' in desc)) return;
    const capturedValue = desc.value;
    const getter = function () {
      return capturedValue;
    };
    const setter = function (nextValue) {
      if (this === target) {
        throw new TypeErrorCtor("Cannot assign to read only property '" + prop + "'");
      }
      if (this === null || this === undefined) {
        throw new TypeErrorCtor("Cannot set property '" + prop + "' on null or undefined");
      }
      defineProperty(this, prop, {
        value: nextValue,
        writable: true,
        enumerable: true,
        configurable: true
      });
    };
    freeze(getter);
    freeze(setter);
    defineProperty(target, prop, {
      get: getter,
      set: setter,
      enumerable: desc.enumerable,
      configurable: false
    });
  };

  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    try {
      enqueue(getPrototypeOf(current));
    } catch {}
    for (const key of getOwnPropertyNames(current)) {
      let desc;
      try {
        desc = getOwnPropertyDescriptor(current, key);
      } catch {
        continue;
      }
      if (!desc) continue;
      enqueue(desc.value);
      enqueue(desc.get);
      enqueue(desc.set);
    }
    for (const sym of getOwnPropertySymbols(current)) {
      let desc;
      try {
        desc = getOwnPropertyDescriptor(current, sym);
      } catch {
        continue;
      }
      if (!desc) continue;
      enqueue(desc.value);
      enqueue(desc.get);
      enqueue(desc.set);
    }
  }

  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    if (isFrozen(current)) continue;
    for (let j = 0; j < overrideSafeNames.length; j += 1) {
      try {
        installOverrideSafeSetter(current, overrideSafeNames[j]);
      } catch {}
    }
    try {
      freeze(current);
    } catch {}
  }
})();`

const NAMESPACE_PROXY_GUARD_FACTORY_SOURCE = `(function __micoWrapNamespace(namespacePath, rawEntries, isServerContainer) {
  "use strict";
  const hasOwn = Object.prototype.hasOwnProperty;
  const normalize = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const keys = Object.keys(rawEntries);
  const methods = Object.create(null);
  const target = () => {};
  try { delete target.name; } catch {}
  try { delete target.length; } catch {}
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    methods[key] = rawEntries[key];
    Object.defineProperty(target, key, {
      value: rawEntries[key],
      writable: false,
      enumerable: true,
      configurable: false
    });
  }
  Object.freeze(target);

  const aliasMap = Object.create(null);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const norm = normalize(key);
    if (!norm) continue;
    if (!hasOwn.call(aliasMap, norm)) {
      aliasMap[norm] = key;
    } else if (aliasMap[norm] !== key) {
      aliasMap[norm] = null;
    }
  }

  const editDistance = (a, b) => {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const prev = new Array(n + 1);
    const curr = new Array(n + 1);
    for (let j = 0; j <= n; j += 1) prev[j] = j;
    for (let i = 1; i <= m; i += 1) {
      curr[0] = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= n; j += 1) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        const del = prev[j] + 1;
        const ins = curr[j - 1] + 1;
        const sub = prev[j - 1] + cost;
        curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      }
      for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
    }
    return prev[n];
  };

  const closestMatches = (prop) => {
    const needle = normalize(prop);
    if (keys.length === 0) return [];
    const scored = [];
    for (let i = 0; i < keys.length; i += 1) {
      const candidate = keys[i];
      const norm = normalize(candidate);
      let score = 1000;
      if (needle && (norm.includes(needle) || needle.includes(norm))) {
        score = Math.abs(norm.length - needle.length);
      } else if (needle) {
        score = 100 + editDistance(needle, norm);
      } else {
        score = 100 + i;
      }
      scored.push({ candidate, score });
    }
    scored.sort((left, right) =>
      left.score !== right.score
        ? left.score - right.score
        : left.candidate < right.candidate
          ? -1
          : left.candidate > right.candidate
            ? 1
            : 0
    );
    return scored.slice(0, 5).map((entry) => entry.candidate);
  };

  const exampleCall = keys.length > 0
    ? namespacePath + '.' + keys[0] + (isServerContainer ? '.<tool>(...)' : '(...)')
    : namespacePath + '.<method>(...)';

  return new Proxy(target, {
    get(_t, prop) {
      if (typeof prop === 'symbol') {
        if (prop === Symbol.toStringTag) return namespacePath;
        return Reflect.get(_t, prop);
      }
      if (hasOwn.call(methods, prop)) {
        return methods[prop];
      }
      if (prop === 'then' || prop === 'toJSON') return undefined;
      if (prop === 'toString') return Object.prototype.toString;
      if (prop === 'valueOf') return Object.prototype.valueOf;
      if (prop === 'constructor') return Object;

      const norm = normalize(prop);
      if (norm && hasOwn.call(aliasMap, norm) && aliasMap[norm] !== null) {
        return methods[aliasMap[norm]];
      }

      const kind = isServerContainer ? 'MCP server' : 'method';
      const matches = closestMatches(prop);
      const suggestion = matches.length > 0
        ? ' Closest matches: ' + matches.map((m) => namespacePath + '.' + m).join(', ') + '.'
        : ' (' + namespacePath + ' has no registered ' + (isServerContainer ? 'servers' : 'methods') + '.)';
      throw new TypeError(
        'Unknown ' + kind + ' "' + prop + '" on ' + namespacePath + '.' + suggestion +
        ' Call api("' + prop + '") or api("' + namespacePath + '") to inspect available declarations.'
      );
    },
    apply() {
      throw new TypeError(
        namespacePath + ' is a namespace, not a callable function. Call a ' +
        (isServerContainer ? 'server method such as ' : 'method such as ') +
        exampleCall + ', or call api("' + namespacePath + '") to inspect declarations.'
      );
    },
    construct() {
      throw new TypeError(
        namespacePath + ' is a namespace, not a constructor. Call api("' + namespacePath + '") to inspect declarations.'
      );
    },
    has(_t, prop) {
      if (typeof prop === 'string') {
        if (hasOwn.call(methods, prop)) return true;
        const norm = normalize(prop);
        if (norm && hasOwn.call(aliasMap, norm) && aliasMap[norm] !== null) return true;
        const desc = Object.getOwnPropertyDescriptor(_t, prop);
        if (desc && !desc.configurable) return true;
        return false;
      }
      return Reflect.has(_t, prop);
    },
    set() { return false; },
    defineProperty() { return false; },
    deleteProperty() { return false; },
    setPrototypeOf() { return false; }
  });
})`

function fnv1a64Hex(input: string): string {
  const bytes = Buffer.from(input, 'utf8')
  let hash = FNV1A_64_OFFSET_BASIS
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i])
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * Computes a deterministic FNV-1a 64-bit runtime fingerprint covering runtime kind,
 * normalized configuration, prelude sources, and deterministic VM seed/clock settings.
 */
function computeCodeModeRuntimeFingerprint(
  limits: CodeModeExecutionLimits,
  runtimeKind = WORKER_RUNTIME_KIND
): string {
  const normalized = resolveNormalizedLimits(limits)
  const payload = JSON.stringify({
    runtimeKind,
    jobsPerPoll: JOBS_PER_POLL,
    maxMemoryBytes: normalized.maxMemoryBytes,
    maxStackBytes: normalized.maxStackBytes,
    maxRpcCalls: normalized.maxRpcCalls,
    maxConsoleBytes: normalized.maxConsoleBytes,
    maxFatalConsoleBytes: normalized.maxFatalConsoleBytes,
    deterministic: normalized.deterministic ?? null,
    lockdownPrelude: PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE,
    deterministicPrelude:
      normalized.deterministic !== undefined ? DETERMINISTIC_PRELUDE_FACTORY_SOURCE : null
  })
  return `fnv1a64:${fnv1a64Hex(payload)}`
}

export {
  computeCodeModeRuntimeFingerprint,
  DETERMINISTIC_PRELUDE_FACTORY_SOURCE,
  NAMESPACE_PROXY_GUARD_FACTORY_SOURCE,
  PROTOTYPE_LOCKDOWN_PRELUDE_SOURCE
}
