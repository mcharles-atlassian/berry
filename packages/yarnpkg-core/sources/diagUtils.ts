import fs                                 from 'fs';
import path                               from 'path';
import {PerformanceObserver, performance} from 'perf_hooks';

import * as stageTimings                  from './stageTimings';

/**
 * Opt-in diagnostics for the install pipeline. Nothing here runs unless one
 * of these environment variables is set (neither is a Yarn setting, hence no
 * `YARN_` prefix):
 *
 * - `AFM_YARN_DIAGNOSTICS=<dir>`: records wall-clock spans, aggregated
 *   timers and call counters, then writes `<dir>/diag-<pid>.json` on exit.
 * - `AFM_YARN_CPUPROFILE=<dir>`: records a CPU profile of the spans named in
 *   `AFM_YARN_CPUPROFILE_SPANS` (comma-separated, `resolveEverything` by
 *   default) and writes `<dir>/<span>-<pid>-<n>.cpuprofile`.
 *
 * The two are meant to be used in separate runs, since each one skews what
 * the other measures.
 *
 * `AFM_YARN_STOP_AFTER=<step>` exits the process once the named step is done
 * (`resolution` is the only one), to measure it without paying for the rest
 * of the install. It leaves the project as it was.
 */

const diagnosticsDir = process.env.AFM_YARN_DIAGNOSTICS || null;
const profileDir = process.env.AFM_YARN_CPUPROFILE || null;

const profiledSpans = new Set((process.env.AFM_YARN_CPUPROFILE_SPANS || `resolveEverything`).split(`,`));
const profileInterval = Number(process.env.AFM_YARN_CPUPROFILE_INTERVAL || 200);

// Also on when `AFM_YARN_STAGE_TIMINGS` asks for every set of diagnostics in one file
export const enabled = diagnosticsDir !== null || stageTimings.enabled;
export const profiling = profileDir !== null;

type Span = {name: string, depth: number, start: number, end: number | null};

const spans: Array<Span> = [];
const openSpans: Array<Span> = [];

const counters = new Map<string, number>();
const uniques = new Map<string, Set<string>>();
const timers = new Map<string, {calls: number, total: number, self: number}>();
const timerStack: Array<{name: string, start: number, children: number}> = [];
const values = new Map<string, unknown>();

const stopAfterStep = process.env.AFM_YARN_STOP_AFTER || null;

/** Exits the process if `AFM_YARN_STOP_AFTER` names this step. */
export function stopAfter(step: string) {
  if (stopAfterStep === step) {
    process.exit(0);
  }
}

const noop = () => {};

// Garbage collections (start, duration, kind), to tell how much of each span went into them
const collections: Array<{start: number, duration: number, kind: number}> = [];

if (enabled) {
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      collections.push({start: entry.startTime, duration: entry.duration, kind: (entry as any).detail?.kind ?? 0});
    }
  });

  observer.observe({entryTypes: [`gc`]});
}

function collectionTime(start: number, end: number) {
  let total = 0;
  let count = 0;

  for (const collection of collections) {
    const overlap = Math.min(end, collection.start + collection.duration) - Math.max(start, collection.start);
    if (overlap > 0) {
      total += overlap;
      count += 1;
    }
  }

  return {total, count};
}

/**
 * Starts a wall-clock span and returns the function that ends it. Spans are
 * expected to nest (they describe the sequential steps of the pipeline, not
 * concurrent work).
 */
export function startSpan(name: string): () => void {
  if (!enabled)
    return noop;

  const span: Span = {name, depth: openSpans.length, start: performance.now(), end: null};
  spans.push(span);
  openSpans.push(span);

  return () => {
    span.end = performance.now();

    const index = openSpans.lastIndexOf(span);
    if (index !== -1) {
      openSpans.splice(index, 1);
    }
  };
}

export async function span<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled && !profiling)
    return await fn();

  const end = startSpan(name);
  const stopProfile = await startProfile(name);
  try {
    return await fn();
  } finally {
    await stopProfile();
    end();
  }
}

export function spanSync<T>(name: string, fn: () => T): T {
  if (!enabled)
    return fn();

  const end = startSpan(name);
  try {
    return fn();
  } finally {
    end();
  }
}

/** Counts calls. */
export function count(name: string, n: number = 1) {
  if (!enabled)
    return;

  counters.set(name, (counters.get(name) ?? 0) + n);
}

/** Counts calls and the distinct inputs they were made with. */
export function countUnique(name: string, key: string) {
  if (!enabled)
    return;

  counters.set(name, (counters.get(name) ?? 0) + 1);

  let set = uniques.get(name);
  if (typeof set === `undefined`)
    uniques.set(name, set = new Set());

  set.add(key);
}

/** Records a value (the last one wins). */
export function record(name: string, value: unknown) {
  if (!enabled)
    return;

  values.set(name, value);
}

