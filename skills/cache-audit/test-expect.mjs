// describe / it / expect on top of Node's built-in test runner (`node --test`), so the tests need no framework and no package.json.
// It implements only the matchers these tests use. A matcher that is not here throws, rather than passing silently.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { format, inspect } from "node:util";

export { afterEach, beforeEach };

const show = (v) => inspect(v, { depth: 4, breakLength: 100 });

class Asymmetric {
  constructor(kind, arg) {
    this.kind = kind;
    this.arg = arg;
  }
  match(v) {
    switch (this.kind) {
      case "arrayContaining":
        return Array.isArray(v) && this.arg.every((x) => v.some((y) => equals(y, x)));
      case "objectContaining":
        return v !== null && typeof v === "object" && Object.entries(this.arg).every(([k, x]) => k in v && equals(v[k], x));
      case "stringContaining":
        return typeof v === "string" && v.includes(this.arg);
      case "stringMatching":
        return typeof v === "string" && (this.arg instanceof RegExp ? this.arg.test(v) : v.includes(this.arg));
      default:
        throw new Error(`unknown asymmetric matcher ${this.kind}`);
    }
  }
}

/** Recursive equality that ignores properties whose value is undefined (the usual toEqual rule). */
function equals(a, b) {
  if (b instanceof Asymmetric) return b.match(a);
  if (a instanceof Asymmetric) return a.match(b);
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => equals(x, b[i]));
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  const keys = (o) => Object.keys(o).filter((k) => o[k] !== undefined);
  const ka = keys(a);
  const kb = keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && equals(a[k], b[k]));
}

/** Every key of `expected` matches in `actual` (arrays must have the same length). */
function subset(actual, expected) {
  if (expected instanceof Asymmetric) return expected.match(actual);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((x, i) => subset(actual[i], x));
  if (expected !== null && typeof expected === "object") {
    return actual !== null && typeof actual === "object" && Object.keys(expected).every((k) => subset(actual[k], expected[k]));
  }
  return Object.is(actual, expected);
}

const messageOf = (e) => (e && typeof e === "object" && "message" in e ? String(e.message) : String(e));

function build(actual, negate) {
  const check = (pass, text) => {
    if (pass === negate) assert.fail(`${negate ? "not: " : ""}${text}`);
  };
  const m = {
    toBe: (e) => check(Object.is(actual, e), `expected ${show(actual)} to be ${show(e)}`),
    toEqual: (e) => check(equals(actual, e), `expected ${show(actual)} to equal ${show(e)}`),
    toMatchObject: (e) => check(subset(actual, e), `expected ${show(actual)} to match object ${show(e)}`),
    toMatch: (e) => check(typeof actual === "string" && (e instanceof RegExp ? e.test(actual) : actual.includes(e)), `expected ${show(actual)} to match ${show(e)}`),
    toContain: (e) => check(typeof actual === "string" ? actual.includes(e) : Array.isArray(actual) && actual.includes(e), `expected ${show(actual)} to contain ${show(e)}`),
    toContainEqual: (e) => check(Array.isArray(actual) && actual.some((x) => equals(x, e)), `expected ${show(actual)} to contain an item equal to ${show(e)}`),
    toHaveLength: (n) => check(actual != null && actual.length === n, `expected length ${actual?.length} to be ${n}`),
    toBeUndefined: () => check(actual === undefined, `expected ${show(actual)} to be undefined`),
    toBeDefined: () => check(actual !== undefined, "expected a defined value"),
    toBeNull: () => check(actual === null, `expected ${show(actual)} to be null`),
    toBeTruthy: () => check(Boolean(actual), `expected ${show(actual)} to be truthy`),
    toBeGreaterThan: (n) => check(actual > n, `expected ${show(actual)} to be greater than ${n}`),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, `expected ${show(actual)} to be at least ${n}`),
    toBeLessThan: (n) => check(actual < n, `expected ${show(actual)} to be less than ${n}`),
    toBeLessThanOrEqual: (n) => check(actual <= n, `expected ${show(actual)} to be at most ${n}`),
    toBeCloseTo: (n, digits = 2) => check(Math.abs(actual - n) < 10 ** -digits / 2, `expected ${show(actual)} to be close to ${n} (${digits} digits)`),
    toBeInstanceOf: (c) => check(actual instanceof c, `expected ${show(actual)} to be an instance of ${c?.name}`),
    toThrow: (e) => {
      let threw = false;
      let error;
      try {
        actual();
      } catch (err) {
        threw = true;
        error = err;
      }
      const ok = threw && (e === undefined || (typeof e === "string" ? messageOf(error).includes(e) : e instanceof RegExp ? e.test(messageOf(error)) : error instanceof e));
      check(ok, `expected the function to throw ${e === undefined ? "" : show(e)}${threw ? ` (it threw: ${messageOf(error)})` : " (it did not throw)"}`);
    },
  };
  return m;
}

function wrapAsync(source, kind) {
  const out = {};
  for (const name of Object.keys(build(undefined, false))) {
    out[name] = async (...args) => {
      let value;
      let rejected = false;
      try {
        value = await source;
      } catch (e) {
        value = e;
        rejected = true;
      }
      if (kind === "rejects" && !rejected) assert.fail("expected the promise to reject, but it resolved");
      if (kind === "resolves" && rejected) assert.fail(`expected the promise to resolve, but it rejected: ${messageOf(value)}`);
      // for toThrow on a rejection, the rejected value is the error
      return name === "toThrow" ? build(() => { throw value; }, false).toThrow(...args) : build(value, false)[name](...args);
    };
  }
  return out;
}

export function expect(actual) {
  const positive = build(actual, false);
  return Object.assign(positive, {
    not: build(actual, true),
    rejects: wrapAsync(actual, "rejects"),
    resolves: wrapAsync(actual, "resolves"),
  });
}
expect.arrayContaining = (a) => new Asymmetric("arrayContaining", a);
expect.objectContaining = (o) => new Asymmetric("objectContaining", o);
expect.stringContaining = (s) => new Asymmetric("stringContaining", s);
expect.stringMatching = (r) => new Asymmetric("stringMatching", r);
expect.unreachable = (message) => assert.fail(message ?? "reached code that should be unreachable");

const split = (a, b) => (typeof a === "function" ? [{}, a] : [a ?? {}, b]);

export function describe(name, a, b) {
  const [opts, fn] = split(a, b);
  return nodeDescribe(name, opts.timeout ? { timeout: opts.timeout } : {}, fn);
}
describe.skipIf = (cond) => (name, a, b) => {
  const [opts, fn] = split(a, b);
  return cond ? nodeDescribe(name, { skip: true }, fn) : describe(name, opts, fn);
};

export function it(name, fn, timeout) {
  return nodeIt(name, timeout ? { timeout } : {}, fn);
}
it.skipIf = (cond) => (name, fn, timeout) => (cond ? nodeIt(name, { skip: true }, fn) : it(name, fn, timeout));
it.each = (rows) => (name, fn) => {
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    nodeIt(format(name, ...args), () => fn(...args));
  }
};
