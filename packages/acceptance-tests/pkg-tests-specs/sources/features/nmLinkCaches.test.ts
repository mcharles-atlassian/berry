import {Filename, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import zlib                                        from 'zlib';

const CONFIG = {
  nodeLinker: `node-modules`,
};

const DEPENDENCIES = {
  [`one-fixed-dep`]: `1.0.0`,
  [`has-bin-entries`]: `1.0.0`,
};

type Run = (...args: Array<any>) => Promise<{stdout: string}>;

// Everything below node_modules: folders, links with their targets, files with their sizes
const snapshot = async (path: PortablePath) => {
  const entries: Array<string> = [];

  const walk = async (folder: PortablePath) => {
    for (const name of (await xfs.readdirPromise(folder)).sort()) {
      const entry = ppath.join(folder, name);
      const relative = ppath.relative(path, entry);
      const stat = await xfs.lstatPromise(entry);

      if (stat.isSymbolicLink()) {
        entries.push(`${relative} -> ${await xfs.readlinkPromise(entry)}`);
      } else if (stat.isDirectory()) {
        entries.push(`${relative}/`);
        await walk(entry);
      } else {
        entries.push(`${relative} ${stat.size}`);
      }
    }
  };

  await walk(ppath.join(path, Filename.nodeModules));
  return entries;
};

const getTreeCacheFolder = (path: PortablePath) => ppath.join(path, `.yarn/global/nm-tree-cache/v1` as PortablePath);

const getTrees = async (folder: PortablePath) => {
  if (!await xfs.existsPromise(folder))
    return [];

  return (await xfs.readdirPromise(folder)).filter(name => name.endsWith(`.json.gz`) && !name.endsWith(`.remote.json.gz`));
};

// An install like the first one of a new checkout, on a machine whose global folder is left as it is. Returns the
// counters of its install profile
const reinstall = async (path: PortablePath, run: Run, env: Record<string, string> = {}) => {
  const profile = ppath.join(path, `install-profile.json` as PortablePath);

  await xfs.removePromise(ppath.join(path, Filename.nodeModules));
  await xfs.removePromise(ppath.join(path, `.yarn/install-state.gz` as PortablePath));
  await xfs.removePromise(profile);

  await run(`install`, {env: {AFM_YARN_INSTALL_PROFILE: npath.fromPortablePath(profile), ...env}});

  const {counters} = await xfs.readJsonPromise(profile);
  return counters as Record<string, number | undefined>;
};

describe(`Features`, () => {
  describe(`node_modules link caches`, () => {
    test(`it should keep the tree of a dependency graph in the global folder and build the same node_modules from it`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        const first = await reinstall(path, run);
        expect(first[`nm.treeCache.miss`]).toEqual(1);
        expect(first[`nm.treeCache.hit`]).toBeUndefined();
        await expect(getTrees(getTreeCacheFolder(path))).resolves.toHaveLength(1);

        const before = await snapshot(path);
        expect(before).toContain(`node_modules/.bin/has-bin-entries -> ../has-bin-entries/bin.js`);

        const second = await reinstall(path, run);
        expect(second[`nm.treeCache.hit`]).toEqual(1);
        expect(second[`nm.treeCache.miss`]).toBeUndefined();

        await expect(snapshot(path)).resolves.toEqual(before);
      }),
    );

    test(`it should build the tree again when the cached one cannot be read`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        await reinstall(path, run);
        const before = await snapshot(path);

        const folder = getTreeCacheFolder(path);
        const [tree] = await getTrees(folder);
        await xfs.writeFilePromise(ppath.join(folder, tree as Filename), `not a tree`);

        const counters = await reinstall(path, run);
        expect(counters[`nm.treeCache.hit`]).toBeUndefined();
        expect(counters[`nm.treeCache.miss`]).toEqual(1);

        await expect(snapshot(path)).resolves.toEqual(before);
      }),
    );

    test(`it should keep one tree per dependency graph`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        await reinstall(path, run);

        const manifestPath = ppath.join(path, Filename.manifest);
        const manifest = await xfs.readJsonPromise(manifestPath);
        manifest.dependencies[`no-deps`] = `2.0.0`;
        await xfs.writeJsonPromise(manifestPath, manifest);

        const counters = await reinstall(path, run);
        expect(counters[`nm.treeCache.miss`]).toEqual(1);
        await expect(getTrees(getTreeCacheFolder(path))).resolves.toHaveLength(2);

        expect(await snapshot(path)).toContain(`node_modules/no-deps/`);
      }),
    );

    test(`it should accept the cached tree when asked to check it against the hoister`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        await reinstall(path, run);
        const before = await snapshot(path);

        await reinstall(path, run, {AFM_YARN_TREE_CACHE: `verify`});

        await expect(snapshot(path)).resolves.toEqual(before);
      }),
    );

    test(`it should not keep trees when the cache is switched off`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        const counters = await reinstall(path, run, {AFM_YARN_TREE_CACHE: `0`});

        expect(counters[`nm.treeCache.hit`]).toBeUndefined();
        await expect(getTrees(getTreeCacheFolder(path))).resolves.toHaveLength(0);
      }),
    );

    test(`it should take the tree from a remote folder when the global folder has none`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        const remote = ppath.join(path, `remote` as PortablePath);
        const env = {AFM_YARN_LINK_CACHE_REMOTE: npath.fromPortablePath(remote)};

        const first = await reinstall(path, run, {...env, AFM_YARN_LINK_CACHE_REMOTE_UPLOAD: `1`});
        expect(first[`nm.remoteCache.uploaded`]).toEqual(1);
        await expect(getTrees(ppath.join(remote, `nm-tree-cache/v1` as PortablePath))).resolves.toHaveLength(1);

        const before = await snapshot(path);

        // Another machine: no tree of its own
        await xfs.removePromise(ppath.join(path, `.yarn/global/nm-tree-cache` as PortablePath));

        const second = await reinstall(path, run, env);
        expect(second[`nm.treeCache.remoteHit`]).toEqual(1);
        expect(second[`nm.treeCache.miss`]).toBeUndefined();

        await expect(snapshot(path)).resolves.toEqual(before);

        // The fetched tree is the machine's own from then on: nothing is asked
        const third = await reinstall(path, run, env);
        expect(third[`nm.treeCache.hit`]).toEqual(1);
        expect(third[`nm.treeCache.remoteHit`]).toBeUndefined();
        expect(third[`nm.remoteCache.fetched`]).toBeUndefined();
      }),
    );

    test(`it should go on without a remote that is not there`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        const counters = await reinstall(path, run, {
          AFM_YARN_LINK_CACHE_REMOTE: npath.fromPortablePath(ppath.join(path, `no-such-folder` as PortablePath)),
        });

        expect(counters[`nm.treeCache.remoteHit`]).toBeUndefined();
        expect(counters[`nm.treeCache.miss`]).toEqual(1);

        expect(await snapshot(path)).toContain(`node_modules/one-fixed-dep/`);
      }),
    );

    test(`it should not use a remote tree that puts a package where this install would not`,
      makeTemporaryEnv({dependencies: DEPENDENCIES}, CONFIG, async ({path, run}) => {
        const remote = ppath.join(path, `remote` as PortablePath);
        const env = {AFM_YARN_LINK_CACHE_REMOTE: npath.fromPortablePath(remote)};

        await reinstall(path, run, {...env, AFM_YARN_LINK_CACHE_REMOTE_UPLOAD: `1`});
        const before = await snapshot(path);

        const folder = ppath.join(remote, `nm-tree-cache/v1` as PortablePath);
        const [name] = await getTrees(folder);
        const file = ppath.join(folder, name as Filename);

        const tree = JSON.parse(zlib.gunzipSync(await xfs.readFilePromise(file)).toString());
        const node = tree.nodes.find((entry: Array<unknown>) => entry.length === 6 && entry[3] === `HARD`);
        node[0] = `P:/../outside/node_modules/x`;
        await xfs.writeFilePromise(file, zlib.gzipSync(JSON.stringify(tree)));

        await xfs.removePromise(ppath.join(path, `.yarn/global/nm-tree-cache` as PortablePath));

        const counters = await reinstall(path, run, env);
        expect(counters[`nm.treeCache.remoteHit`]).toBeUndefined();
        expect(counters[`nm.treeCache.miss`]).toEqual(1);

        await expect(snapshot(path)).resolves.toEqual(before);
        await expect(xfs.existsPromise(ppath.join(path, `../outside` as PortablePath))).resolves.toEqual(false);
      }),
    );

    test(`it should not show the variables of the remote to lifecycle scripts`,
      makeTemporaryEnv({
        dependencies: DEPENDENCIES,
        scripts: {
          postinstall: `node -e "require('fs').writeFileSync('seen.txt', Object.keys(process.env).filter(name => name.startsWith('AFM_YARN_LINK_CACHE')).join(','))"`,
        },
      }, CONFIG, async ({path, run}) => {
        await reinstall(path, run, {
          AFM_YARN_LINK_CACHE_REMOTE: npath.fromPortablePath(ppath.join(path, `remote` as PortablePath)),
          AFM_YARN_LINK_CACHE_REMOTE_UPLOAD: `1`,
        });

        await expect(xfs.readFilePromise(ppath.join(path, `seen.txt` as PortablePath), `utf8`)).resolves.toEqual(``);
      }),
    );
  });
});
