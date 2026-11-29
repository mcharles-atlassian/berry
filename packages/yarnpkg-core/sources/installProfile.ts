import fs            from 'fs';
import {performance} from 'perf_hooks';

import * as stageTimings from './stageTimings';

/**
 * Diagnostics for the install: where the time goes, and what it does to the
 * filesystem. Off unless `AFM_YARN_INSTALL_PROFILE` names the file the report
 * is written to when the process exits; when off, nothing is patched or
 * recorded, and each call below only costs a boolean check.
 *
 * It isn't a `YARN_*` variable on purpose: those are settings, which are part
 * of what decides whether an install can be skipped.
 */
const outputPath = process.env.AFM_YARN_INSTALL_PROFILE;

const hasOwnOutput = typeof outputPath === `string` && outputPath.length > 0;

// Also on when `AFM_YARN_STAGE_TIMINGS` asks for every set of diagnostics in one file
export const enabled = hasOwnOutput || stageTimings.enabled;

// Build scripts may run Yarn themselves; those processes must not overwrite the report of the install that started them
delete process.env.AFM_YARN_INSTALL_PROFILE;

type Span = {
  name: string;
  start: number;
  duration: number;
  // Filesystem calls made between the start and the end of the span, whoever made them (including the worker threads)
  ops: Record<string, number>;
};

type Timer = {
  count: number;
  total: number;
  max: number;
};

const origin = performance.now();

const spans: Array<Span> = [];
const counters = new Map<string, number>();
const timers = new Map<string, Timer>();
const ops = new Map<string, number>();
const notes = new Map<string, unknown>();

function snapshotOps() {
  return new Map(ops);
}

function diffOps(before: Map<string, number>) {
  const diff: Record<string, number> = {};
  for (const [name, value] of ops) {
    const delta = value - (before.get(name) ?? 0);
    if (delta !== 0) {
      diff[name] = delta;
    }
  }

  return diff;
}

/**
 * Records one step of the install: its duration, and the filesystem calls
 * made while it ran. Steps can be nested; name them after their parents
 * (`link.finalize.persist`) so that the report reads as a tree.
 */
export async function span<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled)
    return await fn();

  const start = performance.now();
  const before = snapshotOps();
  try {
    return await fn();
  } finally {
    spans.push({name, start: start - origin, duration: performance.now() - start, ops: diffOps(before)});
  }
}

export function spanSync<T>(name: string, fn: () => T): T {
  if (!enabled)
    return fn();

  const start = performance.now();
  const before = snapshotOps();
  try {
    return fn();
  } finally {
    spans.push({name, start: start - origin, duration: performance.now() - start, ops: diffOps(before)});
  }
}

const noop = () => {};

/**
 * Same as `span`, for steps that don't fit in a function: call the returned
 * function when the step ends.
 */
export function start(name: string): () => void {
  if (!enabled)
    return noop;

  const start = performance.now();
  const before = snapshotOps();

  return () => {
    spans.push({name, start: start - origin, duration: performance.now() - start, ops: diffOps(before)});
  };
}

/**
 * Adds up the time of something that runs many times (once per package, for
 * instance). Runs that overlap are all counted, so the total can exceed the
 * time of the step they belong to.
 */
export async function time<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled)
    return await fn();

  const start = performance.now();
  try {
    return await fn();
  } finally {
    addTime(name, performance.now() - start);
  }
}

export function timeSync<T>(name: string, fn: () => T): T {
  if (!enabled)
    return fn();

  const start = performance.now();
  try {
    return fn();
  } finally {
    addTime(name, performance.now() - start);
  }
}

export function addTime(name: string, duration: number, count: number = 1) {
  if (!enabled)
    return;

  let timer = timers.get(name);
  if (typeof timer === `undefined`)
    timers.set(name, timer = {count: 0, total: 0, max: 0});

  timer.count += count;
  timer.total += duration;
  timer.max = Math.max(timer.max, duration);
}

export function count(name: string, value: number = 1) {
  if (!enabled)
    return;

  counters.set(name, (counters.get(name) ?? 0) + value);
}

/**
 * Adds filesystem calls made outside of this thread's `fs` module (by a
 * worker thread or a helper process) to the ones counted here.
 */
export function addOps(source: string, counts: Record<string, number>) {
  if (!enabled)
    return;

  for (const [name, value] of Object.entries(counts)) {
    const key = `${source}.${name}`;
    ops.set(key, (ops.get(key) ?? 0) + value);
  }
}

export function note(name: string, value: unknown) {
  if (!enabled)
    return;

  notes.set(name, value);
}

const COUNTED_FS_CALLS = [
  `access`, `appendFile`, `chmod`, `chown`, `close`, `copyFile`, `exists`, `fstat`, `ftruncate`, `futimes`, `lchown`,
  `link`, `lstat`, `lutimes`, `mkdir`, `mkdtemp`, `open`, `opendir`, `read`, `readFile`, `readdir`, `readlink`,
  `realpath`, `rename`, `rm`, `rmdir`, `stat`, `symlink`, `truncate`, `unlink`, `utimes`, `write`, `writeFile`,
];

function countCalls(target: any, name: string, key: string) {
  const original = target[name];
  if (typeof original !== `function`)
    return;

  const wrapper = function (this: any, ...args: Array<any>) {
    ops.set(key, (ops.get(key) ?? 0) + 1);
    return original.apply(this, args);
  };

  // Some of them carry other functions (`realpath.native`, the promisified variants), or are checked by name
  for (const property of Reflect.ownKeys(original)) {
    if (property !== `length` && property !== `prototype`) {
      Object.defineProperty(wrapper, property, Object.getOwnPropertyDescriptor(original, property)!);
    }
  }

  target[name] = wrapper;
}

function buildReport() {
  const sortedSpans = [...spans].sort((a, b) => a.start - b.start);
  const round = (value: number) => Math.round(value * 1000) / 1000;

  const report = {
    version: 1,
    argv: process.argv.slice(2),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    startedAt: new Date(Date.now() - (performance.now() - origin)).toISOString(),
    // When this module was loaded (which happens while the CLI boots), in milliseconds since the process started: span starts count from here
    originMs: round(origin),
    // Since this module was loaded, which happens while the CLI boots
    totalMs: round(performance.now() - origin),
    resourceUsage: process.resourceUsage(),
    memoryUsage: process.memoryUsage(),
    notes: Object.fromEntries(notes),
    spans: sortedSpans.map(({name, start, duration, ops}) => ({name, startMs: round(start), durationMs: round(duration), ops})),
    timers: Object.fromEntries([...timers].sort().map(([name, {count, total, max}]) => [name, {count, totalMs: round(total), maxMs: round(max)}])),
    counters: Object.fromEntries([...counters].sort()),
    ops: Object.fromEntries([...ops].sort()),
  };

  return report;
}

function writeReport() {
  try {
    fs.writeFileSync(outputPath!, `${JSON.stringify(buildReport(), null, 2)}\n`);
  } catch {
    // Diagnostics must never fail an install
  }
}

if (enabled) {
  for (const name of COUNTED_FS_CALLS) {
    countCalls(fs, name, name);
    countCalls(fs, `${name}Sync`, name);
    countCalls(fs.promises, name, name);
  }

  if (hasOwnOutput)
    process.on(`exit`, writeReport);

  stageTimings.register(`installProfile`, buildReport);
}
