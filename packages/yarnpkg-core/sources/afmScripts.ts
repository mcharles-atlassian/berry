// `yarn run <name>`, `yarn <name>` and `yarn workspace <workspace> <name>` the way `afm run` and `afm workspace` run
// scripts, without loading the project (AFM).
//
// The normal path loads the whole project and restores the install state before it runs anything (about 3.5 s in
// AFM). With the `enableAfmScriptsFastPath` setting (plugin-essentials, off by default) these commands never load
// it. As `afm run`:
//
//   - scripts: the first package.json with that script, from the cwd up to the project root (-T: the root only);
//   - they run as `sh -c '<script> "$@"' afm-script <args...>` in that package's folder (`"$@"` is not added when the
//     script already uses it);
//   - PATH: the `node_modules/.bin` folder of each folder with a package.json from the cwd up to the project root,
//     nearest first.
//
// Where `afm run` has nothing or differs, Yarn's behaviour stays:
//
//   - binaries (`yarn <bin>`, and first on a script's PATH): the bins of the package's dependencies and
//     devDependencies, as Yarn picks them. A `.bin` folder holds the bin the hoister placed there, often another
//     package or version than the one the package depends on (AFM: playwright, jest, webpack, prettier). A name none
//     of them has comes from the `.bin` folders. Node bins run with Yarn's node (and --inspect / --require) in the cwd;
//   - a colon script that no ancestor defines runs where exactly one workspace of yarn.lock defines it;
//   - the environment is Yarn's (`makeScriptEnv`: INIT_CWD, PROJECT_CWD, npm_*, the `node` / `yarn` / `run`
//     wrappers), and plugins' `setupScriptEnvironment` and `wrapScriptExecution` hooks run with a minimal project
//     (a hook that reads more of it is an error);
//   - `yarn workspace <name> <command>` runs any Yarn command, in the folder yarn.lock gives;
//   - errors are Yarn's.
//
// As with any setting, `YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0` (or 1) overrides it for one call.

import {Filename, NativePath, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import {UsageError}                                           from 'clipanion';
import fs                                                     from 'fs';
import path                                                   from 'path';
import {Readable, Writable}                                   from 'stream';

import type {Configuration}                                   from './Configuration';
import type {Project}                                         from './Project';
import * as execUtils                                         from './execUtils';
import * as hashUtils                                         from './hashUtils';
import * as scriptUtils                                       from './scriptUtils';
import * as structUtils                                       from './structUtils';
import type {Locator}                                         from './types';

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, `utf8`));
  } catch {
    return null;
  }
};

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

// --- Packages ---------------------------------------------------------------------------------------------

export type FastPackage = {
  cwd: NativePath;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  manifestPath: NativePath;
  raw: {[key: string]: any};
  scripts: Map<string, string>;
  /** `<name>@workspace:<relativeCwd>`, named as Workspace names it (anonymous packages included) */
  locator: Locator;
};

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

/** The package.json in `cwd`, with its scripts as Manifest reads them (string values only) */
export function loadPackage(cwd: NativePath, projectCwd: NativePath): FastPackage | null {
  const manifestPath = path.join(cwd, Filename.manifest);
  const raw = readJson(manifestPath);
  if (raw === null || typeof raw !== `object` || Array.isArray(raw))
    return null;

  const relativeCwd = (npath.toPortablePath(path.relative(projectCwd, cwd)) || PortablePath.dot) as PortablePath;

  let ident = null;
  if (typeof raw.name === `string`) {
    try {
      ident = structUtils.parseIdent(raw.name);
    } catch {}
  }

  // as Workspace names a workspace without a name
  if (ident === null) {
    const candidate = cwd === projectCwd ? `root-workspace` : (path.basename(cwd) || `unnamed-workspace`);
    ident = structUtils.makeIdent(null, `${candidate}-${hashUtils.makeHash<string>(relativeCwd).substring(0, 6)}`);
  }

  const scripts = new Map<string, string>();
  if (raw.scripts && typeof raw.scripts === `object`)
    for (const [key, value] of Object.entries(raw.scripts))
      if (typeof value === `string`)
        scripts.set(key, value);

  return {cwd, relativeCwd, manifestPath, raw, scripts, locator: structUtils.makeLocator(ident, `workspace:${relativeCwd}`)};
}

