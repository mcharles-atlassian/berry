import {BaseCommand}                                 from '@yarnpkg/cli';
import {Configuration, Project, afmScripts}          from '@yarnpkg/core';
import {scriptUtils, structUtils}                    from '@yarnpkg/core';
import {NativePath, npath, ppath, xfs}               from '@yarnpkg/fslib';
import {Command, Option}                             from 'clipanion';
import fs                                            from 'fs';

type Entry = {
  id: string;
  kind: `run` | `workspace`;
  projectCwd: NativePath;
  cwd: NativePath;
  name: string;
  args?: Array<string>;
  workspace?: string;
};

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

// Uses Yarn's own shell for both paths, so arguments are handled the same way by construction; recorded anyway
const appendsArgs = (script: string, args: Array<string>) => args.length > 0 && !/\$(?:\{)?[@*#0-9]/.test(script);

/**
 * Prints, for each `yarn run` / `yarn workspace` invocation of a corpus, what the AFM fast path would run and what
 * Yarn's normal path would run, loading the project once. A comparison tool, not for everyday use.
 */
// eslint-disable-next-line arca/no-default-export
export default class AfmScriptsExplainCommand extends BaseCommand {
  static paths = [
    [`afm-scripts`, `explain`],
  ];

  static usage = Command.Usage({
    description: `compare the AFM script fast path with the normal path over a corpus (JSON lines)`,
  });

  from = Option.String(`--from`, {description: `First corpus line (0-based)`});
  to = Option.String(`--to`, {description: `Line after the last corpus line`});

  corpus = Option.String();
  out = Option.String();

  async execute() {
    const configuration = await Configuration.find(this.context.cwd, this.context.plugins);
    const {project} = await Project.find(configuration, this.context.cwd);
    await project.restoreInstallState();

    const projectCwd = npath.fromPortablePath(project.cwd);
    const lines = fs.readFileSync(this.corpus, `utf8`).split(`\n`).filter(line => line.trim() !== ``);
    const selected = lines.slice(this.from ? Number(this.from) : 0, this.to ? Number(this.to) : lines.length);

    const binariesCache = new Map<string, scriptUtils.PackageAccessibleBinaries>();
    const binsDiffCache = new Map<string, object>();
    const out = fs.openSync(this.out, `w`);

    let done = 0;
    let skipped = 0;

    for (const line of selected) {
      const entry = JSON.parse(line) as Entry;
      if (entry.projectCwd !== projectCwd) {
        skipped += 1;
        continue;
      }

      let result: object;
      try {
        result = await this.explainEntry(project, projectCwd, entry, binariesCache, binsDiffCache);
      } catch (error) {
        result = {id: entry.id, fast: null, normal: {kind: `error`, error: String(error?.message ?? error)}};
      }

      fs.writeSync(out, `${JSON.stringify(result)}\n`);
      done += 1;
    }

    fs.closeSync(out);
    this.context.stdout.write(`${JSON.stringify({done, skipped})}\n`);
    return 0;
  }

  async explainEntry(project: Project, projectCwd: NativePath, entry: Entry, binariesCache: Map<string, scriptUtils.PackageAccessibleBinaries>, binsDiffCache: Map<string, object>) {
    let name = entry.name;
    let args = entry.args ?? [];

    let fastCwd: NativePath | null = entry.cwd;
    let normalCwd: NativePath | null = entry.cwd;
    let fastWorkspaceReason: string | null = null;
    let normalError: string | null = null;

    if (entry.kind === `workspace`) {
      const decision = afmScripts.decideWorkspace({projectCwd, startingCwd: entry.cwd, name: entry.workspace!});
      if (decision.path === `fast`) {
        fastCwd = decision.cwd;
      } else {
        fastCwd = null;
        fastWorkspaceReason = `workspace:${decision.reason}`;
      }

      const cwdWorkspace = project.tryWorkspaceByCwd(npath.toPortablePath(afmScripts.findPackageCwd(entry.cwd, projectCwd)));
      const target = project.tryWorkspaceByIdent(structUtils.parseIdent(entry.workspace!));
      if (!cwdWorkspace) {
        normalCwd = null;
        normalError = `workspace-required`;
      } else if (!target) {
        normalCwd = null;
        normalError = `workspace-not-found`;
      } else {
        normalCwd = npath.fromPortablePath(target.cwd);
      }

      if (name === `run`) {
        name = args[0];
        args = args.slice(1);
      }
    }

    const normal: any = normalCwd === null
      ? {kind: `error`, cwd: null, script: null, args, bin: null, colonTarget: null, error: normalError}
      : await afmScripts.planNormalRun(project, {startingCwd: normalCwd, name, args, binariesCache});

    const plan = fastCwd === null
      ? {path: `normal` as const, reason: fastWorkspaceReason!}
      : afmScripts.decideRun({projectCwd, startingCwd: fastCwd, name});

    let fast: any;
    let bins: object | null = null;

    if (plan.path === `normal`) {
      fast = {path: `normal`, reason: plan.reason, kind: null, cwd: null, script: null, appendArgs: null, args, bin: null, resolved: null};
    } else {
      const fastBinaries = new Map([...afmScripts.resolveWorkspaceBinaries(plan.workspace, projectCwd)].map(([k, v]) => [k, v[1]] as const));

      if (plan.kind === `bin`) {
        fast = {path: `fast`, reason: plan.kind, kind: `bin`, cwd: fastCwd, script: plan.binName, appendArgs: false, args, bin: real(plan.binaryPath), resolved: real(plan.binaryPath)};
      } else {
        const cwd = npath.fromPortablePath(ppath.dirname(await xfs.realpathPromise(npath.toPortablePath(plan.workspace.manifestPath))));
        const word = afmScripts.firstCommandWord(plan.script);
        fast = {
          path: `fast`,
          reason: plan.kind,
          kind: plan.kind,
          cwd,
          script: plan.script,
          appendArgs: appendsArgs(plan.script, args),
          args,
          bin: null,
          resolved: word === null ? null : afmScripts.resolveCommandWord(word, {cwd, binaries: fastBinaries}),
        };
      }

      if (normal.binaries) {
        const key = `${plan.workspace.cwd}\0${normal.cwd}\0${normal.kind}`;
        bins = binsDiffCache.get(key) ?? null;
        if (bins === null) {
          const normalBinaries: Map<string, NativePath> = normal.binaries;
          const onlyFast = [...fastBinaries.keys()].filter(k => !normalBinaries.has(k));
          const onlyNormal = [...normalBinaries.keys()].filter(k => !fastBinaries.has(k));
          const differ = [...fastBinaries.keys()].filter(k => normalBinaries.has(k) && real(fastBinaries.get(k)!) !== real(normalBinaries.get(k)!));
          bins = {fastCount: fastBinaries.size, normalCount: normalBinaries.size, onlyFast: onlyFast.slice(0, 20), onlyFastCount: onlyFast.length, onlyNormal: onlyNormal.slice(0, 20), onlyNormalCount: onlyNormal.length, differ: differ.slice(0, 50).map(k => ({name: k, fast: real(fastBinaries.get(k)!), normal: real(normalBinaries.get(k)!)})), differCount: differ.length};
          binsDiffCache.set(key, bins);
        }
      }
    }

    if (normal.kind === `script` || normal.kind === `colon`) {
      const word = afmScripts.firstCommandWord(normal.script);
      normal.appendArgs = appendsArgs(normal.script, args);
      normal.resolved = word === null ? null : afmScripts.resolveCommandWord(word, {cwd: normal.cwd, binaries: normal.binaries ?? new Map()});
    } else if (normal.kind === `bin`) {
      normal.appendArgs = false;
      normal.bin = real(normal.bin);
      normal.resolved = normal.bin;
    } else {
      normal.appendArgs = null;
      normal.resolved = null;
    }

    delete normal.binaries;

    return {id: entry.id, fast, normal, bins};
  }
}
