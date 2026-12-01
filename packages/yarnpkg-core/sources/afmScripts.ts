// A fast path for `yarn run <name>`, `yarn <name>` and `yarn workspace <workspace> <name>` (AFM).
//
// The normal path loads the whole project and restores the install state before it runs anything (about 3.5 s
// in AFM, up to 15 s when the lockfile changed since the last install). Most of that is only used to find the
// workspace and the binaries its dependencies expose. The fast path finds both without a project:
//
//   - the workspace: the nearest folder with a package.json (as `Project.find` does), which must be one of the
//     `name@workspace:path` resolutions in yarn.lock, under the same name;
//   - its binaries: its own `bin` entries and those of its dependencies and devDependencies, each dependency found
//     where Node finds it from the workspace (which is where the node-modules linker placed it for that
//     workspace).
//
// So it only applies with `nodeLinker: node-modules` (RunCommand checks).
//
// Everything after that is Yarn's own code: `makeScriptEnv` for the environment (with the plugins'
// `setupScriptEnvironment` hooks), the same PATH wrappers, the plugins' `wrapScriptExecution` hooks, and
// `@yarnpkg/shell` to run the script, so shell semantics, argument handling and globbing are unchanged.
// Anything the fast path cannot place takes the normal path. The hooks get a minimal project: if a hook reads
// anything it does not hold before the script starts, the command takes the normal path too.
//
// Switches (environment, not `YARN_*`, which Yarn reads as settings and rejects when unknown):
//   AFM_YARN_SCRIPTS=1 (or 0)       turn the fast path on (off); the default is AFM_SCRIPTS_DEFAULT
//   AFM_YARN_SCRIPTS_EXPLAIN=1      print the decision as one JSON line on stderr and exit 0 without running
//   AFM_YARN_SCRIPTS_LOG=<file>     append the decision as one JSON line to <file>, then run

import {Filename, NativePath, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import {parseShell}                                           from '@yarnpkg/parsers';
import type {ShellLine}                                       from '@yarnpkg/parsers';
import {execute, globUtils}                                   from '@yarnpkg/shell';
import fs                                                     from 'fs';
import path                                                   from 'path';
import {Readable, Writable}                                   from 'stream';

import type {Configuration}                                   from './Configuration';
import {Manifest}                                             from './Manifest';
import type {Project}                                         from './Project';
import * as execUtils                                         from './execUtils';
import * as miscUtils                                         from './miscUtils';
import * as scriptUtils                                       from './scriptUtils';
import * as structUtils                                       from './structUtils';
import type {Locator}                                         from './types';

export const AFM_SCRIPTS_ENV = `AFM_YARN_SCRIPTS`;
export const AFM_SCRIPTS_EXPLAIN_ENV = `AFM_YARN_SCRIPTS_EXPLAIN`;
export const AFM_SCRIPTS_LOG_ENV = `AFM_YARN_SCRIPTS_LOG`;

/** Whether the fast path is on when AFM_YARN_SCRIPTS is not set (a test bundle flips this) */
export const AFM_SCRIPTS_DEFAULT = true;

export function afmScriptsEnabled(env: NodeJS.ProcessEnv = process.env) {
  const value = env[AFM_SCRIPTS_ENV];
  if (value === `1`)
    return true;
  if (value === `0`)
    return false;
  return AFM_SCRIPTS_DEFAULT;
}

export function afmScriptsExplain(env: NodeJS.ProcessEnv = process.env) {
  return env[AFM_SCRIPTS_EXPLAIN_ENV] === `1`;
}

// --- Workspaces from yarn.lock ---------------------------------------------------------------------------

export type LockedWorkspace = {
  /** the workspace's name as yarn.lock records it (`@scope/name`) */
  name: string;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  cwd: NativePath;
};

export type LockedWorkspaces = {
  projectCwd: NativePath;
  byCwd: Map<NativePath, LockedWorkspace>;
  byName: Map<string, LockedWorkspace>;
};

const lockfileCache = new Map<NativePath, LockedWorkspaces | null>();

/** The workspaces of the last install: every `resolution: "<name>@workspace:<path>"` line of yarn.lock */
export function readLockedWorkspaces(projectCwd: NativePath): LockedWorkspaces | null {
  const cached = lockfileCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let lock: string | null = null;
  try {
    lock = fs.readFileSync(path.join(projectCwd, Filename.lockfile), `utf8`);
  } catch {}

  let result: LockedWorkspaces | null = null;
  if (lock !== null) {
    result = {projectCwd, byCwd: new Map(), byName: new Map()};
    const re = /^ {2}resolution: "?((?:@[^@/"\s]+\/)?[^@"\s]+)@workspace:([^"\n]+?)"?$/gm;
    for (let m = re.exec(lock); m !== null; m = re.exec(lock)) {
      const [, name, rel] = m;
      const relativeCwd = (rel === `.` ? PortablePath.dot : rel) as PortablePath;
      const cwd = relativeCwd === PortablePath.dot ? projectCwd : path.join(projectCwd, npath.fromPortablePath(relativeCwd));
      const workspace = {name, relativeCwd, cwd};
      result.byCwd.set(cwd, workspace);
      result.byName.set(name, workspace);
    }
  }

  lockfileCache.set(projectCwd, result);
  return result;
}

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, `utf8`));
  } catch {
    return null;
  }
};