// --- Binaries ---------------------------------------------------------------------------------------------

/** `afm run`'s PATH: the `node_modules/.bin` folder of each folder with a package.json from `cwd` up to the project, nearest first */
export function binFolders(cwd: NativePath, projectCwd: NativePath): Array<NativePath> {
  const folders: Array<NativePath> = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const folder = path.join(dir, `node_modules/.bin`);
    if (fs.existsSync(path.join(dir, Filename.manifest)) && fs.existsSync(folder))
      folders.push(folder);
    if (dir === projectCwd || path.dirname(dir) === dir) {
      return folders;
    }
  }
}

/** A package.json's `bin` field, as Manifest reads it */
function binEntries(raw: {[key: string]: any}): Array<[string, string]> {
  if (typeof raw.bin === `string`) {
    if (raw.bin.trim() === `` || typeof raw.name !== `string`)
      return [];
    try {
      return [[structUtils.parseIdent(raw.name).name, raw.bin]];
    } catch {
      return [];
    }
  }

  const entries: Array<[string, string]> = [];
  if (typeof raw.bin === `object` && raw.bin !== null) {
    for (const [key, value] of Object.entries(raw.bin)) {
      if (typeof value !== `string` || value.trim() === ``)
        continue;
      try {
        entries.push([structUtils.parseIdent(key).name, value]);
      } catch {}
    }
  }
  return entries;
}

const aliasTarget = (range: unknown) => typeof range === `string` ? range.match(/^npm:((?:@[^/@]+\/)?[^@/]+)@/)?.[1] ?? null : null;

const manifestCache = new Map<string, any>();
const readManifest = (p: string) => {
  if (!manifestCache.has(p))
    manifestCache.set(p, readJson(p));
  return manifestCache.get(p);
};

/**
 * The packages a dependency may install: itself, the target of an `npm:<name>@<range>` alias, the range AFM's
 * root-protocol plugin gives a `root:` range (the product folder's resolutions, dependencies, devDependencies, then
 * the AFM root's), or a root resolution for its name (which applies to every range).
 */
function expectedPackageNames(name: string, range: unknown, pkg: FastPackage, projectCwd: NativePath) {
  const names = new Set([name]);
  const add = (candidate: unknown) => {
    const target = aliasTarget(candidate);
    if (target !== null) {
      names.add(target);
    }
  };

  const pick = (raw: any) => raw?.resolutions?.[name] ?? raw?.dependencies?.[name] ?? raw?.devDependencies?.[name];
  const rootRaw = readManifest(path.join(projectCwd, Filename.manifest));

  add(range);
  add(rootRaw?.resolutions?.[name]);
  if (typeof range === `string` && range.startsWith(`root:`)) {
    const product = rootRaw?.name === `atlassian-frontend-monorepo`
      ? readManifest(path.join(projectCwd, pkg.relativeCwd.split(`/`)[0], Filename.manifest))
      : null;
    add(pick(product) ?? pick(rootRaw));
  }

  return names;
}

const yarnBinariesCache = new Map<NativePath, scriptUtils.PackageAccessibleBinaries>();

/**
 * getPackageAccessibleBinaries without the project: the package's own bins, then those of each dependency and
 * devDependency (sorted by `name@`, as in the install state; a later one wins a name), each found where Node finds it
 * from the package. A folder whose package.json names another package is skipped (leftovers Yarn doesn't know about).
 */
