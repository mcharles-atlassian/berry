import fs            from 'fs';
import path          from 'path';
import {performance} from 'perf_hooks';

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

export const enabled = typeof outputFolder === `string` && outputFolder.length > 0;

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
};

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

  try {
    return await fn();
  } finally {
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
    });
  }
}

if (enabled) {
  process.on(`exit`, () => {
    const round = (value: number) => Math.round(value * 1000) / 1000;

    try {
      fs.mkdirSync(outputFolder!, {recursive: true});
      fs.writeFileSync(path.join(outputFolder!, `${process.pid}.json`), JSON.stringify({
        pid: process.pid,
        argv: process.argv.slice(2),
        timeOrigin: performance.timeOrigin,
        exitAt: round(performance.now()),
        threadpoolSize: process.env.UV_THREADPOOL_SIZE ?? null,
        phases: phases.map(({name, start, end, eluActive, eluIdle, cpuUser, cpuSystem}) => ({
          name, start: round(start), end: round(end), eluActive: round(eluActive), eluIdle: round(eluIdle), cpuUser: round(cpuUser), cpuSystem: round(cpuSystem),
        })),
        counters: Object.fromEntries([...counters].sort()),
        slowest: slowest.map(({name, duration, detail}) => ({name, duration: round(duration), detail})),
        spans: Object.fromEntries([...spans].sort().map(([name, {starts, ends}]) => [name, {
          starts: starts.map(round),
          ends: ends.map(round),
        }])),
      }));
    } catch {
      // Diagnostics must never fail an install
    }
  });
}
