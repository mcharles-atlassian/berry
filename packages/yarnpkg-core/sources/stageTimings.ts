import fs            from 'fs';
import {performance} from 'perf_hooks';

/**
 * One switch for the three sets of opt-in install diagnostics (`installProfile`,
 * `diagUtils`, `fetchDiagnostics`): `AFM_YARN_STAGE_TIMINGS=<file>` turns all of
 * them on and has the process that runs the install write a single JSON file
 * when it exits, with one section per set. Without it nothing here runs.
 *
 * It isn't a `YARN_*` variable on purpose: those are settings, which are part
 * of what decides whether an install can be skipped.
 */
const outputPath = process.env.AFM_YARN_STAGE_TIMINGS;

export const enabled = typeof outputPath === `string` && outputPath.length > 0;

// Build scripts may run Yarn themselves; those processes must not overwrite the file of the install that started them
delete process.env.AFM_YARN_STAGE_TIMINGS;

const sections = new Map<string, () => unknown>();

let installStartedAt: number | null = null;

/** Adds a section to the file; `build` is called when the process exits. */
export function register(name: string, build: () => unknown) {
  if (!enabled)
    return;

  sections.set(name, build);
}

/** Only processes that run an install write the file (`yarn --version` and friends don't). */
export function markInstall() {
  if (!enabled || installStartedAt !== null)
    return;

  installStartedAt = performance.now();
}

if (enabled) {
  process.on(`exit`, code => {
    if (installStartedAt === null)
      return;

    try {
      const report: Record<string, unknown> = {
        kind: `afm-yarn-stage-timings`,
        version: 1,
        pid: process.pid,
        argv: process.argv.slice(2),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        exitCode: code,
        // Milliseconds since the process started (the clock every section uses is `performance.now()`)
        installStartedAt,
        exitAt: performance.now(),
        timeOrigin: performance.timeOrigin,
      };

      for (const [name, build] of sections)
        report[name] = build();

      fs.writeFileSync(outputPath!, `${JSON.stringify(report)}\n`);
    } catch {
      // Diagnostics must never fail an install
    }
  });
}