export function yarnBinaries(pkg: FastPackage, projectCwd: NativePath): scriptUtils.PackageAccessibleBinaries {
  const cached = yarnBinariesCache.get(pkg.cwd);
  if (cached)
    return cached;

  const binaries: scriptUtils.PackageAccessibleBinaries = new Map();
  const addBins = (raw: any, location: NativePath) => {
    for (const [name, target] of binEntries(raw)) {
      const binaryPath = path.resolve(location, target);
      binaries.set(name, [pkg.locator, binaryPath, scriptUtils.isNodeScript(npath.toPortablePath(binaryPath))]);
    }
  };

  addBins(pkg.raw, pkg.cwd);

  const ranges = new Map<string, unknown>([...Object.entries(pkg.raw.dependencies ?? {}), ...Object.entries(pkg.raw.devDependencies ?? {})]);
  for (const name of [...ranges.keys()].sort((a, b) => `${a}@` < `${b}@` ? -1 : `${a}@` > `${b}@` ? 1 : 0)) {
    const expected = expectedPackageNames(name, ranges.get(name), pkg, projectCwd);
    for (let dir = pkg.cwd; ; dir = path.dirname(dir)) {
      const folder = path.join(dir, `node_modules`, name);
      const raw = readJson(path.join(folder, Filename.manifest));
      if (raw !== null && typeof raw.name === `string` && expected.has(raw.name)) {
        if (raw.bin) {
          // workspaces are linked into node_modules; Yarn locates them at their own folder
          let location = folder;
          try {
            if (fs.lstatSync(folder).isSymbolicLink()) {
              location = fs.realpathSync(folder);
            }
          } catch {}
          addBins(raw, location);
        }
        break;
      }
      if (dir === projectCwd || path.dirname(dir) === dir) {
        break;
      }
    }
  }

  yarnBinariesCache.set(pkg.cwd, binaries);
  return binaries;
}

export type FastBinary = {binaryPath: NativePath, isNodeScript: boolean};

/** `yarn <bin>`: Yarn's binary for the package, else the first in `afm run`'s PATH folders */
export function findBinary(name: string, pkg: FastPackage, {cwd, projectCwd}: {cwd: NativePath, projectCwd: NativePath}): FastBinary | null {
  if (name === `` || name === `.` || name === `..` || name.includes(`/`) || name.includes(`\\`))
    return null;

  const binary = yarnBinaries(pkg, projectCwd).get(name);
  if (binary)
    return {binaryPath: binary[1], isNodeScript: binary[2]};

  for (const folder of binFolders(cwd, projectCwd)) {
    let binaryPath: NativePath;
    try {
      binaryPath = fs.realpathSync(path.join(folder, name));
    } catch {
      continue;
    }
    return {binaryPath, isNodeScript: scriptUtils.isNodeScript(npath.toPortablePath(binaryPath))};
  }

  return null;
}

// --- Colon scripts ----------------------------------------------------------------------------------------

const colonIndexCache = new Map<NativePath, Map<string, Array<FastPackage>>>();

/** The workspaces of yarn.lock (as their package.json now reads) that define `name` */
export function colonScriptWorkspaces(projectCwd: NativePath, name: string): Array<FastPackage> {
  let index = colonIndexCache.get(projectCwd);
  if (!index) {
    index = new Map();
    for (const locked of readLockedWorkspaces(projectCwd)?.byCwd.values() ?? []) {
      const pkg = loadPackage(locked.cwd, projectCwd);
      for (const scriptName of pkg?.scripts.keys() ?? []) {
        if (scriptName.includes(`:`)) {
          const list = index.get(scriptName) ?? [];
          list.push(pkg!);
          index.set(scriptName, list);
        }
      }
    }
    colonIndexCache.set(projectCwd, index);
  }

  return index.get(name) ?? [];
}

// --- What to run ------------------------------------------------------------------------------------------

export type FastPlan =
  | {kind: `script`, pkg: FastPackage, scriptName: string, script: string}
  | ({kind: `bin`, pkg: FastPackage, binName: string} & FastBinary)
  | {kind: `missing`, pkg: FastPackage};

export type PlanOptions = {
  projectCwd: NativePath;
  startingCwd: NativePath;
  name: string;
  /** -T: the top-level workspace only */
  topLevel?: boolean;
  /** -B: binaries only */
  binariesOnly?: boolean;
};