export type FastWorkspace = LockedWorkspace & {
  manifestPath: NativePath;
  raw: {[key: string]: any};
  scripts: Map<string, string>;
  locator: Locator;
};

/** A locked workspace whose package.json still has the locked name, with its scripts as Manifest reads them */
function loadWorkspace(locked: LockedWorkspace): FastWorkspace | null {
  const manifestPath = path.join(locked.cwd, Filename.manifest);
  const raw = readJson(manifestPath);
  if (raw === null || typeof raw !== `object` || raw.name !== locked.name)
    return null;

  let ident;
  try {
    ident = structUtils.parseIdent(locked.name);
  } catch {
    return null;
  }

  const scripts = new Map<string, string>();
  if (raw.scripts && typeof raw.scripts === `object`)
    for (const [key, value] of Object.entries(raw.scripts))
      if (typeof value === `string`)
        scripts.set(key, value);

  return {...locked, manifestPath, raw, scripts, locator: structUtils.makeLocator(ident, `workspace:${locked.relativeCwd}`)};
}

/** `Project.find`'s package folder: the nearest folder with a package.json, from the starting folder up to the project */
export function findPackageCwd(startingCwd: NativePath, projectCwd: NativePath): NativePath {
  let current = path.resolve(startingCwd);
  for (;;) {
    if (fs.existsSync(path.join(current, Filename.manifest)))
      return current;
    if (current === projectCwd || path.dirname(current) === current)
      return projectCwd;
    current = path.dirname(current);
  }
}

// --- Binaries -------------------------------------------------------------------------------------------

export type FastBinaries = Map<string, [null, NativePath, boolean]>;

const binariesCache = new Map<NativePath, FastBinaries>();

const loadManifest = (manifestPath: string): Manifest | null => {
  const raw = readJson(manifestPath);
  if (raw === null || typeof raw !== `object`)
    return null;

  const manifest = new Manifest();
  try {
    manifest.load(raw);
  } catch {
    return null;
  }
  return manifest;
};

/**
 * Where Node (and so the node-modules hoister's layout) finds `name` from `fromCwd`, up to the project root. A folder
 * whose package.json names another package is skipped: leftovers of older installs (or other package managers) that
 * Yarn's own install state does not know about.
 */
function findDependencyFolder(name: string, expectedNames: Set<string>, fromCwd: NativePath, projectCwd: NativePath): {folder: NativePath, manifest: Manifest} | null {
  for (let dir = fromCwd; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, `node_modules`, name);
    const manifest = fs.existsSync(path.join(candidate, Filename.manifest)) ? loadManifest(path.join(candidate, Filename.manifest)) : null;
    if (manifest !== null && manifest.name !== null && expectedNames.has(structUtils.stringifyIdent(manifest.name)))
      return {folder: candidate, manifest};
    if (dir === projectCwd || path.dirname(dir) === dir)
      return null;
  }
}