/**
 * Aggregated timer for synchronous code that runs many times. Nested timers
 * are subtracted from their parent's self time, so that self times add up.
 */
export function timeSync<T>(name: string, fn: () => T): T {
  if (!enabled)
    return fn();

  const entry = {name, start: performance.now(), children: 0};
  timerStack.push(entry);

  try {
    return fn();
  } finally {
    const elapsed = performance.now() - entry.start;
    timerStack.pop();

    const parent = timerStack[timerStack.length - 1];
    if (typeof parent !== `undefined`)
      parent.children += elapsed;

    let timer = timers.get(name);
    if (typeof timer === `undefined`)
      timers.set(name, timer = {calls: 0, total: 0, self: 0});

    timer.calls += 1;
    timer.total += elapsed;
    timer.self += elapsed - entry.children;
  }
}

/** Manual variant of `timeSync`, for segments that can't be wrapped in a closure. */
export function timeStart(): number {
  return enabled ? performance.now() : 0;
}

export function timeEnd(name: string, start: number) {
  if (!enabled)
    return;

  const elapsed = performance.now() - start;

  let timer = timers.get(name);
  if (typeof timer === `undefined`)
    timers.set(name, timer = {calls: 0, total: 0, self: 0});

  timer.calls += 1;
  timer.total += elapsed;
  timer.self += elapsed;
}

const hookNames = new WeakMap<Function, string>();

/** Finds which hook a getter such as `hooks => hooks.reduceDependency` reads. */
export function hookName(get: Function): string {
  let name = hookNames.get(get);
  if (typeof name === `undefined`) {
    name = `<unknown>`;

    try {
      get(new Proxy({}, {
        get: (target, property) => {
          name = String(property);
          return undefined;
        },
      }));
    } catch {}

    hookNames.set(get, name);
  }

  return name;
}

let profileCount = 0;

async function startProfile(name: string): Promise<() => Promise<void>> {
  if (!profiling || !profiledSpans.has(name))
    return async () => {};

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const inspector = require(`inspector`) as typeof import('inspector');

  const session = new inspector.Session();
  session.connect();

  const post = (method: string, params?: object) => new Promise<any>((resolve, reject) => {
    session.post(method as any, params as any, (error: Error | null, result: unknown) => {
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    });
  });

  await post(`Profiler.enable`);
  await post(`Profiler.setSamplingInterval`, {interval: profileInterval});
  await post(`Profiler.start`);

  const start = performance.now();

  return async () => {
    const {profile} = await post(`Profiler.stop`);
    const elapsed = performance.now() - start;

    session.disconnect();

    fs.mkdirSync(profileDir!, {recursive: true});
    fs.writeFileSync(path.join(profileDir!, `${name}-${process.pid}-${profileCount++}.cpuprofile`), JSON.stringify({...profile, wallTimeMs: elapsed}));
  };
}

function buildOutput() {
  for (const span of openSpans)
    span.end = performance.now();

  return {
    pid: process.pid,
    argv: process.argv.slice(2),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    // Milliseconds between the process start and the diagnostics module being loaded
    loadedAt: loadedAt,
    exitAt: performance.now(),
    memory: process.memoryUsage(),
    resourceUsage: process.resourceUsage(),
    spans: spans.map(({name, depth, start, end}) => {
      const gc = collectionTime(start, end ?? performance.now());
      return {name, depth, start, duration: (end ?? performance.now()) - start, gc: gc.total, gcCount: gc.count};
    }),
    gc: {
      total: collections.reduce((sum, collection) => sum + collection.duration, 0),
      count: collections.length,
      // 1: scavenge, 2: minor mark-sweep, 4: mark-sweep-compact, 8: incremental marking, 16: weak callbacks
      byKind: Object.fromEntries([...new Set(collections.map(collection => collection.kind))].map(kind => {
        const ofKind = collections.filter(collection => collection.kind === kind);
        return [kind, {count: ofKind.length, total: ofKind.reduce((sum, collection) => sum + collection.duration, 0)}];
      })),
    },
    heap: require(`v8`).getHeapStatistics(),
    timers: Object.fromEntries(timers),
    counters: Object.fromEntries([...counters].map(([name, total]) => {
      const set = uniques.get(name);
      return [name, typeof set !== `undefined` ? {total, unique: set.size} : {total}];
    })),
    values: Object.fromEntries(values),
  };
}

function flush() {
  fs.mkdirSync(diagnosticsDir!, {recursive: true});
  fs.writeFileSync(path.join(diagnosticsDir!, `diag-${process.pid}.json`), JSON.stringify(buildOutput(), null, 2));
}

const loadedAt = performance.now();

if (diagnosticsDir !== null)
  process.on(`exit`, flush);

stageTimings.register(`resolution`, buildOutput);