/** The first package.json with the script, from `startingCwd` up to the project (`afm run`'s lookup) */
export function findScript(startingCwd: NativePath, projectCwd: NativePath, name: string): FastPackage | null {
  for (let dir = path.resolve(startingCwd); ; dir = path.dirname(dir)) {
    const pkg = fs.existsSync(path.join(dir, Filename.manifest)) ? loadPackage(dir, projectCwd) : null;
    if (pkg?.scripts.has(name))
      return pkg;
    if (dir === projectCwd || path.dirname(dir) === dir) {
      return null;
    }
  }
}

/** What `yarn run <name>` runs: `afm run`'s script, else a binary of the nearest package, else a colon script defined once */
export function planRun({projectCwd, startingCwd, name, topLevel = false, binariesOnly = false}: PlanOptions): FastPlan {
  const packageCwd = topLevel ? projectCwd : findPackageCwd(startingCwd, projectCwd);
  const pkg = loadPackage(packageCwd, projectCwd);
  if (pkg === null)
    throw new UsageError(`Couldn't read ${path.join(packageCwd, Filename.manifest)}`);

  if (!binariesOnly) {
    const owner = topLevel ? (pkg.scripts.has(name) ? pkg : null) : findScript(startingCwd, projectCwd, name);
    if (owner) {
      return {kind: `script`, pkg: owner, scriptName: name, script: owner.scripts.get(name)!};
    }
  }

  const binary = findBinary(name, pkg, {cwd: topLevel ? projectCwd : startingCwd, projectCwd});
  if (binary)
    return {kind: `bin`, pkg, binName: name, ...binary};

  if (!topLevel && !binariesOnly && name.includes(`:`)) {
    const candidates = colonScriptWorkspaces(projectCwd, name);
    if (candidates.length === 1) {
      return {kind: `script`, pkg: candidates[0], scriptName: name, script: candidates[0].scripts.get(name)!};
    }
  }

  return {kind: `missing`, pkg};
}

/** The folder `yarn workspace <name>` runs in (yarn.lock, then the locked workspaces' package.json), or every name */
export function findWorkspace({projectCwd, name}: {projectCwd: NativePath, name: string}): {cwd: NativePath} | {cwd: null, names: Array<string>} {
  const locked = readLockedWorkspaces(projectCwd);
  const hit = locked?.byName.get(name);
  if (hit && readJson(path.join(hit.cwd, Filename.manifest))?.name === name)
    return {cwd: hit.cwd};

  // renamed since the last install: the package.json names it
  const names = new Set<string>();
  for (const workspace of locked?.byCwd.values() ?? []) {
    const current = readJson(path.join(workspace.cwd, Filename.manifest))?.name;
    if (current === name)
      return {cwd: workspace.cwd};
    if (typeof current === `string`) {
      names.add(current);
    }
  }

  return {cwd: null, names: [...names].sort()};
}

// --- The minimal project the hooks see --------------------------------------------------------------------

/** Thrown when a plugin hook reads a part of the project the fast path does not hold */
export class FastPathStubAccess extends UsageError {
  constructor(public property: string) {
    super(`A Yarn plugin read ${property}, which enableAfmScriptsFastPath does not provide; set YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0 for this call, or add it to the fast path's project`);
  }
}

const guard = <T extends object>(what: string, target: T): T => new Proxy(target, {
  get(object, property, receiver) {
    if (typeof property === `symbol` || property === `then` || property === `toJSON` || property in object)
      return Reflect.get(object, property, receiver);
    throw new FastPathStubAccess(`${what}.${property}`);
  },
});