const aliasTarget = (range: unknown) => typeof range === `string` ? range.match(/^npm:((?:@[^/@]+\/)?[^@/]+)@/)?.[1] ?? null : null;

/**
 * The packages a dependency may install: itself, or the target of an `npm:<name>@<range>` alias in its range, in
 * the range AFM's root-protocol plugin gives a `root:` range (the product folder's resolutions, dependencies,
 * devDependencies, then the AFM root's), or in a root resolution for its name (which applies to every range).
 */
function expectedPackageNames(name: string, range: string, workspace: FastWorkspace, projectCwd: NativePath) {
  const names = new Set([name]);
  const add = (candidate: unknown) => {
    const target = aliasTarget(candidate);
    if (target !== null) {
      names.add(target);
    }
  };

  const pick = (raw: any) => raw?.resolutions?.[name] ?? raw?.dependencies?.[name] ?? raw?.devDependencies?.[name];
  const rootRaw = readJson(path.join(projectCwd, Filename.manifest));

  add(range);
  add(rootRaw?.resolutions?.[name]);
  if (range.startsWith(`root:`)) {
    const product = rootRaw?.name === `atlassian-frontend-monorepo`
      ? readJson(path.join(projectCwd, workspace.relativeCwd.split(`/`)[0], Filename.manifest))
      : null;
    add(pick(product) ?? pick(rootRaw));
  }

  return names;
}

/**
 * getPackageAccessibleBinaries for a workspace, without the project: its own bins, then those of each dependency
 * and devDependency (in the install state's order, sorted by `name@`; a later one wins a name), each dependency
 * found where Node finds it from the workspace. Dependencies that are not installed are skipped, as Yarn skips them.
 */
export function resolveWorkspaceBinaries(workspace: FastWorkspace, projectCwd: NativePath): FastBinaries {
  const cached = binariesCache.get(workspace.cwd);
  if (cached)
    return cached;

  const binaries: FastBinaries = new Map();
  const addBins = (manifest: Manifest, location: NativePath) => {
    for (const [name, target] of manifest.bin) {
      const binaryPath = path.resolve(location, npath.fromPortablePath(target));
      binaries.set(name, [null, binaryPath, scriptUtils.isNodeScript(npath.toPortablePath(binaryPath))]);
    }
  };

  const own = loadManifest(workspace.manifestPath);
  if (own !== null) {
    addBins(own, workspace.cwd);

    // the order of the workspace's package in the install state (sorted by `name@`); a later binary wins a name
    const dependencies = new Map([...own.dependencies, ...own.devDependencies]);
    for (const descriptor of miscUtils.sortMap(dependencies.values(), descriptor => `${structUtils.stringifyIdent(descriptor)}@`)) {
      const name = structUtils.stringifyIdent(descriptor);
      const found = findDependencyFolder(name, expectedPackageNames(name, descriptor.range, workspace, projectCwd), workspace.cwd, projectCwd);
      if (found === null || found.manifest.bin.size === 0)
        continue;

      const {folder, manifest} = found;

      // workspaces are linked into node_modules; Yarn locates them at their own folder
      let location = folder;
      try {
        if (fs.lstatSync(folder).isSymbolicLink()) {
          location = fs.realpathSync(folder);
        }
      } catch {}

      addBins(manifest, location);
    }
  }

  binariesCache.set(workspace.cwd, binaries);
  return binaries;
}

// --- Decision -------------------------------------------------------------------------------------------

export type FastPlan =
  | {path: `fast`, kind: `script`, workspace: FastWorkspace, scriptName: string, script: string}
  | {path: `fast`, kind: `colon`, workspace: FastWorkspace, scriptName: string, script: string}
  | {path: `fast`, kind: `bin`, workspace: FastWorkspace, binName: string, binaryPath: NativePath, isScript: boolean}
  | {path: `normal`, reason: string};

