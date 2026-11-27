import fs                                 from 'fs';
import path                               from 'path';
import {monitorEventLoopDelay, performance, PerformanceObserver, constants} from 'perf_hooks';

import * as stageTimings                  from './stageTimings';

/**
 * Opt-in tracing of the fetch step (and of the cache checks other steps do).
 *
 * Set `YARN_FETCH_DIAGNOSTICS` to a folder; each Yarn process then writes
 * `<pid>.json` there when it exits. Without it, every helper below returns
 * right away, so installs aren't slowed down.
 *
 * Timestamps are in milliseconds since the process started. Operations
 * overlap (the fetch step runs many packages at once), so the sum of an
 * operation's durations usually exceeds the wall time of its step; compare
 * them with the step's `elu` (how busy the main thread was) rather than
 * adding them up.
 */
const outputFolder = process.env.YARN_FETCH_DIAGNOSTICS;

const hasOwnOutput = typeof outputFolder === `string` && outputFolder.length > 0;

// Also on when `AFM_YARN_STAGE_TIMINGS` asks for every set of diagnostics in one file
export const enabled = hasOwnOutput || stageTimings.enabled;

type Spans = {
  starts: Array<number>;
  ends: Array<number>;
};

type Phase = {
  name: string;
  start: number;
  end: number;
  eluActive: number;
  eluIdle: number;
  cpuUser: number;
  cpuSystem: number;
  // How late the event loop ran its timers (the main thread was busy), in milliseconds
  loopDelay: {mean: number, p50: number, p99: number, max: number};
};

// How often a phase checks how long the thread pool takes to run a trivial task
const PROBE_INTERVAL = 2;

const spans = new Map<string, Spans>();
const counters = new Map<string, number>();
const phases: Array<Phase> = [];
const slowest: Array<{name: string, duration: number, detail: string}> = [];

const SLOWEST_KEPT = 40;

export function now() {
  return enabled ? performance.now() : 0;
}

export function count(name: string, value: number = 1) {
  if (!enabled)
    return;

  counters.set(name, (counters.get(name) ?? 0) + value);
}

export function record(name: string, start: number, end: number = performance.now()) {
  if (!enabled)
    return;

  let entry = spans.get(name);
  if (typeof entry === `undefined`)
    spans.set(name, entry = {starts: [], ends: []});

  entry.starts.push(start);
  entry.ends.push(end);
}

/** Keeps the slowest items of a kind (e.g. packages), with what they were. */
export function recordSlow(name: string, start: number, detail: string) {
  if (!enabled)
    return;

  const duration = performance.now() - start;
  if (slowest.length >= SLOWEST_KEPT && duration <= slowest[slowest.length - 1].duration)
    return;

  slowest.push({name, duration, detail});
  slowest.sort((a, b) => b.duration - a.duration);
  slowest.length = Math.min(slowest.length, SLOWEST_KEPT);
}

export function time<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled)
    return fn();

  const start = performance.now();
  return fn().finally(() => {
    record(name, start);
  });
}

export function timeSync<T>(name: string, fn: () => T): T {
  if (!enabled)
    return fn();

  const start = performance.now();
  try {
    return fn();
  } finally {
    record(name, start);
  }
}

export async function phase<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled)
    return fn();

  const start = performance.now();
  const elu = performance.eventLoopUtilization();
  const cpu = process.cpuUsage();

  const loopDelay = monitorEventLoopDelay({resolution: 1});
  loopDelay.enable();

  // A trivial thread pool task, issued at a fixed pace: how long it takes to come back tells how long the tasks
  // of the phase wait for a thread (plus for the main thread to pick the result up, which `loopDelay` shows)
  const probe = setInterval(() => {
    const probeStart = performance.now();
    fs.stat(process.execPath, () => {
      record(`probe.threadpool.${name}`, probeStart);
    });
  }, PROBE_INTERVAL);

  try {
    return await fn();
  } finally {
    clearInterval(probe);
    loopDelay.disable();

    const eluDelta = performance.eventLoopUtilization(elu);
    const cpuDelta = process.cpuUsage(cpu);

    phases.push({
      name,
      start,
      end: performance.now(),
      eluActive: eluDelta.active,
      eluIdle: eluDelta.idle,
      cpuUser: cpuDelta.user / 1000,
      cpuSystem: cpuDelta.system / 1000,
      loopDelay: {
        mean: loopDelay.mean / 1e6,
        p50: loopDelay.percentile(50) / 1e6,
        p99: loopDelay.percentile(99) / 1e6,
        max: loopDelay.max / 1e6,
      },
    });
  }
}

// Garbage collections pause the main thread, which is what the fetch step runs on
const gcObserver = enabled
  ? new PerformanceObserver(list => {
    recordGarbageCollections(list.getEntries());
  })
  : null;

function recordGarbageCollections(entries: Array<PerformanceEntry>) {
  for (const entry of entries) {
    const kind = (entry as any).detail?.kind;
    const name = kind === constants.NODE_PERFORMANCE_GC_MINOR ? `minor` : kind === constants.NODE_PERFORMANCE_GC_MAJOR ? `major` : kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL ? `incremental` : `other`;

    record(`gc.${name}`, entry.startTime, entry.startTime + entry.duration);
  }
}

gcObserver?.observe({entryTypes: [`gc`]});

function buildReport() {
  recordGarbageCollections(gcObserver?.takeRecords() ?? []);

  const round = (value: number) => Math.round(value * 1000) / 1000;

  return {
    pid: process.pid,
    argv: process.argv.slice(2),
    timeOrigin: performance.timeOrigin,
    exitAt: round(performance.now()),
    // The clock CPU profiles use, to place their samples on this timeline
    exitAtMonotonicUs: Number(process.hrtime.bigint() / 1000n),
    threadpoolSize: process.env.UV_THREADPOOL_SIZE ?? null,
    phases: phases.map(({name, start, end, eluActive, eluIdle, cpuUser, cpuSystem, loopDelay}) => ({
      name, start: round(start), end: round(end), eluActive: round(eluActive), eluIdle: round(eluIdle), cpuUser: round(cpuUser), cpuSystem: round(cpuSystem),
      loopDelay: {mean: round(loopDelay.mean), p50: round(loopDelay.p50), p99: round(loopDelay.p99), max: round(loopDelay.max)},
    })),
    counters: Object.fromEntries([...counters].sort()),
    slowest: slowest.map(({name, duration, detail}) => ({name, duration: round(duration), detail})),
    spans: Object.fromEntries([...spans].sort().map(([name, {starts, ends}]) => [name, {
      starts: starts.map(round),
      ends: ends.map(round),
    }])),
  };
}

if (hasOwnOutput) {
  process.on(`exit`, () => {
    try {
      fs.mkdirSync(outputFolder!, {recursive: true});
      fs.writeFileSync(path.join(outputFolder!, `${process.pid}.json`), JSON.stringify(buildReport()));
    } catch {
      // Diagnostics must never fail an install
    }
  });
}

stageTimings.register(`fetch`, buildReport);