function makeProjectStub(configuration: Configuration, projectCwd: NativePath, pkg: FastPackage): Project {
  const workspaceStub = (target: FastPackage) => guard(`workspace`, {
    project: null as any,
    cwd: npath.toPortablePath(target.cwd),
    relativeCwd: target.relativeCwd,
    anchoredLocator: target.locator,
    locator: target.locator,
    manifest: guard(`manifest`, {
      raw: target.raw,
      name: target.locator,
      version: typeof target.raw.version === `string` ? target.raw.version : null,
      scripts: target.scripts,
    }),
  });

  const targets = [pkg];
  const rootPkg = pkg.cwd === projectCwd ? null : loadPackage(projectCwd, projectCwd);
  if (rootPkg !== null)
    targets.push(rootPkg);

  const workspaces = targets.map(target => ({target, stub: workspaceStub(target)}));
  const root = workspaces.find(({target}) => target.cwd === projectCwd)?.stub ?? null;

  const byCwd = (cwd: PortablePath) => workspaces.find(({target}) => npath.toPortablePath(target.cwd) === cwd)?.stub;
  const byLocator = (locator: Locator) => workspaces.find(({target}) => target.locator.locatorHash === locator.locatorHash)?.stub;

  const project: any = {
    cwd: npath.toPortablePath(projectCwd),
    configuration,
    topLevelWorkspace: root ?? guard(`topLevelWorkspace`, {}),
    tryWorkspaceByLocator: (locator: Locator) => {
      const stub = byLocator(locator);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByLocator(${structUtils.stringifyLocator(locator)})`);
      return stub;
    },
    tryWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByCwd(${cwd})`);
      return stub;
    },
    getWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.getWorkspaceByCwd(${cwd})`);
      return stub;
    },
    tryWorkspaceByIdent: () => {
      throw new FastPathStubAccess(`project.tryWorkspaceByIdent`);
    },
  };

  const guarded = guard(`project`, project);
  for (const {stub} of workspaces)
    (stub as any).project = guarded;

  return guarded;
}

// --- Running ----------------------------------------------------------------------------------------------

export type ExecuteFastOptions = {
  configuration: Configuration;
  projectCwd: NativePath;
  /** the command's cwd (binaries run there, as `yarn <bin>` does) */
  cwd: NativePath;
  args: Array<string>;
  /** --inspect, --inspect-brk, --require: for node binaries, as RunCommand passes them */
  nodeArgs?: Array<string>;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
};

/** `sh -c` script: the arguments are appended as `"$@"` unless the script already uses `$@` */
export function shellScript(script: string, args: Array<string>) {
  return args.length === 0 || script.includes(`$@`) || script.includes(`\${@}`)
    ? script
    : `${script} "$@"`;
}

export async function executeFastPlan(plan: Exclude<FastPlan, {kind: `missing`}>, {configuration, projectCwd, cwd, args, nodeArgs = [], stdin, stdout, stderr}: ExecuteFastOptions): Promise<number> {
  return await xfs.mktempPromise(async binFolder => {
    const {pkg} = plan;
    const project = makeProjectStub(configuration, projectCwd, pkg);

    // PATH: Yarn's wrappers and the package's binaries (in binFolder), then `afm run`'s folders, then the inherited PATH
    const inherited = configuration.env.PATH ?? process.env.PATH;
    const baseEnv = {...configuration.env, PATH: [...binFolders(cwd, projectCwd), ...inherited ? [inherited] : []].join(npath.delimiter)};

    if (plan.kind === `bin`) {
      const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder, baseEnv});
      await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

      const result = plan.isNodeScript
        ? await execUtils.pipevp(process.execPath, [...nodeArgs, plan.binaryPath, ...args], {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr})
        : await execUtils.pipevp(plan.binaryPath, args, {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr});

      return result.code;
    }

    const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder, lifecycleScript: plan.scriptName, baseEnv});
    await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

    const scriptCwd = npath.toPortablePath(pkg.cwd);
    const {script, scriptName} = plan;

    const realExecutor = async () => {
      const result = await execUtils.pipevp(`sh`, [`-c`, shellScript(script, args), `afm-script`, ...args], {cwd: scriptCwd, env, stdin, stdout, stderr});
      return result.code;
    };

    const executor = await configuration.reduceHook(hooks => {
      return hooks.wrapScriptExecution;
    }, realExecutor, project, pkg.locator, scriptName, {
      script, args, cwd: scriptCwd, env, stdin, stdout, stderr,
    });

    return await executor();
  });
}