export type DecideOptions = {
  projectCwd: NativePath;
  startingCwd: NativePath;
  name: string;
};

/** What `yarn run <name>` does, worked out without the project; mirrors RunCommand.execute's order */
export function decideRun({projectCwd, startingCwd, name}: DecideOptions): FastPlan {
  const locked = readLockedWorkspaces(projectCwd);
  if (locked === null)
    return {path: `normal`, reason: `no-lockfile`};

  // Yarn needs the linker's state to find any binary, and stops with "running an install might help" without it
  if (!fs.existsSync(path.join(projectCwd, `node_modules/.yarn-state.yml`)))
    return {path: `normal`, reason: `not-installed`};

  const packageCwd = findPackageCwd(startingCwd, projectCwd);
  const lockedWorkspace = locked.byCwd.get(packageCwd);
  if (!lockedWorkspace)
    return {path: `normal`, reason: `not-a-locked-workspace`};

  const workspace = loadWorkspace(lockedWorkspace);
  if (workspace === null)
    return {path: `normal`, reason: `workspace-changed-since-install`};

  // 1. the workspace's own script
  const script = workspace.scripts.get(name);
  if (typeof script !== `undefined`)
    return {path: `fast`, kind: `script`, workspace, scriptName: name, script};

  // 2. a binary of the workspace or one of its dependencies
  const binary = resolveWorkspaceBinaries(workspace, projectCwd).get(name);
  if (binary)
    return {path: `fast`, kind: `bin`, workspace, binName: name, binaryPath: binary[1], isScript: binary[2]};

  // 3. a script with a colon defined by exactly one workspace of the project
  if (name.includes(`:`)) {
    const index = colonScriptIndex(locked);
    if (index === null)
      return {path: `normal`, reason: `workspace-changed-since-install`};

    const candidates = index.get(name) ?? [];
    if (candidates.length === 1)
      return {path: `fast`, kind: `colon`, workspace: candidates[0], scriptName: name, script: candidates[0].scripts.get(name)!};

    return {path: `normal`, reason: candidates.length === 0 ? `not-found` : `colon-ambiguous`};
  }

  return {path: `normal`, reason: `not-found`};
}

const colonIndexCache = new Map<NativePath, Map<string, Array<FastWorkspace>> | null>();

/** Every locked workspace's scripts with a colon in the name (null if a workspace changed since the install) */
function colonScriptIndex(locked: LockedWorkspaces) {
  const cached = colonIndexCache.get(locked.projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let index: Map<string, Array<FastWorkspace>> | null = new Map();
  for (const other of locked.byCwd.values()) {
    const loaded = loadWorkspace(other);
    if (loaded === null) {
      index = null;
      break;
    }
    for (const scriptName of loaded.scripts.keys()) {
      if (scriptName.includes(`:`)) {
        miscUtils.getArrayWithDefault(index, scriptName).push(loaded);
      }
    }
  }

  colonIndexCache.set(locked.projectCwd, index);
  return index;
}

/** What `yarn workspace <name> ...` runs in, without the project */
export function decideWorkspace({projectCwd, startingCwd, name}: DecideOptions): {path: `fast`, cwd: NativePath} | {path: `normal`, reason: string} {
  const locked = readLockedWorkspaces(projectCwd);
  if (locked === null)
    return {path: `normal`, reason: `no-lockfile`};

  // Yarn refuses `yarn workspace` outside a workspace
  const cwdWorkspace = locked.byCwd.get(findPackageCwd(startingCwd, projectCwd));
  if (!cwdWorkspace || loadWorkspace(cwdWorkspace) === null)
    return {path: `normal`, reason: `cwd-not-a-locked-workspace`};

  const target = locked.byName.get(name);
  if (!target)
    return {path: `normal`, reason: `workspace-not-locked`};

  if (loadWorkspace(target) === null)
    return {path: `normal`, reason: `workspace-changed-since-install`};

  return {path: `fast`, cwd: target.cwd};
}

// --- The minimal project the hooks see --------------------------------------------------------------------

/** Thrown when a hook reads a part of the project the fast path does not hold */
export class FastPathStubAccess extends Error {
  constructor(public property: string) {
    super(`The AFM script fast path has no ${property}`);
  }
}

const guard = <T extends object>(what: string, target: T): T => new Proxy(target, {
  get(object, property, receiver) {
    if (typeof property === `symbol` || property === `then` || property === `toJSON` || property in object)
      return Reflect.get(object, property, receiver);
    throw new FastPathStubAccess(`${what}.${property}`);
  },
});

function makeProjectStub(configuration: Configuration, projectCwd: NativePath, workspace: FastWorkspace): Project {
  const workspaceStub = (ws: FastWorkspace, project: any) => guard(`workspace`, {
    project,
    cwd: npath.toPortablePath(ws.cwd),
    relativeCwd: ws.relativeCwd,
    anchoredLocator: ws.locator,
    locator: ws.locator,
    manifest: guard(`manifest`, {
      raw: ws.raw,
      name: ws.locator,
      version: typeof ws.raw.version === `string` ? ws.raw.version : null,
      scripts: ws.scripts,
    }),
  });

  const project: any = {
    cwd: npath.toPortablePath(projectCwd),
    configuration,
  };

  const target = workspaceStub(workspace, null);
  const rootLocked = readLockedWorkspaces(projectCwd)?.byCwd.get(projectCwd);
  const rootLoaded = rootLocked ? loadWorkspace(rootLocked) : null;
  const root = rootLoaded ? workspaceStub(rootLoaded, null) : null;

  project.topLevelWorkspace = root ?? guard(`topLevelWorkspace`, {});
  project.tryWorkspaceByLocator = (locator: Locator) => {
    if (locator.locatorHash === workspace.locator.locatorHash)
      return target;
    if (rootLoaded && root && locator.locatorHash === rootLoaded.locator.locatorHash)
      return root;
    throw new FastPathStubAccess(`project.tryWorkspaceByLocator(other)`);
  };
  project.tryWorkspaceByIdent = () => {
    throw new FastPathStubAccess(`project.tryWorkspaceByIdent`);
  };

  const guarded = guard(`project`, project);
  (target as any).project = guarded;
  if (root)
    (root as any).project = guarded;

  return guarded;
}

// --- Running ------------------------------------------------------------------------------------------------

export type ExecuteFastOptions = {
  configuration: Configuration;
  projectCwd: NativePath;
  /** the command's cwd (binaries run there, as `yarn <bin>` does) */
  cwd: NativePath;
  args: Array<string>;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
};

/** Thrown when the fast path gave up before the script started; the caller takes the normal path */
export class FastPathNotStarted extends Error {
  constructor(public reason: string) {
    super(`The AFM script fast path did not start: ${reason}`);
  }
}

/**
 * Runs a fast plan as executePackageScript (script, colon) or executePackageAccessibleBinary (bin) would, with
 * the project replaced by what the plan holds. Throws FastPathNotStarted if a hook needs more than that before
 * anything ran.
 */
export async function executeFastPlan(plan: FastPlan & {path: `fast`}, {configuration, projectCwd, cwd, args, stdin, stdout, stderr}: ExecuteFastOptions): Promise<number> {
  let started = false;

  try {
    return await xfs.mktempPromise(async binFolder => {
      const project = makeProjectStub(configuration, projectCwd, plan.workspace);
      const locator = plan.workspace.locator;
      const binaries = resolveWorkspaceBinaries(plan.workspace, projectCwd) as unknown as scriptUtils.PackageAccessibleBinaries;

      if (plan.kind === `bin`) {
        const env = await scriptUtils.makeScriptEnv({project, locator, binFolder});
        await scriptUtils.installBinaries(env.BERRY_BIN_FOLDER as PortablePath, binaries);

        started = true;
        const result = plan.isScript
          ? await execUtils.pipevp(process.execPath, [plan.binaryPath, ...args], {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr})
          : await execUtils.pipevp(plan.binaryPath, args, {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr});

        return result.code;
      }

      const env = await scriptUtils.makeScriptEnv({project, locator, binFolder, lifecycleScript: plan.scriptName});
      await scriptUtils.installBinaries(binFolder, binaries);

      const realCwd = ppath.dirname(await xfs.realpathPromise(npath.toPortablePath(plan.workspace.manifestPath)));
      const script = plan.script;

      const realExecutor = async () => {
        started = true;
        return await execute(script, args, {cwd: realCwd, env, stdin, stdout, stderr});
      };

      const executor = await configuration.reduceHook(hooks => {
        return hooks.wrapScriptExecution;
      }, realExecutor, project, locator, plan.scriptName, {
        script, args, cwd: realCwd, env, stdin, stdout, stderr,
      });

      return await executor();
    });
  } catch (error) {
    if (error instanceof FastPathStubAccess && !started)
      throw new FastPathNotStarted(`hook-needs-${error.property}`);
    throw error;
  }
}

// --- Explain and log --------------------------------------------------------------------------------------

export type FastDecisionRecord = {
  name: string;
  initCwd: NativePath;
  args: Array<string>;
  path: `fast` | `normal`;
  reason: string;
  kind?: `script` | `colon` | `bin`;
  script?: string;
  cwd?: NativePath;
  bin?: NativePath;
};

export function describeFastPlan(plan: FastPlan, {name, initCwd, args}: {name: string, initCwd: NativePath, args: Array<string>}): FastDecisionRecord {
  if (plan.path === `normal`)
    return {name, initCwd, args, path: `normal`, reason: plan.reason};

  if (plan.kind === `bin`)
    return {name, initCwd, args, path: `fast`, reason: plan.kind, kind: plan.kind, script: plan.binName, cwd: initCwd, bin: plan.binaryPath};

  return {name, initCwd, args, path: `fast`, reason: plan.kind, kind: plan.kind, script: plan.script, cwd: plan.workspace.cwd};
}

export function logDecision(record: object, env: NodeJS.ProcessEnv = process.env) {
  // TEST ONLY (AFM CI trial): one marker line per decision on stderr, read back from the step logs
  // only for calls a step makes itself: a script's own nested `yarn` (npm_lifecycle_event set) may have its stderr checked
  if (env.CI && !env.npm_lifecycle_event)
    process.stderr.write(`[afm-yarn-scripts] ${JSON.stringify({step: env.BITBUCKET_STEP_UUID, ...record})}\n`);

  const file = env[AFM_SCRIPTS_LOG_ENV];
  if (!file)
    return;

  try {
    fs.appendFileSync(file, `${JSON.stringify({time: new Date().toISOString(), pid: process.pid, ...record})}\n`);
  } catch {}
}

export type NormalPlanRecord = {
  kind: `script` | `bin` | `colon` | `missing` | `error`;
  cwd: NativePath | null;
  script: string | null;
  args: Array<string>;
  bin: NativePath | null;
  colonTarget: NativePath | null;
  error: string | null;
  /** the binaries the script sees, as name -> path, for comparisons (not printed by EXPLAIN) */
  binaries?: Map<string, NativePath>;
};

/**
 * What RunCommand's normal path would run for `name` (no -T / -B / --inspect / --require), without running it.
 * Mirrors run.ts: the package's script, then its accessible binaries, then a colon script defined once.
 */
export async function planNormalRun(project: Project, {startingCwd, name, args, binariesCache}: {startingCwd: NativePath, name: string, args: Array<string>, binariesCache?: Map<string, scriptUtils.PackageAccessibleBinaries>}): Promise<NormalPlanRecord> {
  const accessibleBinaries = async (locator: Locator) => {
    let binaries = binariesCache?.get(locator.locatorHash);
    if (!binaries) {
      binaries = await scriptUtils.getPackageAccessibleBinaries(locator, {project});
      binariesCache?.set(locator.locatorHash, binaries);
    }
    return binaries;
  };

  const blank = {args, bin: null, colonTarget: null, error: null, cwd: null, script: null};

  const projectCwd = npath.fromPortablePath(project.cwd);
  const packageCwd = findPackageCwd(startingCwd, projectCwd);

  const workspace = project.tryWorkspaceByCwd(npath.toPortablePath(packageCwd));
  let locator: Locator;
  if (workspace) {
    locator = workspace.anchoredLocator;
  } else {
    const found = await project.findLocatorForLocation(`${npath.toPortablePath(packageCwd)}/` as PortablePath, {strict: true});
    if (!found)
      return {...blank, kind: `error`, error: `no-workspace-or-package-at-${packageCwd}`};
    locator = found;
  }

  const realCwdOf = async (cwd: PortablePath) => npath.fromPortablePath(ppath.dirname(await xfs.realpathPromise(ppath.join(cwd, Filename.manifest))));

  if (await scriptUtils.hasPackageScript(locator, name, {project})) {
    if (!workspace)
      return {...blank, kind: `error`, error: `script-of-a-dependency`};
    const binaries = await accessibleBinaries(locator);
    return {...blank, kind: `script`, cwd: await realCwdOf(workspace.cwd), script: workspace.manifest.scripts.get(name)!, binaries: new Map([...binaries].map(([k, v]) => [k, v[1]] as const))};
  }

  const binaries = await accessibleBinaries(locator);
  const binary = binaries.get(name);
  if (binary)
    return {...blank, kind: `bin`, cwd: startingCwd, script: name, bin: binary[1], binaries: new Map([...binaries].map(([k, v]) => [k, v[1]] as const))};

  if (workspace && name.includes(`:`)) {
    const candidates = project.workspaces.filter(ws => ws.manifest.scripts.has(name));
    if (candidates.length === 1) {
      const target = candidates[0];
      const targetBinaries = await accessibleBinaries(target.anchoredLocator);
      return {...blank, kind: `colon`, cwd: await realCwdOf(target.cwd), colonTarget: npath.fromPortablePath(target.cwd), script: target.manifest.scripts.get(name)!, binaries: new Map([...targetBinaries].map(([k, v]) => [k, v[1]] as const))};
    }
  }

  return {...blank, kind: `missing`};
}

// --- Helpers for comparisons ------------------------------------------------------------------------------

const SHELL_BUILTINS = new Set([`cd`, `pwd`, `:`, `true`, `false`, `exit`, `echo`, `sleep`, `unset`]);
const PATH_WRAPPERS = new Set([`node`, `run`, `yarn`, `yarnpkg`, `node-gyp`]);

/** The first command word of a script, when it is plain text */
export function firstCommandWord(script: string): string | null {
  let ast: ShellLine;
  try {
    ast = parseShell(script, {isGlobPattern: globUtils.isGlobPattern});
  } catch {
    return null;
  }

  const chain = ast[0]?.command.chain;
  if (!chain || chain.type !== `command`)
    return null;

  for (const arg of chain.args) {
    if (arg.type !== `argument`)
      continue;
    if (!arg.segments.every(segment => segment.type === `text`))
      return null;
    return arg.segments.map(segment => (segment as {text: string}).text).join(``);
  }

  return null;
}

/** Where a command word resolves for a script that sees `binaries` in its bin folder, then the inherited PATH */
export function resolveCommandWord(word: string, {cwd, binaries, inheritedPath = process.env.PATH ?? ``}: {cwd: NativePath, binaries: Map<string, NativePath>, inheritedPath?: string}): string | null {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };

  if (word.includes(`/`))
    return real(path.resolve(cwd, word));
  if (SHELL_BUILTINS.has(word))
    return `builtin:${word}`;

  const binary = binaries.get(word);
  if (binary)
    return real(binary);
  if (PATH_WRAPPERS.has(word))
    return `wrapper:${word}`;

  for (const dir of inheritedPath.split(path.delimiter)) {
    if (dir === ``)
      continue;
    const candidate = path.join(dir, word);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return real(candidate);
      }
    } catch {}
  }

  return null;
}
