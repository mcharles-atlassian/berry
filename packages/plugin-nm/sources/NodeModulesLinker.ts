import {structUtils, Report, Manifest, miscUtils, formatUtils}              from '@yarnpkg/core';
import {installProfile}                                                     from '@yarnpkg/core';
import {Locator, Package, FinalizeInstallStatus, hashUtils}                 from '@yarnpkg/core';
import {Linker, LinkOptions, MinimalLinkOptions, LinkType, WindowsLinkType} from '@yarnpkg/core';
import {LocatorHash, Descriptor, DependencyMeta, Configuration}             from '@yarnpkg/core';
import {MessageName, Project, FetchResult, Installer, YarnVersion}          from '@yarnpkg/core';
import {PortablePath, npath, ppath, Filename}                               from '@yarnpkg/fslib';
import {VirtualFS, xfs, FakeFS, NativePath}                                 from '@yarnpkg/fslib';
import {ZipOpenFS, getArchivePart}                                          from '@yarnpkg/libzip';
import {buildNodeModulesTree, buildPackageMap, NodeModulesTree}             from '@yarnpkg/nm';
import {NodeModulesLocatorMap, buildLocatorMap, NodeModulesHoistingLimits}  from '@yarnpkg/nm';
import {parseSyml}                                                          from '@yarnpkg/parsers';
import {NodePackageMapType, jsInstallUtils}                                 from '@yarnpkg/plugin-pnp';
import {PnpApi, PackageInformation}                                         from '@yarnpkg/pnp';
import cmdShim                                                              from '@zkochan/cmd-shim';
import {UsageError}                                                         from 'clipanion';
import crypto                                                               from 'crypto';
import fs                                                                   from 'fs';
import zlib                                                                 from 'zlib';

import {DirCloner, cloneDirInto, ensureDirCloneSlot}                        from './dirClone';
import {getDirCloneSlot, startDirCloner}                                    from './dirClone';
import {Materializer, MaterializerWriteEntry}                               from './materializer';
import {RemoteLinkCache, getRemoteLinkCache}                                from './remoteLinkCache';

const STATE_FILE_VERSION = 1;
const NODE_MODULES = `node_modules` as Filename;
const DOT_BIN = `.bin` as Filename;
const INSTALL_STATE_FILE = `.yarn-state.yml` as Filename;
const PACKAGE_MAP_FILE = `.package-map.json` as Filename;
const MTIME_ACCURANCY = 1000;

type InstallState = {locatorMap: NodeModulesLocatorMap, locationTree: LocationTree, binSymlinks: BinSymlinkMap, nmMode: NodeModulesMode, mtimeMs: number};
type InstallStateCacheEntry = {statKey: string | null, promise: Promise<InstallState | null>};
type BinSymlinkMap = Map<PortablePath, Map<Filename, PortablePath>>;
type LoadManifest = (locator: LocatorKey, installLocation: PortablePath) => Promise<Pick<Manifest, `bin`>>;

const installStateCache: Map<string, InstallStateCacheEntry> = new Map();

function getInstallStateCacheKey(project: Project, {unrollAliases}: {unrollAliases: boolean}) {
  return `${project.cwd}\0${unrollAliases ? `unroll` : `plain`}`;
}

function clearInstallStateCache(project: Project) {
  installStateCache.delete(getInstallStateCacheKey(project, {unrollAliases: true}));
  installStateCache.delete(getInstallStateCacheKey(project, {unrollAliases: false}));
}

export enum NodeModulesMode {
  CLASSIC = `classic`,
  HARDLINKS_LOCAL = `hardlinks-local`,
  HARDLINKS_GLOBAL = `hardlinks-global`,
}

export class NodeModulesLinker implements Linker {
  getCustomDataKey() {
    return JSON.stringify({
      name: `NodeModulesLinker`,
      version: 3,
    });
  }

  supportsPackage(pkg: Package, opts: MinimalLinkOptions) {
    return this.isEnabled(opts);
  }

  async findPackageLocation(locator: Locator, opts: LinkOptions) {
    if (!this.isEnabled(opts))
      throw new Error(`Assertion failed: Expected the node-modules linker to be enabled`);

    const workspace = opts.project.tryWorkspaceByLocator(locator);
    if (workspace)
      return workspace.cwd;

    const installState = await this.findInstallState(opts.project, {unrollAliases: true});

    if (installState === null)
      throw new UsageError(`Couldn't find the node_modules state file - running an install might help (findPackageLocation)`);

    const locatorInfo = installState.locatorMap.get(structUtils.stringifyLocator(locator));
    if (!locatorInfo) {
      const err = new UsageError(`Couldn't find ${structUtils.prettyLocator(opts.project.configuration, locator)} in the currently installed node_modules map - running an install might help`);
      (err as any).code = `LOCATOR_NOT_INSTALLED`;
      throw err;
    }

    // Sort locations from shallowest to deepest in terms of directory nesting
    const sortedLocations = locatorInfo.locations.sort((loc1, loc2) => loc1.split(ppath.sep).length - loc2.split(ppath.sep).length);
    // Find the location with shallowest directory nesting that starts inside node_modules of cwd
    const startingCwdModules = ppath.join(opts.project.configuration.startingCwd, NODE_MODULES);
    return sortedLocations.find(location => ppath.contains(startingCwdModules, location)) || locatorInfo.locations[0];
  }

  async findPackageLocator(location: PortablePath, opts: LinkOptions) {
    if (!this.isEnabled(opts))
      return null;

    const installState = await this.findInstallState(opts.project, {unrollAliases: true});

    if (installState === null)
      return null;

    const {locationRoot, segments} = parseLocation(ppath.resolve(location), {skipPrefix: opts.project.cwd});

    let locationNode = installState.locationTree.get(locationRoot);
    if (!locationNode)
      return null;

    let locator = locationNode.locator!;
    for (const segment of segments) {
      locationNode = locationNode.children.get(segment);
      if (!locationNode)
        break;
      locator = locationNode.locator || locator;
    }

    return structUtils.parseLocator(locator);
  }

  makeInstaller(opts: LinkOptions) {
    return new NodeModulesInstaller(opts);
  }

  private async findInstallState(project: Project, {unrollAliases}: {unrollAliases: boolean}) {
    const cacheKey = getInstallStateCacheKey(project, {unrollAliases});
    const statKey = await getInstallStateStatKey(project);
    const cached = installStateCache.get(cacheKey);

    if (cached?.statKey === statKey)
      return await cached.promise;

    const promise = findInstallState(project, {unrollAliases});
    installStateCache.set(cacheKey, {statKey, promise});
    return await promise;
  }

  private isEnabled(opts: MinimalLinkOptions) {
    return opts.project.configuration.get(`nodeLinker`) === `node-modules`;
  }
}

class NodeModulesInstaller implements Installer {
  // Stores data that we need to extract in the `installPackage` step but use
  // in the `finalizeInstall` step. Contrary to custom data this isn't persisted
  // anywhere - we literally just use it for the lifetime of the installer then
  // discard it.
  private localStore: Map<LocatorHash, {
    pkg: Package;
    customPackageData: CustomPackageData;
    dependencyMeta: DependencyMeta;
    pnpNode: PackageInformation<NativePath>;
  }> = new Map();

  private realLocatorChecksums: Map<LocatorHash, string | null> = new Map();

  // What the linker reads from the manifests of this install's packages, for the archives that are the same on
  // every machine (those the lockfile has a checksum of)
  private portablePackageData: Map<string, CustomPackageData> = new Map();

  private packageDataCache: PackageDataCache;

  constructor(private opts: LinkOptions) {
    this.packageDataCache = new PackageDataCache(getPackageDataCachePath(opts.project.configuration), getRemoteLinkCache(), () => getPackageDataRemoteName(opts.project));
  }

  private customData: NodeModulesCustomData = {
    store: new Map(),
  };

  attachCustomData(customData: any) {
    this.customData = customData;
  }

  async installPackage(pkg: Package, fetchResult: FetchResult) {
    const packageLocation = ppath.resolve(fetchResult.packageFs.getRealPath(), fetchResult.prefixPath);

    const packageChecksum = await installProfile.time(`nm.installPackage.checksum`, () => getPackageChecksum(pkg, fetchResult, this.opts.project));

    const isPortableChecksum = packageChecksum !== null && Boolean(fetchResult.checksum);

    let customPackageData = this.customData.store.get(pkg.locatorHash);
    if (typeof customPackageData === `undefined`) {
      customPackageData = await installProfile.time(`nm.installPackage.extractPackageData`, () => extractCustomPackageData(pkg, fetchResult, {project: this.opts.project, packageChecksum, packageDataCache: this.packageDataCache, isPortableChecksum}));
      if (pkg.linkType === LinkType.HARD) {
        this.customData.store.set(pkg.locatorHash, customPackageData);
      }
    } else {
      installProfile.count(`nm.installPackage.packageDataReused`);
    }

    if (isPortableChecksum)
      this.portablePackageData.set(packageChecksum, customPackageData);

    // We don't link the package at all if it's for an unsupported platform
    if (!structUtils.isPackageCompatible(pkg, this.opts.project.configuration.getSupportedArchitectures()))
      return {packageLocation: null, buildRequest: null};

    const packageDependencies = new Map<string, string | [string, string] | null>();
    const packagePeers = new Set<string>();

    if (!packageDependencies.has(structUtils.stringifyIdent(pkg)))
      packageDependencies.set(structUtils.stringifyIdent(pkg), pkg.reference);

    let realLocator: Locator = pkg;
    // Only virtual packages should have effective peer dependencies, but the
    // workspaces are a special case because the original packages are kept in
    // the dependency tree even after being virtualized; so in their case we
    // just ignore their declared peer dependencies.
    if (structUtils.isVirtualLocator(pkg)) {
      realLocator = structUtils.devirtualizeLocator(pkg);
      for (const descriptor of pkg.peerDependencies.values()) {
        packageDependencies.set(structUtils.stringifyIdent(descriptor), null);
        packagePeers.add(structUtils.stringifyIdent(descriptor));
      }
    }

    const pnpNode: PackageInformation<NativePath> = {
      packageLocation: `${npath.fromPortablePath(packageLocation)}/`,
      packageDependencies,
      packagePeers,
      linkType: pkg.linkType,
      discardFromLookup: fetchResult.discardFromLookup ?? false,
    };

    this.localStore.set(pkg.locatorHash, {
      pkg,
      customPackageData,
      dependencyMeta: this.opts.project.getDependencyMeta(pkg, pkg.version),
      pnpNode,
    });

    this.realLocatorChecksums.set(realLocator.locatorHash, packageChecksum);

    return {
      packageLocation,
      buildRequest: null,
    };
  }

  async attachInternalDependencies(locator: Locator, dependencies: Array<[Descriptor, Locator]>) {
    const slot = this.localStore.get(locator.locatorHash);
    if (typeof slot === `undefined`)
      throw new Error(`Assertion failed: Expected information object to have been registered`);

    for (const [descriptor, locator] of dependencies) {
      const target = !structUtils.areIdentsEqual(descriptor, locator)
        ? [structUtils.stringifyIdent(locator), locator.reference] as [string, string]
        : locator.reference;

      slot.pnpNode.packageDependencies.set(structUtils.stringifyIdent(descriptor), target);
    }
  }

  async attachExternalDependents(locator: Locator, dependentPaths: Array<PortablePath>) {
    throw new Error(`External dependencies haven't been implemented for the node-modules linker`);
  }

  async finalizeInstall() {
    if (this.opts.project.configuration.get(`nodeLinker`) !== `node-modules`)
      return undefined;

    const defaultFsLayer = new VirtualFS({
      baseFs: new ZipOpenFS({
        maxOpenFiles: 80,
        readOnlyArchives: true,
      }),
    });

    let preinstallState = await installProfile.span(`nm.findInstallState`, () => findInstallState(this.opts.project));
    // The mode this install can use; a tree that an earlier install wrote in it is this install's starting point
    const usableNmMode = getUsableNmMode(this.opts.project);
    installProfile.note(`nm.preinstallState`, preinstallState === null ? `missing` : preinstallState.nmMode);

    // Remove build state as well, to force rebuild of all the packages
    if (preinstallState === null || !isRecordedNmModeCurrent(this.opts.project, preinstallState.nmMode)) {
      this.opts.project.storedBuildState.clear();

      preinstallState = {locatorMap: new Map(), binSymlinks: new Map(), locationTree: new Map(), nmMode: usableNmMode, mtimeMs: 0};
    }

    const hoistingLimitsByCwd = new Map(this.opts.project.workspaces.map(workspace => {
      let hoistingLimits = this.opts.project.configuration.get(`nmHoistingLimits`);
      try {
        hoistingLimits = miscUtils.validateEnum(NodeModulesHoistingLimits, workspace.manifest.installConfig?.hoistingLimits ?? hoistingLimits);
      } catch {
        const workspaceName = structUtils.prettyWorkspace(this.opts.project.configuration, workspace);
        this.opts.report.reportWarning(MessageName.INVALID_MANIFEST, `${workspaceName}: Invalid 'installConfig.hoistingLimits' value. Expected one of ${Object.values(NodeModulesHoistingLimits).join(`, `)}, using default: "${hoistingLimits}"`);
      }
      return [workspace.relativeCwd, hoistingLimits];
    }));

    const selfReferencesByCwd = new Map(this.opts.project.workspaces.map(workspace => {
      let selfReferences = this.opts.project.configuration.get(`nmSelfReferences`);
      selfReferences = workspace.manifest.installConfig?.selfReferences ?? selfReferences;
      return [workspace.relativeCwd, selfReferences];
    }));

    // The tree builder asks for the same packages over and over (once per dependency edge); looking them up by the
    // name and reference it already has avoids recomputing their locator hash every time
    const pnpNodes = new Map<string, PackageInformation<NativePath>>();
    for (const {pkg, pnpNode} of this.localStore.values())
      pnpNodes.set(`${structUtils.stringifyIdent(pkg)}@${pkg.reference}`, pnpNode);

    const pnpApi: PnpApi = {
      VERSIONS: {
        std: 1,
      },
      topLevel: {
        name: null,
        reference: null,
      },
      getLocator: (name, referencish) => {
        if (Array.isArray(referencish)) {
          return {name: referencish[0], reference: referencish[1]};
        } else {
          return {name, reference: referencish};
        }
      },
      getDependencyTreeRoots: () => {
        return this.opts.project.workspaces.map(workspace => {
          const anchoredLocator = workspace.anchoredLocator;
          return {name: structUtils.stringifyIdent(anchoredLocator), reference: anchoredLocator.reference};
        });
      },
      getPackageInformation: pnpLocator => {
        if (pnpLocator.reference !== null) {
          const pnpNode = pnpNodes.get(`${pnpLocator.name}@${pnpLocator.reference}`);
          if (typeof pnpNode !== `undefined`) {
            return pnpNode;
          }
        }

        const locator = pnpLocator.reference === null
          ? this.opts.project.topLevelWorkspace.anchoredLocator
          : structUtils.makeLocator(structUtils.parseIdent(pnpLocator.name), pnpLocator.reference);

        const slot = this.localStore.get(locator.locatorHash);
        if (typeof slot === `undefined`)
          throw new Error(`Assertion failed: Expected the package reference to have been registered`);

        return slot.pnpNode;
      },
      findPackageLocator: location => {
        const workspace = this.opts.project.tryWorkspaceByCwd(npath.toPortablePath(location));
        if (workspace !== null) {
          const anchoredLocator = workspace.anchoredLocator;
          return {name: structUtils.stringifyIdent(anchoredLocator), reference: anchoredLocator.reference};
        }

        throw new Error(`Assertion failed: Unimplemented`);
      },
      resolveToUnqualified: () => {
        throw new Error(`Assertion failed: Unimplemented`);
      },
      resolveUnqualified: () => {
        throw new Error(`Assertion failed: Unimplemented`);
      },
      resolveRequest: () => {
        throw new Error(`Assertion failed: Unimplemented`);
      },
      resolveVirtual: path => {
        return npath.fromPortablePath(VirtualFS.resolveVirtual(npath.toPortablePath(path)));
      },
    };

    const treeCacheOptions: TreeCacheOptions = {hoistingLimitsByCwd, selfReferencesByCwd, project: this.opts.project, packages: [...this.localStore.values()]};
    const remoteLinkCache = getRemoteLinkCache();

    let treeCache: TreeCache | null = null;
    let isTreeFromRemote = false;
    let treeResult: ReturnType<typeof buildNodeModulesTreeCached>;

    const endBuildTree = installProfile.start(`nm.buildTree`);
    try {
      treeCache = getTreeCache(treeCacheOptions);

      // A tree this machine doesn't have yet may have been built by another one
      if (treeCache !== null && remoteLinkCache !== null && !xfs.existsSync(treeCache.cachePath) && !xfs.existsSync(treeCache.rejectedPath)) {
        const cache = treeCache;
        isTreeFromRemote = await installProfile.span(`nm.treeCache.remote`, () => fetchRemoteTree(cache, remoteLinkCache, treeCacheOptions));
      }

      treeResult = buildNodeModulesTreeCached(pnpApi, treeCacheOptions, treeCache, {fromRemote: isTreeFromRemote});
    } finally {
      endBuildTree();
    }

    const {tree, errors, preserveSymlinksRequired, key: treeKey, built: isTreeBuilt} = treeResult;
    if (!tree) {
      for (const {messageName, text} of errors)
        this.opts.report.reportError(messageName, text);

      return undefined;
    }
    const locatorMap = installProfile.spanSync(`nm.buildLocatorMap`, () => buildLocatorMap(tree));

    // The package map is a large file that only depends on the tree (and on where the project is, for the packages
    // that live outside of it); when the tree is the one the file was written from, and nothing touched the file
    // since, there's no need to build it again just to find it unchanged
    const packageMapPath = ppath.join(this.opts.project.cwd, NODE_MODULES, PACKAGE_MAP_FILE);
    const packageMapKey = typeof treeKey !== `undefined`
      ? `${treeKey}:${this.opts.project.configuration.get(`nodePackageMapType`)}:${this.opts.project.cwd}`
      : null;

    const getPackageMapStamp = () => {
      try {
        const stats = xfs.statSync(packageMapPath);
        return {size: stats.size, mtimeMs: stats.mtimeMs};
      } catch {
        return null;
      }
    };

    const lastPackageMap = this.customData.packageMap;
    let isPackageMapWritten = false;

    const packageMap: PackageMapSource = {
      // Asked right before the file would be written: by then the linker may have emptied node_modules (it does
      // when it can't use the previous state), taking the file with it
      isUpToDate: () => {
        if (packageMapKey === null || typeof lastPackageMap === `undefined` || lastPackageMap.key !== packageMapKey)
          return false;

        const stamp = getPackageMapStamp();
        if (stamp === null || stamp.size !== lastPackageMap.size || stamp.mtimeMs !== lastPackageMap.mtimeMs)
          return false;

        installProfile.count(`nm.packageMap.unchanged`);
        return true;
      },
      build: () => {
        isPackageMapWritten = true;

        return installProfile.spanSync(`nm.buildPackageMap`, () => buildPackageMap(tree, {
          basePath: ppath.join(this.opts.project.cwd, NODE_MODULES),
          pnp: this.opts.project.configuration.get(`nodePackageMapType`) === NodePackageMapType.STANDARD
            ? pnpApi
            : null,
        }));
      },
    };

    const missingBinTargets: Array<PortablePath> = [];
    const repairedBinTargets: Array<PortablePath> = [];

    const endPersist = installProfile.start(`nm.persist`);
    try {
      await persistNodeModules(preinstallState, locatorMap, packageMap, {
        baseFs: defaultFsLayer,
        project: this.opts.project,
        report: this.opts.report,
        realLocatorChecksums: this.realLocatorChecksums,
        missingBinTargets,
        previouslyRepairedBinTargets: this.customData.repairedBinTargets ?? [],
        repairedBinTargets,
        loadManifest: async locatorKey => {
          const locator = structUtils.parseLocator(locatorKey);

          const slot = this.localStore.get(locator.locatorHash);
          if (typeof slot === `undefined`)
            throw new Error(`Assertion failed: Expected the slot to exist`);

          return slot.customPackageData.manifest;
        },
      });
    } catch (error) {
      // Whatever went wrong, a tree that came from elsewhere isn't kept, and the next install builds its own
      if (isTreeFromRemote && treeCache !== null)
        rejectRemoteTree(treeCache);

      throw error;
    } finally {
      endPersist();
    }

    // Now that it linked, the tree of a remote is as good as one built here
    if (isTreeFromRemote && treeCache !== null)
      keepRemoteTree(treeCache);

    if (isPackageMapWritten) {
      const stamp = packageMapKey !== null ? getPackageMapStamp() : null;
      this.customData.packageMap = stamp !== null ? {key: packageMapKey!, ...stamp} : undefined;
    }

    await installProfile.span(`nm.packageDataCache.persist`, () => this.packageDataCache.persist());

    // What this install had to work out, for the machines that will install the same graph
    if (remoteLinkCache?.canUpload) {
      await installProfile.span(`nm.remoteCache.upload`, async () => {
        if (treeCache !== null && isTreeBuilt)
          await uploadTree(treeCache, remoteLinkCache);

        await this.packageDataCache.upload(this.portablePackageData);
      });
    }

    this.customData.missingBinTargets = missingBinTargets;
    this.customData.repairedBinTargets = repairedBinTargets;
    this.customData.stateFileHash = await installProfile.span(`nm.stateFileHash`, () => getStateFileHash(this.opts.project));

    const endBuildRequests = installProfile.start(`nm.buildRequests`);
    const installStatuses: Array<FinalizeInstallStatus> = [];

    for (const [locatorKey, installRecord] of locatorMap.entries()) {
      if (isLinkLocator(locatorKey))
        continue;

      const locator = structUtils.parseLocator(locatorKey);
      const slot = this.localStore.get(locator.locatorHash);
      if (typeof slot === `undefined`)
        throw new Error(`Assertion failed: Expected the slot to exist`);

      // Workspaces are built by the core
      if (this.opts.project.tryWorkspaceByLocator(slot.pkg))
        continue;

      const buildRequest = jsInstallUtils.extractBuildRequest(slot.pkg, slot.customPackageData, slot.dependencyMeta, {configuration: this.opts.project.configuration});
      if (!buildRequest)
        continue;

      installStatuses.push({
        buildLocations: installRecord.locations,
        locator,
        buildRequest,
      });
    }

    endBuildRequests();

    if (preserveSymlinksRequired)
      this.opts.report.reportWarning(MessageName.NM_PRESERVE_SYMLINKS_REQUIRED, `The application uses portals and that's why ${formatUtils.pretty(this.opts.project.configuration, `--preserve-symlinks`, formatUtils.Type.CODE)} Node option is required for launching it`);

    return {
      customData: this.customData,
      records: installStatuses,
    };
  }
}


type CustomPackageData = ReturnType<typeof makeCustomPackageData>;

const TREE_CACHE_VERSION = 1;

// How many trees are kept in the global folder (the least recently used ones go first)
const TREE_CACHE_SIZE = 8;

type TreeCacheOptions = {
  hoistingLimitsByCwd: Map<PortablePath, NodeModulesHoistingLimits>;
  selfReferencesByCwd: Map<PortablePath, boolean>;
  project: Project;
  packages: Iterable<{pkg: Package, pnpNode: PackageInformation<NativePath>}>;
};

type SerializedTreeNode =
  | [location: string, dirList: Array<string>]
  | [location: string, locator: string, target: string, linkType: string, nodePath: string, aliases: Array<string>];

/**
 * Working out where every package goes (hoisting) takes several seconds on a large project, and its outcome only
 * depends on the dependency graph: the packages, what they depend on, the workspaces and the hoisting settings. So
 * the outcome is kept in the global folder, under a hash of all of that, and reused by the installs that start from
 * the same graph: a reinstall after node_modules was removed, another checkout or worktree of the same revision, or
 * an install that changes nothing.
 *
 * Paths inside the project and inside the cache folder are stored relative to them, so that the checkouts of a
 * machine can share their trees. `AFM_YARN_TREE_CACHE=0` turns the cache off, and `AFM_YARN_TREE_CACHE=verify`
 * builds the tree anyway and fails the install if it differs from the cached one.
 */
function buildNodeModulesTreeCached(pnpApi: PnpApi, {hoistingLimitsByCwd, selfReferencesByCwd, project}: TreeCacheOptions, treeCache: TreeCache | null, {fromRemote = false}: {fromRemote?: boolean} = {}) {
  const build = () => buildNodeModulesTree(pnpApi, {pnpifyFs: false, validateExternalSoftLinks: true, hoistingLimitsByCwd, project, selfReferencesByCwd});

  if (treeCache === null)
    return {...build(), key: undefined, built: false};

  const mode = process.env.AFM_YARN_TREE_CACHE;
  const {key, cacheDir, cachePath, encodePath, decodePath} = treeCache;

  // A tree that was just fetched waits under another name until this install has linked with it
  const readPath = fromRemote ? treeCache.remotePath : cachePath;

  const serialize = (tree: NodeModulesTree, preserveSymlinksRequired: boolean) => {
    const nodes: Array<SerializedTreeNode> = [];
    for (const [location, node] of tree) {
      if (node.dirList) {
        nodes.push([encodePath(location), [...node.dirList]]);
      } else {
        nodes.push([encodePath(location), node.locator, encodePath(node.target), node.linkType, node.nodePath, node.aliases]);
      }
    }

    return JSON.stringify({version: TREE_CACHE_VERSION, key, preserveSymlinksRequired, nodes});
  };

  let cached: {tree: NodeModulesTree, preserveSymlinksRequired: boolean} | null = null;
  try {
    const data = installProfile.spanSync(`nm.treeCache.read`, () => JSON.parse(zlib.gunzipSync(xfs.readFileSync(readPath)).toString()));
    if (data.version === TREE_CACHE_VERSION && data.key === key && Array.isArray(data.nodes)) {
      const tree: NodeModulesTree = new Map();
      for (const node of data.nodes as Array<SerializedTreeNode>) {
        if (node.length === 2) {
          tree.set(decodePath(node[0]), {dirList: new Set(node[1] as Array<Filename>)});
        } else {
          tree.set(decodePath(node[0]), {locator: node[1], target: decodePath(node[2]), linkType: node[3] as LinkType, nodePath: node[4], aliases: node[5]} as any);
        }
      }

      cached = {tree, preserveSymlinksRequired: data.preserveSymlinksRequired === true};
    }
  } catch {
    // Missing or unreadable: the tree is built as usual
  }

  if (cached !== null) {
    installProfile.count(`nm.treeCache.hit`);

    if (mode === `verify`) {
      const fresh = build();
      if (fresh.tree === null || fresh.errors.length > 0 || serialize(fresh.tree, fresh.preserveSymlinksRequired) !== serialize(cached.tree, cached.preserveSymlinksRequired)) {
        throw new Error(`Assertion failed: The cached node_modules tree (${npath.fromPortablePath(readPath)}) differs from the one the hoister builds`);
      }
    }

    // Marks the tree as recently used
    try {
      const now = new Date();
      xfs.utimesSync(readPath, now, now);
    } catch {}

    return {tree: cached.tree, errors: [], preserveSymlinksRequired: cached.preserveSymlinksRequired, key, built: false};
  }

  installProfile.count(`nm.treeCache.miss`);

  const result = {...build(), key, built: true};
  if (result.tree === null || result.errors.length > 0)
    return {...result, built: false};

  const tree = result.tree;
  installProfile.spanSync(`nm.treeCache.write`, () => {
    const tmpPath = `${cachePath}.${process.pid}-${crypto.randomBytes(4).toString(`hex`)}.tmp` as PortablePath;
    try {
      xfs.mkdirSync(cacheDir, {recursive: true});
      xfs.writeFileSync(tmpPath, zlib.gzipSync(serialize(tree, result.preserveSymlinksRequired), {level: 1}));
      xfs.renameSync(tmpPath, cachePath);

      pruneTreeCache(cacheDir);
    } catch {
      // It's a cache: failing to write it only costs the next install the time to build the tree again
      try {
        xfs.removeSync(tmpPath);
      } catch {}
    }
  });

  return result;
}

// Keeps the most recently used trees, and removes what an install that was killed between writing and renaming left
function pruneTreeCache(cacheDir: PortablePath) {
  const names = xfs.readdirSync(cacheDir);
  const entries = names
    .filter(name => name.endsWith(`.json.gz`) && !name.endsWith(REMOTE_TREE_SUFFIX))
    .map(name => ({name, mtimeMs: xfs.statSync(ppath.join(cacheDir, name)).mtimeMs}))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const {name} of entries.slice(TREE_CACHE_SIZE))
    xfs.removeSync(ppath.join(cacheDir, name));

  // Also what an install that was killed left of a tree it had fetched, and the marks of rejected trees once the
  // remote had time to be put right
  const now = Date.now();
  for (const name of names) {
    const maxAge = name.endsWith(`.tmp`) || name.endsWith(REMOTE_TREE_SUFFIX)
      ? 60 * 60 * 1000
      : name.endsWith(REJECTED_TREE_SUFFIX)
        ? 7 * 24 * 60 * 60 * 1000
        : null;

    if (maxAge !== null && xfs.statSync(ppath.join(cacheDir, name)).mtimeMs < now - maxAge) {
      xfs.removeSync(ppath.join(cacheDir, name));
    }
  }
}

const REMOTE_TREE_SUFFIX = `.remote.json.gz`;
const REJECTED_TREE_SUFFIX = `.rejected`;

type TreeCache = {
  key: string;
  cacheDir: PortablePath;
  cachePath: PortablePath;
  // Where a tree fetched from a remote waits until an install has linked with it
  remotePath: PortablePath;
  // Marks a tree of a remote that an install failed with: this machine builds its own from then on
  rejectedPath: PortablePath;
  // The name of the tree on a remote (see `remoteLinkCache.ts`)
  remoteName: string;
  encodePath: (p: string) => string;
  decodePath: (p: string) => PortablePath;
};

/**
 * Where the tree of this dependency graph is cached, or null when the cache is off.
 */
function getTreeCache({hoistingLimitsByCwd, selfReferencesByCwd, project, packages}: TreeCacheOptions): TreeCache | null {
  // The hoister's debug levels add checks and logs of their own
  if (process.env.AFM_YARN_TREE_CACHE === `0` || typeof process.env.NM_DEBUG_LEVEL !== `undefined`)
    return null;

  const projectCwd = project.cwd;
  const cacheFolder = project.configuration.get(`cacheFolder`);

  const encodePath = (p: string) => {
    if (p === projectCwd)
      return `P:`;
    if (p.startsWith(projectCwd) && p[projectCwd.length] === ppath.sep)
      return `P:${p.substring(projectCwd.length)}`;
    if (p.startsWith(cacheFolder) && p[cacheFolder.length] === ppath.sep)
      return `C:${p.substring(cacheFolder.length)}`;

    return p;
  };

  const decodePath = (p: string) => {
    if (p.startsWith(`P:`))
      return `${projectCwd}${p.substring(2)}` as PortablePath;
    if (p.startsWith(`C:`))
      return `${cacheFolder}${p.substring(2)}` as PortablePath;

    return p as PortablePath;
  };

  const key = installProfile.spanSync(`nm.treeCache.key`, () => {
    const hash = crypto.createHash(`sha256`);
    const add = (...parts: Array<string>) => {
      for (const part of parts) {
        hash.update(part);
        hash.update(`\0`);
      }
    };

    // Everything `buildNodeModulesTree` reads, in the order it reads it (the hoister follows insertion order)
    add(`${TREE_CACHE_VERSION}`, YarnVersion ?? ``, process.platform);

    for (const workspace of project.workspaces) {
      add(
        workspace.relativeCwd,
        structUtils.stringifyLocator(workspace.anchoredLocator),
        workspace.manifest.name !== null ? `named` : `anonymous`,
        hoistingLimitsByCwd.get(workspace.relativeCwd) ?? ``,
        `${selfReferencesByCwd.get(workspace.relativeCwd)}`,
      );

      for (const descriptor of workspace.manifest.peerDependencies.values())
        add(structUtils.stringifyIdent(descriptor));

      add(`\x01`);

      for (const identString of workspace.manifest.peerDependenciesMeta.keys())
        add(identString);

      add(`\x02`);
    }

    add(`\x03`);

    for (const {pkg, pnpNode} of packages) {
      const location = npath.toPortablePath(pnpNode.packageLocation);
      // The tree stores where virtual packages really are. For one that lives outside of the project (a portal with
      // peer dependencies), the virtual path is the same in every checkout laid out the same way, the real one isn't
      const realLocation = VirtualFS.resolveVirtual(location);

      add(
        structUtils.stringifyLocator(pkg),
        encodePath(location),
        realLocation !== location ? encodePath(realLocation) : ``,
        pnpNode.linkType,
        pnpNode.discardFromLookup ? `discard` : ``,
      );

      for (const [name, target] of pnpNode.packageDependencies)
        add(name, target === null ? `\x01` : Array.isArray(target) ? `${target[0]}\x02${target[1]}` : target);

      add(`\x02`);

      for (const name of pnpNode.packagePeers)
        add(name);

      add(`\x03`);
    }

    return hash.digest(`hex`);
  });

  const cacheDir = ppath.join(project.configuration.get(`globalFolder`), `nm-tree-cache` as Filename, `v${TREE_CACHE_VERSION}` as Filename);
  const cachePath = ppath.join(cacheDir, `${key}.json.gz` as Filename);

  return {
    key,
    cacheDir,
    cachePath,
    remotePath: ppath.join(cacheDir, `${key}${REMOTE_TREE_SUFFIX}` as Filename),
    rejectedPath: ppath.join(cacheDir, `${key}${REJECTED_TREE_SUFFIX}` as Filename),
    remoteName: `nm-tree-cache/v${TREE_CACHE_VERSION}/${key}.json.gz`,
    encodePath,
    decodePath,
  };
}

// What an object of a remote may inflate to: several times the tree of a project with 14,000 workspaces (10 MB), and
// little enough to be parsed without holding the install up
const REMOTE_OBJECT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Fetches the tree a remote has for this dependency graph, and puts it next to the local cache for this install to
 * read. Returns whether it did; a remote that doesn't have the tree, can't be reached, or serves something that
 * isn't exactly the tree an install of this project could have built just leaves the tree to be built.
 *
 * The tree only moves into the cache proper once the install has linked with it (see `keepRemoteTree`).
 */
async function fetchRemoteTree(treeCache: TreeCache, remote: RemoteLinkCache, options: Pick<TreeCacheOptions, `project` | `packages`>) {
  const data = await remote.get(treeCache.remoteName);
  if (data === null)
    return false;

  const canonical = installProfile.spanSync(`nm.treeCache.remoteCheck`, () => getCanonicalRemoteTree(data, treeCache, options));
  if (canonical === null) {
    installProfile.count(`nm.treeCache.remoteRejected`);
    return false;
  }

  // What gets stored is what was checked, written the way this build writes its own trees
  const tmpPath = `${treeCache.remotePath}.${process.pid}-${crypto.randomBytes(4).toString(`hex`)}.tmp` as PortablePath;
  try {
    await xfs.mkdirPromise(treeCache.cacheDir, {recursive: true});
    await xfs.writeFilePromise(tmpPath, zlib.gzipSync(canonical, {level: 1}));
    await xfs.renamePromise(tmpPath, treeCache.remotePath);
  } catch {
    await xfs.removePromise(tmpPath).catch(() => {});
    return false;
  }

  installProfile.count(`nm.treeCache.remoteHit`);
  return true;
}

function keepRemoteTree(treeCache: TreeCache) {
  try {
    xfs.renameSync(treeCache.remotePath, treeCache.cachePath);
    pruneTreeCache(treeCache.cacheDir);
  } catch {}
}

function rejectRemoteTree(treeCache: TreeCache) {
  installProfile.count(`nm.treeCache.remoteDropped`);

  try {
    xfs.removeSync(treeCache.remotePath);
  } catch {}

  try {
    xfs.writeFileSync(treeCache.rejectedPath, ``);
  } catch {}
}

// Whether a string holds a control character (U+0000 to U+001F). None belongs in a name or a path the linker is
// told to create
function hasControlCharacter(value: string) {
  for (let t = 0; t < value.length; t++)
    if (value.charCodeAt(t) <= 0x1f)
      return true;

  return false;
}

/**
 * A tree from the local cache was written by an install of this machine. One from a remote wasn't, and the linker
 * creates, replaces and removes whatever a tree says, through links too. So a remote tree is only used when it is,
 * entry for entry, a tree the hoister's last step could have written for this install:
 * - it starts with the project, mapped onto itself;
 * - every other package is one of this install, with the link type and the location this install has for it;
 * - it sits at `<parent>/node_modules/<name>`, where the name is one under which a package of this install depends
 *   on it (its own, or an alias; never a name the linker uses itself, like `.bin`), and the parent is the project,
 *   a workspace or a portal inside the project, or a package copy listed before it. Nothing sits below a link, and
 *   no two entries share a path, whatever the case of its letters;
 * - there aren't far more entries than this install has packages;
 * - the folder entries are rebuilt here from the packages, in the order the hoister adds them, and the whole list
 *   has to come out identical to the one received.
 *
 * It returns the tree in the form this build stores its own, or null. Whether the packages are at the right places
 * (the hoisting itself) can only be told by building the tree, which `AFM_YARN_TREE_CACHE=verify` does; short of
 * that it rests on who made the tree, hence the signatures (see `remoteLinkCache.ts`).
 */
function getCanonicalRemoteTree(data: Buffer, {key, encodePath}: TreeCache, {project, packages}: Pick<TreeCacheOptions, `project` | `packages`>) {
  let parsed: any;
  try {
    parsed = JSON.parse(zlib.gunzipSync(data, {maxOutputLength: REMOTE_OBJECT_MAX_BYTES}).toString());
  } catch {
    return null;
  }

  if (typeof parsed !== `object` || parsed === null || parsed.version !== TREE_CACHE_VERSION || parsed.key !== key || typeof parsed.preserveSymlinksRequired !== `boolean` || !Array.isArray(parsed.nodes))
    return null;

  const withoutTrailingSlash = (p: string) => p.endsWith(`/`) ? p.slice(0, -1) : p;
  const isPlainName = (value: string) => value.length > 0 && value !== `.` && value !== `..` && !/[\\/]/.test(value) && !hasControlCharacter(value);
  const isPlainText = (value: unknown): value is string => typeof value === `string` && !hasControlCharacter(value);

  // The link type and the target the hoister gives each package of this install (see `getTargetLocatorPath`), and
  // the names under which the packages of this install depend on it
  const knownPackages = new Map<string, {linkType: string, target: string, isPortal: boolean, names: Set<string>}>();
  let packageCount = 0;
  for (const {pkg, pnpNode} of packages) {
    const location = npath.toPortablePath(pnpNode.packageLocation);

    packageCount += 1;
    knownPackages.set(`${structUtils.stringifyIdent(pkg)}@${pkg.reference}`, {
      linkType: pnpNode.linkType,
      target: encodePath(structUtils.isVirtualLocator(pkg) ? VirtualFS.resolveVirtual(location) : location),
      isPortal: structUtils.ensureDevirtualizedLocator(pkg).reference.startsWith(`portal:`),
      names: new Set(),
    });
  }

  for (const {pnpNode} of packages) {
    for (const [name, target] of pnpNode.packageDependencies) {
      if (target !== null) {
        knownPackages.get(Array.isArray(target) ? `${target[0]}@${target[1]}` : `${name}@${target}`)?.names.add(name);
      }
    }
  }

  // A tree lists each package a few times at most; one that lists them far more often only costs time
  if (parsed.nodes.length > 8 * packageCount + 256)
    return null;

  const nodes: Array<SerializedTreeNode> = [];
  const nodesByLocation = new Map<string, SerializedTreeNode>();
  const lowerCaseLocations = new Set<string>();

  // Returns false for a path that is taken already, as it is or in another case
  const addNode = (node: SerializedTreeNode) => {
    const lowerCaseLocation = node[0].toLowerCase();
    if (nodesByLocation.has(node[0]) || lowerCaseLocations.has(lowerCaseLocation))
      return false;

    nodes.push(node);
    nodesByLocation.set(node[0], node);
    lowerCaseLocations.add(lowerCaseLocation);
    return true;
  };

  // The folders that may hold a node_modules folder
  const parents = new Set<string>();
  for (const workspace of project.workspaces) {
    const encoded = encodePath(workspace.cwd);
    if (encoded.startsWith(`P:`)) {
      parents.add(encoded);
    }
  }

  const topLevelLocator = project.topLevelWorkspace.anchoredLocator;
  const rootKey = `${structUtils.stringifyIdent(topLevelLocator)}@${topLevelLocator.reference}`;
  const root = knownPackages.get(rootKey);
  if (typeof root === `undefined` || withoutTrailingSlash(root.target) !== `P:`)
    return null;

  let isFirst = true;
  for (const node of parsed.nodes) {
    if (!Array.isArray(node))
      return null;

    // The folder entries are rebuilt below
    if (node.length === 2)
      continue;

    if (node.length !== 6)
      return null;

    const [location, locator, target, linkType, nodePath, aliases] = node;
    if (typeof location !== `string` || typeof locator !== `string` || typeof target !== `string` || typeof linkType !== `string`)
      return null;
    if (!isPlainText(nodePath) || !Array.isArray(aliases) || !aliases.every(isPlainText))
      return null;

    const known = knownPackages.get(locator);
    if (typeof known === `undefined` || target !== known.target || linkType !== known.linkType)
      return null;

    const packageNode: SerializedTreeNode = [location, locator, target, linkType, nodePath, aliases];

    if (isFirst) {
      isFirst = false;

      if (locator !== rootKey || location !== root.target || nodePath !== `` || aliases.length > 0 || !addNode(packageNode))
        return null;

      continue;
    }

    const separator = location.lastIndexOf(`/${NODE_MODULES}/`);
    if (separator === -1)
      return null;

    const parent = location.slice(0, separator);
    const nameParts = location.slice(separator + NODE_MODULES.length + 2).split(`/`);
    const isScoped = nameParts.length === 2;
    if (!parents.has(parent) || nameParts.length > 2 || !nameParts.every(isPlainName) || nameParts[0].startsWith(`@`) !== isScoped || nameParts[0] === `@`)
      return null;

    // The name has to be one this install knows the package under. That also keeps entries away from the names
    // the linker uses in a node_modules folder, and from names a filesystem would take for another entry's.
    if (!known.names.has(nameParts.join(`/`)))
      return null;

    if (!addNode(packageNode))
      return null;

    // Where the dependencies that aren't hoisted any higher go: into a copy, or into the folder of a portal (the
    // workspaces are in already, and the other links have no dependencies)
    if (linkType === LinkType.HARD)
      parents.add(location);
    else if (known.isPortal && target.startsWith(`P:`))
      parents.add(withoutTrailingSlash(target));

    // The folders between the first node_modules and the package, as `populateNodeModulesTree` records them
    const segments = location.split(`/`);
    const nodeModulesIndex = segments.indexOf(NODE_MODULES);
    for (let segmentCount = segments.length - 1; segmentCount > nodeModulesIndex; --segmentCount) {
      const dirPath = segments.slice(0, segmentCount).join(`/`);
      const dirEntry = segments[segmentCount];

      const dirNode = nodesByLocation.get(dirPath);
      if (typeof dirNode === `undefined`) {
        if (!addNode([dirPath, [dirEntry]])) {
          return null;
        }
      } else if (dirNode.length === 2) {
        if (dirNode[1].includes(dirEntry))
          break;

        dirNode[1].push(dirEntry);
      }
    }
  }

  if (isFirst || JSON.stringify(nodes) !== JSON.stringify(parsed.nodes))
    return null;

  return JSON.stringify({version: TREE_CACHE_VERSION, key, preserveSymlinksRequired: parsed.preserveSymlinksRequired, nodes});
}

// Shares the tree this install built with the machines that will install the same dependency graph
async function uploadTree(treeCache: TreeCache, remote: RemoteLinkCache) {
  let data: Buffer;
  try {
    data = await xfs.readFilePromise(treeCache.cachePath);
  } catch {
    return;
  }

  await remote.put(treeCache.remoteName, data);
}

type NodeModulesCustomData = {
  store: Map<LocatorHash, CustomPackageData>;
  // The binary targets that didn't exist during the last install, whose links an install would add if they appeared
  missingBinTargets?: Array<PortablePath>;
  // The binary targets whose absence made the last install write their package again. One that's gone once more
  // was removed after the install (by a build script, say), and writing the package again would never end.
  repairedBinTargets?: Array<PortablePath>;
  // The state file the last install wrote, which tells that node_modules comes from it (they're stored separately)
  stateFileHash?: string | null;
  // The tree the package map file was last written from, and the file as it was right after
  packageMap?: {key: string, size: number, mtimeMs: number};
};

// The content checksum of the package archive (used to address the global hardlinks store), without the cache key
async function getPackageChecksum(pkg: Package, fetchResult: FetchResult, project: Project) {
  if (fetchResult.checksum)
    return fetchResult.checksum.substring(fetchResult.checksum.indexOf(`/`) + 1);

  // Conditional packages have no checksum; keying them on their archive avoids rehashing all their files on every install
  if (project.conditionalLocators.has(pkg.locatorHash)) {
    const archivePath = fetchResult.packageFs.getRealPath();
    const archiveStat = await xfs.statPromise(archivePath).catch(() => null);
    if (archiveStat?.isFile()) {
      return hashUtils.makeHash(`conditional`, archivePath, `${archiveStat.size}`, `${archiveStat.mtimeMs}`);
    }
  }

  return null;
}

async function extractCustomPackageData(pkg: Package, fetchResult: FetchResult, {project, packageChecksum, packageDataCache, isPortableChecksum}: {project: Project, packageChecksum: string | null, packageDataCache: PackageDataCache, isPortableChecksum: boolean}) {
  // Workspaces aren't cached (their manifest can change between installs), but the project already loaded them.
  // Whether they have a binding.gyp is never looked at (the core builds workspaces, from their scripts only), so
  // there's no need to check the disk for one in every workspace on every install
  const workspace = project.tryWorkspaceByLocator(pkg);
  if (workspace !== null)
    return makeCustomPackageData(workspace.manifest, false);

  // An archive always holds the same manifest, so what was read from it once (by any install, of any project) is
  // remembered by checksum. Without this, an install that starts without an install state (a new clone or worktree,
  // or one whose state was removed) opens every archive, which costs more than writing the packages on macOS.
  if (packageChecksum !== null) {
    let cachedPackageData = packageDataCache.get(packageChecksum);

    // Not in the file of this machine: a remote may know it, along with the other packages of the project. It's
    // asked once per install, and only about archives that are the same everywhere.
    if (cachedPackageData === null && isPortableChecksum && packageDataCache.mayAskRemote) {
      // Unless an earlier install noted it next to the package in the global store, which is a small file away
      if (project.configuration.get(`nmMode`) === NodeModulesMode.HARDLINKS_GLOBAL) {
        // (That isn't something to share: the remote wasn't asked, so there would be nothing to add it to.)
        const storedPackageData = readStorePackageData(getGlobalHardlinksStorePath(project.configuration), packageChecksum);
        if (storedPackageData !== null) {
          return storedPackageData;
        }
      }

      if (await packageDataCache.fetchRemote()) {
        cachedPackageData = packageDataCache.get(packageChecksum);
      }
    }

    if (cachedPackageData !== null) {
      installProfile.count(`nm.installPackage.packageDataCached`);
      return cachedPackageData;
    }
  }

  // Packages already in the global store can be read from there, which is much cheaper than opening their archive
  if (packageChecksum !== null && project.configuration.get(`nmMode`) === NodeModulesMode.HARDLINKS_GLOBAL) {
    const customPackageData = extractCustomPackageDataFromStore(getGlobalHardlinksStorePath(project.configuration), packageChecksum);
    if (customPackageData !== null) {
      if (isPortableChecksum)
        packageDataCache.noteLearned();

      return customPackageData;
    }
  }

  installProfile.count(`nm.installPackage.packageDataFromArchive`);

  const manifest = await Manifest.tryFind(fetchResult.prefixPath, {baseFs: fetchResult.packageFs}) ?? new Manifest();
  const customPackageData = makeCustomPackageData(manifest, jsInstallUtils.hasBindingGyp(fetchResult));

  if (packageChecksum !== null)
    packageDataCache.set(packageChecksum, customPackageData);

  if (isPortableChecksum)
    packageDataCache.noteLearned();

  return customPackageData;
}

const PACKAGE_DATA_CACHE_VERSION = 1;

// Past this size the cache starts again from what the current install uses (it only ever grows otherwise)
const PACKAGE_DATA_CACHE_LIMIT = 200000;

function getPackageDataCachePath(configuration: Configuration) {
  return ppath.join(configuration.get(`globalFolder`), `nm-package-data-v${PACKAGE_DATA_CACHE_VERSION}.json` as Filename);
}

/**
 * The name, on a remote, of the package data of the archives this project installs: a hash of the checksums the
 * lockfile records, which are the same on every machine and operating system (packages that only some platforms
 * install have none).
 */
function getPackageDataRemoteName(project: Project) {
  const hash = crypto.createHash(`sha256`);
  for (const checksum of [...project.storedChecksums.values()].sort()) {
    hash.update(checksum);
    hash.update(`\0`);
  }

  return `nm-package-data/v${PACKAGE_DATA_CACHE_VERSION}/${hash.digest(`hex`)}.json.gz`;
}

// Most packages have no binaries, no install scripts and no binding.gyp; those are stored as 0
type PackageDataCacheEntry = 0 | [hasBindingGyp: 0 | 1, bin: Array<[string, string]>, scripts: Array<[string, string]>];

/**
 * What the linker needs from the manifest of the packages installed on this machine (see `StorePackageData`), by
 * archive checksum, in a single file of the global folder. It's read once, when the first package that isn't in the
 * install state is installed, and written back at the end of the installs that added something to it.
 *
 * It's a cache: a missing, unreadable or outdated file only costs the time to read the archives again, and installs
 * racing to update it at worst forget what the others just added.
 */
class PackageDataCache {
  private entries: Map<string, PackageDataCacheEntry> | null = null;
  private added: Map<string, PackageDataCacheEntry> = new Map();
  private used: Set<string> = new Set();

  // Asked at most once per install
  private remoteFetch: Promise<boolean> | null = null;
  // What the remote said, to pass on with what this install adds
  private remoteEntries: Map<string, PackageDataCacheEntry> = new Map();
  // How many packages neither this file nor a remote knew, among those whose archive is the same everywhere
  private learned = 0;

  constructor(private readonly path: PortablePath, private readonly remote: RemoteLinkCache | null = null, private readonly getRemoteName: () => string = () => ``) {
  }

  /**
   * The well-formed entries of a cache file. Those of a remote are held to more: a binary of a package is linked
   * under its name to its path, so neither may point out of where it belongs (a local file only ever holds what
   * an archive of this machine declared).
   */
  private static parse(data: any, {fromRemote}: {fromRemote: boolean}) {
    const entries = new Map<string, PackageDataCacheEntry>();
    if (data?.version !== PACKAGE_DATA_CACHE_VERSION || typeof data.packages !== `object` || data.packages === null)
      return entries;

    const isPairList = (value: unknown) => Array.isArray(value) && value.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === `string` && typeof pair[1] === `string`);

    // A binary is linked as `.bin/<name>` to `<package>/<path>`: the name has to be a file name, and the path has to
    // stay inside the package
    const isFileName = (value: string) => value.length > 0 && value.length <= 214 && value !== `.` && value !== `..` && !/[\\/]/.test(value) && !hasControlCharacter(value);
    const isConfinedPath = (value: string) => value.length > 0 && value.length <= 1024 && !hasControlCharacter(value) && !ppath.isAbsolute(value as PortablePath) && !/^[a-zA-Z]:/.test(value) && !value.split(/[\\/]/).includes(`..`);
    const isConfinedBin = ([name, target]: [string, string]) => isFileName(name) && isConfinedPath(target);
    // The only scripts the linker keeps (see `makeCustomPackageData`)
    const isBuildScript = ([name]: [string, string]) => name === `preinstall` || name === `install` || name === `postinstall`;

    for (const [checksum, entry] of Object.entries(data.packages)) {
      if (fromRemote && !/^[0-9a-f]{32,}$/.test(checksum))
        continue;

      if (entry === 0) {
        entries.set(checksum, entry);
      } else if (Array.isArray(entry) && entry.length === 3 && (entry[0] === 0 || entry[0] === 1) && isPairList(entry[1]) && isPairList(entry[2])) {
        if (!fromRemote || (entry[1].length <= 1000 && (entry[1] as Array<[string, string]>).every(isConfinedBin) && entry[2].length <= 3 && (entry[2] as Array<[string, string]>).every(isBuildScript))) {
          entries.set(checksum, entry as PackageDataCacheEntry);
        }
      }
    }

    return entries;
  }

  private read() {
    try {
      return PackageDataCache.parse(JSON.parse(xfs.readFileSync(this.path, `utf8`)), {fromRemote: false});
    } catch {
      return new Map<string, PackageDataCacheEntry>();
    }
  }

  // Unlike a tree, what a remote says about packages can't be checked without opening their archives, which is
  // the work it saves; and it ends up in the install state. So it's only taken from someone who signed it.
  get mayAskRemote() {
    return this.remote !== null && this.remote.isSigned && this.remoteFetch === null;
  }

  /**
   * Adds what a remote knows about the packages of this project to what this machine knows. Returns whether it
   * added anything. What it adds is kept like what is read from archives (it comes from someone this machine
   * trusts), so that the next install finds it here and doesn't ask.
   */
  async fetchRemote() {
    const remote = this.remote;
    if (remote === null || !remote.isSigned)
      return false;

    this.remoteFetch ??= (async () => {
      const data = await remote.get(this.getRemoteName());
      if (data === null)
        return false;

      let remoteEntries: Map<string, PackageDataCacheEntry>;
      try {
        remoteEntries = PackageDataCache.parse(JSON.parse(zlib.gunzipSync(data, {maxOutputLength: REMOTE_OBJECT_MAX_BYTES}).toString()), {fromRemote: true});
      } catch {
        installProfile.count(`nm.packageDataCache.remoteRejected`);
        return false;
      }

      const entries = this.entries ??= this.read();
      this.remoteEntries = remoteEntries;

      let added = 0;
      for (const [checksum, entry] of remoteEntries) {
        if (!entries.has(checksum)) {
          entries.set(checksum, entry);
          this.added.set(checksum, entry);
          added += 1;
        }
      }

      installProfile.count(`nm.packageDataCache.remoteEntries`, added);
      return added > 0;
    })();

    return await this.remoteFetch;
  }

  noteLearned() {
    this.learned += 1;
  }

  /**
   * Shares the data of the packages of this install (by archive checksum), when the install had to work some of
   * it out: either the remote had nothing for this project, or not everything. What the remote had stays in: an
   * install of a few workspaces must not take away what an install of the others shared.
   */
  async upload(packageData: Map<string, CustomPackageData>) {
    const remote = this.remote;
    if (remote === null || !remote.isSigned || !remote.canUpload || this.learned === 0)
      return;

    const merged = new Map(this.remoteEntries);
    for (const [checksum, customPackageData] of packageData)
      merged.set(checksum, PackageDataCache.makeEntry(customPackageData));

    const packages: Record<string, PackageDataCacheEntry> = {};
    for (const checksum of [...merged.keys()].sort())
      packages[checksum] = merged.get(checksum)!;

    await remote.put(this.getRemoteName(), zlib.gzipSync(JSON.stringify({version: PACKAGE_DATA_CACHE_VERSION, packages}), {level: 6}));
  }

  private static makeEntry({manifest, misc}: CustomPackageData): PackageDataCacheEntry {
    return manifest.bin.size === 0 && manifest.scripts.size === 0 && !misc.hasBindingGyp
      ? 0
      : [misc.hasBindingGyp ? 1 : 0, [...manifest.bin], [...manifest.scripts]];
  }

  get(packageChecksum: string): CustomPackageData | null {
    this.entries ??= installProfile.timeSync(`nm.packageDataCache.read`, () => this.read());

    const entry = this.entries.get(packageChecksum);
    if (typeof entry === `undefined`)
      return null;

    this.used.add(packageChecksum);

    const [hasBindingGyp, bin, scripts] = entry === 0 ? [0, [], []] : entry;

    return {
      manifest: {
        bin: new Map(bin as Array<[string, PortablePath]>),
        scripts: new Map(scripts),
      },
      misc: {
        hasBindingGyp: hasBindingGyp === 1,
      },
    };
  }

  set(packageChecksum: string, customPackageData: CustomPackageData) {
    const entry = PackageDataCache.makeEntry(customPackageData);

    this.added.set(packageChecksum, entry);
    this.entries?.set(packageChecksum, entry);
  }

  async persist() {
    if (this.added.size === 0)
      return;

    // Read again, in case another install added its own packages in the meantime
    let entries = this.read();
    if (entries.size + this.added.size > PACKAGE_DATA_CACHE_LIMIT)
      entries = new Map([...entries].filter(([checksum]) => this.used.has(checksum)));

    for (const [checksum, entry] of this.added)
      entries.set(checksum, entry);

    this.added.clear();

    const tmpPath = `${this.path}.${process.pid}-${crypto.randomBytes(4).toString(`hex`)}.tmp` as PortablePath;
    try {
      await xfs.mkdirPromise(ppath.dirname(this.path), {recursive: true});
      await xfs.writeFilePromise(tmpPath, JSON.stringify({version: PACKAGE_DATA_CACHE_VERSION, packages: Object.fromEntries(entries)}));
      await xfs.renamePromise(tmpPath, this.path);
    } catch {
      await xfs.removePromise(tmpPath).catch(() => {});
    }
  }
}

/**
 * What the linker needs from a package in the store, next to its index. The index lists every file of the package,
 * so parsing it just for the manifest costs more than everything else the linker does for the package.
 *
 * It's only written from a manifest that passed the same check as before linking it, so it holds what the archive
 * holds, even if the manifest is modified through node_modules later on.
 */
type StorePackageData = {
  version: 1;
  hasBindingGyp: boolean;
  bin: Array<[string, string]>;
  scripts: Array<[string, string]>;
};

// Synchronous on purpose: packages are installed one after the other, so each round-trip through the libuv threadpool
// would add up, while these calls only take a few microseconds each
function readStorePackageData(globalHardlinksStore: PortablePath, packageChecksum: string) {
  let packageData: StorePackageData | null = null;
  try {
    packageData = JSON.parse(xfs.readFileSync(getStorePackageDataPath(globalHardlinksStore, packageChecksum), `utf8`));
  } catch {}

  if (packageData?.version !== 1)
    return null;

  return {
    manifest: {
      bin: new Map(packageData.bin as Array<[string, PortablePath]>),
      scripts: new Map(packageData.scripts),
    },
    misc: {
      hasBindingGyp: packageData.hasBindingGyp,
    },
  };
}

function extractCustomPackageDataFromStore(globalHardlinksStore: PortablePath, packageChecksum: string) {
  const packageDataPath = getStorePackageDataPath(globalHardlinksStore, packageChecksum);

  const storedPackageData = readStorePackageData(globalHardlinksStore, packageChecksum);
  if (storedPackageData !== null)
    return storedPackageData;

  let index: Record<string, DirEntry>;
  try {
    index = JSON.parse(xfs.readFileSync(getStoreIndexPath(globalHardlinksStore, packageChecksum), `utf8`));
  } catch {
    return null;
  }

  // A binding.gyp symlink only counts if its target exists, which the index doesn't tell
  const bindingGyp = Object.hasOwn(index, `binding.gyp`) ? index[`binding.gyp`] : null;
  if (bindingGyp?.kind === DirEntryKind.SYMLINK)
    return null;

  const manifestEntry = Object.hasOwn(index, Filename.manifest) ? index[Filename.manifest] : null;

  let customPackageData: ReturnType<typeof makeCustomPackageData>;
  if (manifestEntry === null) {
    customPackageData = makeCustomPackageData(new Manifest(), bindingGyp !== null);
  } else {
    // Same check as before linking a file from the store, since it may have been modified through node_modules
    if (manifestEntry.kind !== DirEntryKind.FILE || !manifestEntry.digest || !manifestEntry.mtimeMs)
      return null;

    const manifestFile = {digest: manifestEntry.digest, mtimeMs: manifestEntry.mtimeMs};

    let content: string;
    try {
      if (!isStoreFileIntact(globalHardlinksStore, manifestFile))
        return null;

      content = xfs.readFileSync(getStoreContentPath(globalHardlinksStore, manifestFile.digest), `utf8`);
    } catch {
      return null;
    }

    customPackageData = makeCustomPackageData(Manifest.fromText(content), bindingGyp !== null);
  }

  writeStorePackageData(packageDataPath, {
    version: 1,
    hasBindingGyp: customPackageData.misc.hasBindingGyp,
    bin: [...customPackageData.manifest.bin],
    scripts: [...customPackageData.manifest.scripts],
  });

  return customPackageData;
}

function isStoreFileIntact(globalHardlinksStore: PortablePath, {digest, mtimeMs}: {digest: string, mtimeMs: number}) {
  let stats;
  try {
    stats = xfs.statSync(getStoreContentPath(globalHardlinksStore, digest));
  } catch {
    return false;
  }

  return stats.mtimeMs <= mtimeMs && stats.mtimeMs >= mtimeMs - MTIME_ACCURANCY;
}

// Written once per package, the next time it's installed from the store; failing to write it only costs performance
function writeStorePackageData(packageDataPath: PortablePath, packageData: StorePackageData) {
  const tmpPath = `${packageDataPath}.${process.pid}-${crypto.randomBytes(4).toString(`hex`)}.tmp` as PortablePath;
  try {
    xfs.writeFileSync(tmpPath, JSON.stringify(packageData));
    xfs.renameSync(tmpPath, packageDataPath);
  } catch {
    try {
      xfs.removeSync(tmpPath);
    } catch {}
  }
}

function makeCustomPackageData(manifest: Manifest, hasBindingGyp: boolean) {
  const preservedScripts = new Set([`preinstall`, `install`, `postinstall`]);
  const scripts = new Map([...manifest.scripts].filter(([scriptName]) => preservedScripts.has(scriptName)));

  return {
    manifest: {
      bin: manifest.bin,
      scripts,
    },
    misc: {
      hasBindingGyp,
    },
  };
}

async function writeInstallState(project: Project, locatorMap: NodeModulesLocatorMap, binSymlinks: BinSymlinkMap, nmMode: {value: NodeModulesMode}, {installChangedByUser}: {installChangedByUser: boolean}) {
  let locatorState = ``;

  locatorState += `# Warning: This file is automatically generated. Removing it is fine, but will\n`;
  locatorState += `# cause your node_modules installation to become invalidated.\n`;
  locatorState += `\n`;
  locatorState += `__metadata:\n`;
  locatorState += `  version: ${STATE_FILE_VERSION}\n`;
  locatorState += `  nmMode: ${nmMode.value}\n`;

  const locators = Array.from(locatorMap.keys()).sort();
  const topLevelLocator = structUtils.stringifyLocator(project.topLevelWorkspace.anchoredLocator);

  for (const locator of locators) {
    const installRecord = locatorMap.get(locator)!;
    locatorState += `\n`;
    locatorState += `${JSON.stringify(locator)}:\n`;
    locatorState += `  locations:\n`;

    for (const location of installRecord.locations) {
      const internalPath = ppath.contains(project.cwd, location);
      if (internalPath === null)
        throw new Error(`Assertion failed: Expected the path to be within the project (${location})`);

      locatorState += `    - ${JSON.stringify(internalPath)}\n`;
    }

    if (installRecord.aliases.length > 0) {
      locatorState += `  aliases:\n`;
      for (const alias of installRecord.aliases) {
        locatorState += `    - ${JSON.stringify(alias)}\n`;
      }
    }

    if (locator === topLevelLocator && binSymlinks.size > 0) {
      locatorState += `  bin:\n`;
      for (const [location, symlinks] of binSymlinks) {
        const internalPath = ppath.contains(project.cwd, location);
        if (internalPath === null)
          throw new Error(`Assertion failed: Expected the path to be within the project (${location})`);

        locatorState += `    ${JSON.stringify(internalPath)}:\n`;
        for (const [name, target] of symlinks) {
          const relativePath = ppath.relative(ppath.join(location, NODE_MODULES), target);
          locatorState += `      ${JSON.stringify(name)}: ${JSON.stringify(relativePath)}\n`;
        }
      }
    }
  }

  const rootPath = project.cwd;
  const installStatePath = ppath.join(rootPath, NODE_MODULES, INSTALL_STATE_FILE);

  try {
    // Force install state file rewrite, so that it has mtime bigger than all node_modules subfolders
    if (installChangedByUser)
      await xfs.removePromise(installStatePath);

    await xfs.changeFilePromise(installStatePath, locatorState, {
      automaticNewlines: true,
    });
  } finally {
    clearInstallStateCache(project);
  }
}

async function getInstallStateStatKey(project: Project) {
  const rootPath = project.cwd;
  const installStatePath = ppath.join(rootPath, NODE_MODULES, INSTALL_STATE_FILE);

  try {
    const stats = await xfs.statPromise(installStatePath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return null;
  }
}

async function findInstallState(project: Project, {unrollAliases = false}: {unrollAliases?: boolean} = {}): Promise<InstallState | null> {
  const rootPath = project.cwd;
  const installStatePath = ppath.join(rootPath, NODE_MODULES, INSTALL_STATE_FILE);

  let stats;
  try {
    stats = await xfs.statPromise(installStatePath);
  } catch {
  }

  if (!stats)
    return null;

  const locatorStateSource = await installProfile.span(`nm.state.read`, () => xfs.readFilePromise(installStatePath, `utf8`));
  const locatorState = installProfile.spanSync(`nm.state.parse`, () => parseSyml(locatorStateSource));
  installProfile.note(`nm.state.bytes`, locatorStateSource.length);

  // If we have a higher serialized version than we can handle, ignore the state alltogether
  if (locatorState.__metadata.version > STATE_FILE_VERSION)
    return null;

  const nmMode = locatorState.__metadata.nmMode || NodeModulesMode.CLASSIC;

  const locatorMap: NodeModulesLocatorMap = new Map();
  const binSymlinks: BinSymlinkMap = new Map();
  const endBuild = installProfile.start(`nm.state.build`);

  delete locatorState.__metadata;

  for (const [locatorStr, installRecord] of Object.entries(locatorState)) {
    const locations = installRecord.locations.map((location: PortablePath) => {
      return ppath.join(rootPath, location);
    });

    const recordSymlinks = installRecord.bin;
    if (recordSymlinks) {
      for (const [relativeLocation, locationSymlinks] of Object.entries(recordSymlinks)) {
        const location = ppath.join(rootPath, npath.toPortablePath(relativeLocation));
        const symlinks = miscUtils.getMapWithDefault(binSymlinks, location);
        for (const [name, target] of Object.entries(locationSymlinks as any)) {
          symlinks.set(name as Filename, npath.toPortablePath([location, NODE_MODULES, target].join(ppath.sep)));
        }
      }
    }

    locatorMap.set(locatorStr, {
      target: PortablePath.dot,
      linkType: LinkType.HARD,
      locations,
      aliases: installRecord.aliases || [],
    });

    if (unrollAliases && installRecord.aliases) {
      for (const reference of installRecord.aliases) {
        const {scope, name} = structUtils.parseLocator(locatorStr);

        const alias = structUtils.makeLocator(structUtils.makeIdent(scope, name), reference);
        const aliasStr = structUtils.stringifyLocator(alias);

        locatorMap.set(aliasStr, {
          target: PortablePath.dot,
          linkType: LinkType.HARD,
          locations,
          aliases: [],
        });
      }
    }
  }

  const locationTree = buildLocationTree(locatorMap, {skipPrefix: project.cwd});
  endBuild();

  return {locatorMap, binSymlinks, locationTree, nmMode, mtimeMs: stats.mtimeMs};
}

const removeDir = async (dir: PortablePath, options: {contentsOnly: boolean, innerLoop?: boolean, isWorkspaceDir?: boolean}): Promise<any> => {
  if (dir.split(ppath.sep).indexOf(NODE_MODULES) < 0)
    throw new Error(`Assertion failed: trying to remove dir that doesn't contain node_modules: ${dir}`);

  try {
    let dirStats;
    if (!options.innerLoop) {
      dirStats = await xfs.lstatPromise(dir);
      if ((!dirStats.isDirectory() && !dirStats.isSymbolicLink()) || (dirStats.isSymbolicLink() && !options.isWorkspaceDir)) {
        await xfs.unlinkPromise(dir);
        return;
      }
    }
    const entries = await xfs.readdirPromise(dir, {withFileTypes: true});
    for (const entry of entries) {
      const targetPath = ppath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== NODE_MODULES || (options && options.innerLoop)) {
          await removeDir(targetPath, {innerLoop: true, contentsOnly: false});
        }
      } else {
        await xfs.unlinkPromise(targetPath);
      }
    }

    const isExternalWorkspaceSymlink = !options.innerLoop && options.isWorkspaceDir && dirStats?.isSymbolicLink();
    if (!options.contentsOnly && !isExternalWorkspaceSymlink) {
      await xfs.rmdirPromise(dir);
    }
  } catch (e) {
    if (e.code !== `ENOENT` && e.code !== `ENOTEMPTY`) {
      throw e;
    }
  }
};

const CONCURRENT_OPERATION_LIMIT = 4;

type LocatorKey = string;
type LocationNode = {children: Map<Filename, LocationNode>, locator?: LocatorKey, linkType: LinkType};
type LocationRoot = PortablePath;

/**
 * Locations tree. It starts with the map of location roots and continues as maps
 * of nested directory entries.
 *
 * Example:
 *  Map {
 *   '' => children: Map {
 *     'react-apollo' => {
 *       children: Map {
 *         'node_modules' => {
 *           children: Map {
 *             '@apollo' => {
 *               children: Map {
 *                 'react-hooks' => {
 *                   children: Map {},
 *                   locator: '@apollo/react-hooks:virtual:cf...#npm:3.1.3'
 *                 }
 *               }
 *             }
 *           }
 *         }
 *       },
 *       locator: 'react-apollo:virtual:24...#npm:3.1.3'
 *     },
 *   },
 *   'packages/client' => children: Map {
 *     'node_modules' => Map {
 *       ...
 *     }
 *   }
 *   ...
 * }
 */
type LocationTree = Map<LocationRoot, LocationNode>;

const parseLocation = (location: PortablePath, {skipPrefix}: {skipPrefix: PortablePath}): {locationRoot: PortablePath, segments: Array<Filename>} => {
  const projectRelativePath = ppath.contains(skipPrefix, location);
  if (projectRelativePath === null)
    throw new Error(`Assertion failed: Writing attempt prevented to ${location} which is outside project root: ${skipPrefix}`);

  const allSegments = projectRelativePath
    .split(ppath.sep)
    // Ignore empty segments (after trailing slashes)
    .filter(segment => segment !== ``);
  const nmIndex = allSegments.indexOf(NODE_MODULES);

  // Project path, up until the first node_modules segment
  const relativeRoot = allSegments.slice(0, nmIndex).join(ppath.sep) as PortablePath;
  const locationRoot = ppath.join(skipPrefix, relativeRoot);

  // All segments that follow
  const segments = allSegments.slice(nmIndex) as Array<Filename>;

  return {locationRoot, segments};
};

const buildLocationTree = (locatorMap: NodeModulesLocatorMap | null, {skipPrefix}: {skipPrefix: PortablePath}): LocationTree => {
  const locationTree: LocationTree = new Map();
  if (locatorMap === null)
    return locationTree;

  const makeNode: () => LocationNode = () => ({
    children: new Map(),
    linkType: LinkType.HARD,
  });

  for (const [locator, info] of locatorMap.entries()) {
    if (info.linkType === LinkType.SOFT) {
      const internalPath = ppath.contains(skipPrefix, info.target);
      if (internalPath !== null) {
        const node = miscUtils.getFactoryWithDefault(locationTree, info.target, makeNode);
        node.locator = locator;
        node.linkType = info.linkType;
      }
    }

    for (const location of info.locations) {
      const {locationRoot, segments} = parseLocation(location, {skipPrefix});

      let node = miscUtils.getFactoryWithDefault(locationTree, locationRoot, makeNode);

      for (let idx = 0; idx < segments.length; ++idx) {
        const segment = segments[idx];
        // '.' segment exists only for top-level locator, skip it
        if (segment !== `.`) {
          const nextNode = miscUtils.getFactoryWithDefault(node.children, segment, makeNode);

          node.children.set(segment, nextNode);
          node = nextNode;
        }

        if (idx === segments.length - 1) {
          node.locator = locator;
          node.linkType = info.linkType;
        }
      }
    }
  }

  return locationTree;
};

const symlinkPromise = async (srcPath: PortablePath, dstPath: PortablePath, windowsLinkType: WindowsLinkType) => {
  // use junctions on windows if in classic mode
  if (process.platform === `win32` && windowsLinkType === WindowsLinkType.JUNCTIONS) {
    let stats;
    try {
      stats = await xfs.lstatPromise(srcPath);
    } catch {
    }

    if (!stats || stats.isDirectory()) {
      await xfs.symlinkPromise(srcPath, dstPath, `junction`);
      return;
    }
    // fall through to symlink
  }

  // use symlink if tests for junction case fail
  await xfs.symlinkPromise(ppath.relative(ppath.dirname(dstPath), srcPath), dstPath);
};

async function atomicFileWrite(tmpDir: PortablePath, dstPath: PortablePath, content: Buffer) {
  const tmpPath = ppath.join(tmpDir, `${crypto.randomBytes(16).toString(`hex`)}.tmp`);
  try {
    await xfs.writeFilePromise(tmpPath, content);
    try {
      await xfs.linkPromise(tmpPath, dstPath);
    } catch {
    }
  } finally {
    await xfs.unlinkPromise(tmpPath);
  }
}

async function copyFilePromise({srcPath, dstPath, entry, globalHardlinksStore, baseFs, nmMode}: {srcPath: PortablePath, dstPath: PortablePath, entry: DirEntry, globalHardlinksStore: PortablePath | null, baseFs: FakeFS<PortablePath>, nmMode: {value: NodeModulesMode}}) {
  if (entry.kind === DirEntryKind.FILE) {
    if (nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL && globalHardlinksStore && entry.digest) {
      const contentFilePath = getStoreContentPath(globalHardlinksStore, entry.digest);

      let doesContentFileExist;
      try {
        const stats = await xfs.statPromise(contentFilePath);

        if (stats && (!entry.mtimeMs || stats.mtimeMs > entry.mtimeMs || stats.mtimeMs < entry.mtimeMs - MTIME_ACCURANCY)) {
          const contentDigest = await hashUtils.checksumFile(contentFilePath, {baseFs: xfs, algorithm: `sha1`});
          if (contentDigest !== entry.digest) {
            // If file content was modified by the user, or corrupted, we first move it out of the way
            const tmpPath = ppath.join(globalHardlinksStore, `${crypto.randomBytes(16).toString(`hex`)}.tmp`);
            await xfs.renamePromise(contentFilePath, tmpPath);

            // Then we overwrite the temporary file, thus restorting content of original file in all the linked projects
            const content = await baseFs.readFilePromise(srcPath);
            await xfs.writeFilePromise(tmpPath, content);

            try {
            // Then we try to move content file back on its place, if its still free
            // If we fail here, it means that some other process or thread has created content file
            // And this is okay, we will end up with two content files, but both with original content, unlucky files will have `.tmp` extension
              await xfs.linkPromise(tmpPath, contentFilePath);
              entry.mtimeMs = new Date().getTime();
              await xfs.unlinkPromise(tmpPath);
            } catch {
            }
          } else {
            // Record the mtime we just verified, otherwise a stale value makes us rehash the file on every install
            entry.mtimeMs = Math.ceil(stats.mtimeMs);
          }
        }

        await xfs.linkPromise(contentFilePath, dstPath);
        doesContentFileExist = true;
      } catch {
        doesContentFileExist = false;
      }

      if (!doesContentFileExist) {
        const content = await baseFs.readFilePromise(srcPath);
        await atomicFileWrite(globalHardlinksStore, contentFilePath, content);
        entry.mtimeMs = new Date().getTime();
        try {
          await xfs.linkPromise(contentFilePath, dstPath);
        } catch (e) {
          if (e && e.code && e.code == `EXDEV`) {
            nmMode.value = NodeModulesMode.HARDLINKS_LOCAL;
            await baseFs.copyFilePromise(srcPath, dstPath);
          }
        }
      }
    } else {
      await baseFs.copyFilePromise(srcPath, dstPath);
    }
    const mode = entry.mode & 0o777;
    // An optimization - files will have rw-r-r permissions (0o644) by default, we can skip chmod for them
    if (mode !== 0o644) {
      await xfs.chmodPromise(dstPath, mode);
    }
  }
}

enum DirEntryKind {
  FILE = `file`, DIRECTORY = `directory`, SYMLINK = `symlink`,
}

type DirEntry = {
  kind: DirEntryKind.FILE;
  mode: number;
  digest?: string;
  mtimeMs?: number;
} | {
  kind: DirEntryKind. DIRECTORY;
} | {
  kind: DirEntryKind.SYMLINK;
  symlinkTo: PortablePath;
};

// The main thread reads (and decompresses) the files, which are sent to the worker in batches of a bounded size, so
// that large packages aren't kept in memory as a whole
const WRITE_BATCH_SIZE = 16 * 1024 * 1024;

async function writePackageFromArchive(materializer: Materializer, dstDir: PortablePath, srcDir: PortablePath, {baseFs}: {baseFs: FakeFS<PortablePath>}) {
  const nativeDstDir = npath.fromPortablePath(dstDir);

  let batch: Array<MaterializerWriteEntry> = [];
  let batchSize = 0;

  const flush = async () => {
    const entries = batch;
    batch = [];
    batchSize = 0;

    await installProfile.time(`nm.archive.write`, () => materializer.write({dstDir: nativeDstDir, entries}));
  };

  // Same traversal as `getEntriesRecursive` in `copyPromise`
  const visit = async (relativePath: PortablePath) => {
    const srcPath = ppath.join(srcDir, relativePath);

    for (const entry of installProfile.timeSync(`nm.archive.readdir`, () => baseFs.readdirSync(srcPath, {withFileTypes: true}))) {
      const relativeEntryPath = ppath.join(relativePath, entry.name);
      const srcEntryPath = ppath.join(srcPath, entry.name);

      if (entry.isFile()) {
        // Always a copy, since it's transferred to a worker: the buffer may be a view on a larger one, or one the
        // archive keeps in its cache (transferring would empty it)
        const content = installProfile.timeSync(`nm.archive.read`, () => new Uint8Array(baseFs.readFileSync(srcEntryPath)));
        installProfile.count(`nm.archive.bytes`, content.byteLength);
        batch.push({relativePath: npath.fromPortablePath(relativeEntryPath), kind: `file`, mode: baseFs.lstatSync(srcEntryPath).mode, content});

        batchSize += content.byteLength;
        if (batchSize >= WRITE_BATCH_SIZE) {
          await flush();
        }
      } else if (entry.isDirectory()) {
        batch.push({relativePath: npath.fromPortablePath(relativeEntryPath), kind: `directory`});
        if (relativeEntryPath !== NODE_MODULES) {
          await visit(relativeEntryPath);
        }
      } else if (entry.isSymbolicLink()) {
        batch.push({relativePath: npath.fromPortablePath(relativeEntryPath), kind: `symlink`, symlinkTo: npath.fromPortablePath(baseFs.readlinkSync(srcEntryPath))});
      } else {
        throw new Error(`Unsupported file type (file: ${srcEntryPath}, mode: 0o${baseFs.statSync(srcEntryPath).mode.toString(8).padStart(6, `0`)})`);
      }
    }
  };

  await visit(PortablePath.dot);
  await flush();
}

function getStoreIndexPath(globalHardlinksStore: PortablePath, packageChecksum: string) {
  return ppath.join(globalHardlinksStore, packageChecksum.substring(0, 2) as Filename, `${packageChecksum.substring(2)}.json` as Filename);
}

function getStorePackageDataPath(globalHardlinksStore: PortablePath, packageChecksum: string) {
  return ppath.join(globalHardlinksStore, packageChecksum.substring(0, 2) as Filename, `${packageChecksum.substring(2)}.pkgdata` as Filename);
}

function getStoreContentPath(globalHardlinksStore: PortablePath, digest: string) {
  return ppath.join(globalHardlinksStore, digest.substring(0, 2) as Filename, `${digest.substring(2)}.dat` as Filename);
}

const copyPromise = async (dstDir: PortablePath, srcDir: PortablePath, {baseFs, globalHardlinksStore, nmMode, windowsLinkType: windowsLinkType, packageChecksum, materializer}: {baseFs: FakeFS<PortablePath>, globalHardlinksStore: PortablePath | null, nmMode: {value: NodeModulesMode}, windowsLinkType: WindowsLinkType, packageChecksum: string | null, materializer: Materializer | null}) => {
  // Packages that are already in the store, and intact, are linked from worker threads
  if (materializer !== null && nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL && globalHardlinksStore && packageChecksum) {
    const done = await materializer.linkFromStore({
      dstDir: npath.fromPortablePath(dstDir),
      indexPath: npath.fromPortablePath(getStoreIndexPath(globalHardlinksStore, packageChecksum)),
      storePath: npath.fromPortablePath(globalHardlinksStore),
      mtimeAccuracy: MTIME_ACCURANCY,
    });

    if (done) {
      installProfile.count(`nm.copy.linkedFromStore`);
      return;
    }

    // A package the store has never seen (no index) is added to it by the worker threads too, straight from its
    // archive. With an index that doesn't check out, the store has to be verified or repaired: that stays here.
    const indexPath = getStoreIndexPath(globalHardlinksStore, packageChecksum);
    const archivePath = getArchivePart(srcDir, `.zip`);
    const prefix = archivePath !== null ? srcDir.substring(archivePath.length).replace(/^\/+|\/+$/g, ``) : ``;
    if (!materializer.storeOnAnotherDevice && archivePath !== null && prefix !== `` && !xfs.existsSync(indexPath)) {
      const stored = await installProfile.time(`nm.copy.storedByWorker`, () => materializer.storeFromArchive({
        archivePath: npath.fromPortablePath(archivePath),
        prefix,
        dstDir: npath.fromPortablePath(dstDir),
        indexPath: npath.fromPortablePath(indexPath),
        storePath: npath.fromPortablePath(globalHardlinksStore),
      }));

      if (stored) {
        installProfile.count(`nm.copy.storedByWorker`);
        return;
      }
    }

    // A link failed because the store is on another filesystem (two mounts of one device, which the check
    // before the install can't tell apart): nothing can be linked from it, and the install goes on as
    // hardlinks-local
    if (materializer.storeOnAnotherDevice) {
      nmMode.value = NodeModulesMode.HARDLINKS_LOCAL;
    }
  }

  if (materializer !== null && nmMode.value !== NodeModulesMode.HARDLINKS_GLOBAL) {
    // Packages that live in a plain zip archive are read, decompressed and written by the worker threads
    const archivePath = getArchivePart(srcDir, `.zip`);
    // The package folder inside the archive (source paths come with a trailing slash)
    const prefix = archivePath !== null ? srcDir.substring(archivePath.length).replace(/^\/+|\/+$/g, ``) : ``;
    if (archivePath !== null && prefix !== ``) {
      const done = await installProfile.time(`nm.copy.extractedByWorker`, () => materializer.extractFromArchive({
        archivePath: npath.fromPortablePath(archivePath),
        prefix,
        dstDir: npath.fromPortablePath(dstDir),
      }));

      if (done) {
        installProfile.count(`nm.copy.extractedByWorker`);
        return;
      }
    }

    // Other packages are read from their archive on the main thread, and written from the worker threads
    installProfile.count(`nm.copy.writtenFromArchive`);
    await installProfile.time(`nm.copy.fromArchive`, () => writePackageFromArchive(materializer, dstDir, srcDir, {baseFs}));
    return;
  }

  installProfile.count(`nm.copy.mainThread`);
  await xfs.mkdirPromise(dstDir, {recursive: true});

  const getEntriesRecursive = async (relativePath: PortablePath = PortablePath.dot): Promise<Map<PortablePath, DirEntry>> => {
    const srcPath = ppath.join(srcDir, relativePath);
    const entries = await baseFs.readdirPromise(srcPath, {withFileTypes: true});
    const entryMap = new Map();

    for (const entry of entries) {
      const relativeEntryPath = ppath.join(relativePath, entry.name);
      let entryValue: DirEntry;
      const srcEntryPath = ppath.join(srcPath, entry.name);
      if (entry.isFile()) {
        entryValue = {kind: DirEntryKind.FILE, mode: (await baseFs.lstatPromise(srcEntryPath)).mode};
        if (nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL) {
          const digest = await hashUtils.checksumFile(srcEntryPath, {baseFs, algorithm: `sha1`});
          entryValue.digest = digest;
        }
      } else if (entry.isDirectory()) {
        entryValue = {kind: DirEntryKind.DIRECTORY};
      } else  if (entry.isSymbolicLink()) {
        entryValue = {kind: DirEntryKind.SYMLINK, symlinkTo: await baseFs.readlinkPromise(srcEntryPath)};
      } else {
        throw new Error(`Unsupported file type (file: ${srcEntryPath}, mode: 0o${await baseFs.statSync(srcEntryPath).mode.toString(8).padStart(6, `0`)})`);
      }

      entryMap.set(relativeEntryPath, entryValue);
      if (entry.isDirectory() && relativeEntryPath !== NODE_MODULES) {
        const childEntries = await getEntriesRecursive(relativeEntryPath);
        for (const [childRelativePath, childEntry] of childEntries) {
          entryMap.set(childRelativePath, childEntry);
        }
      }
    }

    return entryMap;
  };

  let allEntries: Map<PortablePath, DirEntry>;
  if (nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL && globalHardlinksStore && packageChecksum) {
    try {
      allEntries = new Map(Object.entries(JSON.parse(await xfs.readFilePromise(getStoreIndexPath(globalHardlinksStore, packageChecksum), `utf8`)))) as Map<PortablePath, DirEntry>;
    } catch {
      allEntries = await getEntriesRecursive();
    }
  } else {
    allEntries = await getEntriesRecursive();
  }

  let mtimesChanged = false;
  for (const [relativePath, entry] of allEntries) {
    const srcPath = ppath.join(srcDir, relativePath);
    const dstPath = ppath.join(dstDir, relativePath);
    if (entry.kind === DirEntryKind.DIRECTORY) {
      await xfs.mkdirPromise(dstPath, {recursive: true});
    } else if (entry.kind === DirEntryKind.FILE) {
      const originalMtime = entry.mtimeMs;
      await copyFilePromise({srcPath, dstPath, entry, nmMode, baseFs, globalHardlinksStore});
      if (entry.mtimeMs !== originalMtime) {
        mtimesChanged = true;
      }
    } else if (entry.kind === DirEntryKind.SYMLINK) {
      await symlinkPromise(ppath.resolve(ppath.dirname(dstPath), entry.symlinkTo), dstPath, windowsLinkType);
    }
  }

  if (nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL && globalHardlinksStore && mtimesChanged && packageChecksum) {
    const entriesJsonPath = getStoreIndexPath(globalHardlinksStore, packageChecksum);
    await xfs.removePromise(entriesJsonPath);
    await atomicFileWrite(globalHardlinksStore, entriesJsonPath, Buffer.from(JSON.stringify(Object.fromEntries(allEntries))));
  }
};

/**
 * Synchronizes previous install state with the actual directories available on disk
 *
 * @param locationTree location tree
 * @param binSymlinks bin symlinks map
 * @param stateMtimeMs state file timestamp (this file is written after all node_modules files and directories)
 *
 * @returns location tree and bin symlinks with modules, unavailable on disk, removed
 */
function syncPreinstallStateWithDisk(locationTree: LocationTree, binSymlinks: BinSymlinkMap, stateMtimeMs: number, project: Project, {previouslyRepairedBinTargets = []}: {previouslyRepairedBinTargets?: Array<PortablePath>} = {}): {locationTree: LocationTree, binSymlinks: BinSymlinkMap, locatorLocations: Map<LocatorKey, Set<PortablePath>>, installChangedByUser: boolean, somethingMissing: boolean, missingBinTarget: boolean, damagedLocations: Map<PortablePath, Array<PortablePath>>} {
  const refinedLocationTree: LocationTree = new Map();
  const refinedBinSymlinks = new Map();
  const locatorLocations = new Map();
  let installChangedByUser = false;
  // Whether something the last install wrote is gone (as opposed to only added to, which installs leave alone)
  let somethingMissing = false;

  // A package folder can be on disk and still be incomplete: an install cut off by a crash, files removed by hand.
  // The only files of a package the linker knows by name are the targets of the binaries it linked, which were there
  // when the links were made. A package that lost one is reported, with the targets it lost, so that the install
  // writes its files again. Left alone, its link would dangle after every install, and none would be skipped again.
  const damagedLocations = new Map<PortablePath, Array<PortablePath>>();
  const repairedBefore = new Set(previouslyRepairedBinTargets);
  let missingBinTarget = false;

  for (const [location, symlinks] of binSymlinks) {
    const nmPath = ppath.join(location, NODE_MODULES);

    for (const target of symlinks.values()) {
      installProfile.count(`nm.sync.binTargets`);
      const targetPath = ppath.resolve(target);
      if (xfs.existsSync(targetPath))
        continue;

      missingBinTarget = true;

      // The last install wrote this package again for this very target, and it's gone once more: something
      // removes it after the install. The link is dropped instead, as for any target that doesn't exist.
      if (repairedBefore.has(targetPath))
        continue;

      // Only the packages installed in this node_modules folder: a workspace's own binaries live outside of it
      const segments = ppath.relative(nmPath, targetPath).split(ppath.sep);
      const nameLength = segments[0].startsWith(`@`) ? 2 : 1;
      if (segments[0] === `..` || segments[0] === `` || segments.length <= nameLength)
        continue;

      const packageLocation = ppath.join(nmPath, ...segments.slice(0, nameLength) as Array<Filename>);

      // Only a real folder in a real node_modules folder is ours to write again. Workspaces, portals and links made
      // by hand are symlinks, and so can be the scope folder or node_modules itself: what's behind isn't ours.
      let isOurFolder = false;
      try {
        isOurFolder = xfs.lstatSync(packageLocation).isDirectory()
          && xfs.realpathSync(packageLocation) === ppath.join(xfs.realpathSync(location), NODE_MODULES, ...segments.slice(0, nameLength) as Array<Filename>);
      } catch {}

      if (isOurFolder) {
        miscUtils.getArrayWithDefault(damagedLocations, packageLocation).push(targetPath);
      }
    }
  }

  const syncNodeWithDisk = (parentPath: PortablePath, entry: Filename, parentNode: LocationNode, refinedNode: LocationNode, parentDiskEntries: Set<Filename>) => {
    installProfile.count(`nm.sync.nodes`);

    let doesExistOnDisk = true;
    const entryPath = ppath.join(parentPath, entry);
    let childDiskEntries = new Set<Filename>();

    if (entry === NODE_MODULES || entry.startsWith(`@`)) {
      let stats;
      try {
        stats = xfs.statSync(entryPath);
      } catch {}

      doesExistOnDisk = !!stats;

      if (!stats) {
        installChangedByUser = true;
      } else if (stats.mtimeMs > stateMtimeMs) {
        installChangedByUser = true;
        childDiskEntries = new Set(xfs.readdirSync(entryPath));
      } else {
        childDiskEntries = new Set(parentNode.children.get(entry)!.children.keys());
      }

      const binarySymlinks = binSymlinks.get(parentPath);
      if (binarySymlinks) {
        const binPath = ppath.join(parentPath, NODE_MODULES, DOT_BIN);
        let binStats;
        try {
          binStats = xfs.statSync(binPath);
        } catch {}

        if (!binStats) {
          installChangedByUser = true;
          somethingMissing = true;
        } else if (binStats.mtimeMs > stateMtimeMs) {
          installChangedByUser = true;

          const diskEntries = new Set(xfs.readdirSync(binPath));
          const refinedBinarySymlinks = new Map();
          refinedBinSymlinks.set(parentPath, refinedBinarySymlinks);

          for (const [entry, target] of binarySymlinks) {
            if (diskEntries.has(entry)) {
              refinedBinarySymlinks.set(entry, target);
            } else {
              somethingMissing = true;
            }
          }
        } else {
          refinedBinSymlinks.set(parentPath, binarySymlinks);
        }
      }
    } else {
      doesExistOnDisk = parentDiskEntries.has(entry);
    }

    const node = parentNode.children.get(entry)!;
    if (doesExistOnDisk) {
      const {linkType, locator} = node;
      const childRefinedNode = {children: new Map(), linkType, locator};
      refinedNode.children.set(entry, childRefinedNode);
      if (locator) {
        const locations = miscUtils.getSetWithDefault(locatorLocations, locator);
        locations.add(entryPath);
        locatorLocations.set(locator, locations);
      }

      for (const childEntry of node.children.keys()) {
        syncNodeWithDisk(entryPath, childEntry, node, childRefinedNode, childDiskEntries);
      }
    } else {
      somethingMissing = true;
      if (node.locator) {
        project.storedBuildState.delete(structUtils.parseLocator(node.locator).locatorHash);
      }
    }
  };

  for (const [workspaceRoot, node] of locationTree) {
    const {linkType, locator} = node;
    const refinedNode = {children: new Map(), linkType, locator};
    refinedLocationTree.set(workspaceRoot, refinedNode);
    if (locator) {
      const locations = miscUtils.getSetWithDefault(locatorLocations, node.locator);
      locations.add(workspaceRoot);
      locatorLocations.set(node.locator, locations);
    }

    if (node.children.has(NODE_MODULES)) {
      syncNodeWithDisk(workspaceRoot, NODE_MODULES, node, refinedNode, new Set());
    }
  }

  return {locationTree: refinedLocationTree, binSymlinks: refinedBinSymlinks, locatorLocations, installChangedByUser, somethingMissing, missingBinTarget, damagedLocations};
}

function isLinkLocator(locatorKey: LocatorKey): boolean {
  let descriptor = structUtils.parseDescriptor(locatorKey);
  if (structUtils.isVirtualDescriptor(descriptor))
    descriptor = structUtils.devirtualizeDescriptor(descriptor);

  return descriptor.range.startsWith(`link:`);
}

async function createBinSymlinkMap(installState: NodeModulesLocatorMap, locationTree: LocationTree, projectRoot: PortablePath, {loadManifest, missingBinTargets}: {loadManifest: LoadManifest, missingBinTargets: Array<PortablePath>}) {
  const locatorScriptMap = new Map<LocatorKey, Map<string, string>>();
  // Targets already found on disk, at the first location of their package
  const existingTargets = new Set<PortablePath>();
  for (const [locatorKey, {locations}] of installState) {
    const manifest = !isLinkLocator(locatorKey)
      ? await loadManifest(locatorKey, locations[0])
      : null;

    const bin = new Map();
    if (manifest) {
      for (const [name, value] of manifest.bin) {
        if (value === ``)
          continue;

        const target = ppath.join(locations[0], value);
        if (xfs.existsSync(target)) {
          bin.set(name, value);
          existingTargets.add(target);
        } else {
          missingBinTargets.push(target);
        }
      }
    }

    locatorScriptMap.set(locatorKey, bin);
  }

  const binSymlinks: BinSymlinkMap = new Map();

  const getBinSymlinks = (location: PortablePath, parentLocatorLocation: PortablePath, node: LocationNode): Map<Filename, PortablePath> => {
    const symlinks = new Map();
    const internalPath = ppath.contains(projectRoot, location);
    if (node.locator && internalPath !== null) {
      const binScripts = locatorScriptMap.get(node.locator)!;
      for (const [filename, scriptPath] of binScripts) {
        const symlinkTarget = ppath.join(location, npath.toPortablePath(scriptPath));

        // Every place a package is installed at holds the same files, unless one of them was changed by hand or
        // couldn't be written again. A link is only made where its target is, as at the first location, and the
        // missing target is remembered: the state has to say what the next up-to-date check will find on disk.
        if (!existingTargets.has(symlinkTarget) && !xfs.existsSync(symlinkTarget)) {
          missingBinTargets.push(symlinkTarget);
          continue;
        }

        symlinks.set(filename, symlinkTarget);
      }
      for (const [childLocation, childNode] of node.children) {
        const absChildLocation = ppath.join(location, childLocation);
        const childSymlinks = getBinSymlinks(absChildLocation, absChildLocation, childNode);
        if (childSymlinks.size > 0) {
          binSymlinks.set(location, new Map([...(binSymlinks.get(location) || new Map()), ...childSymlinks]));
        }
      }
    } else {
      for (const [childLocation, childNode] of node.children) {
        const childSymlinks = getBinSymlinks(ppath.join(location, childLocation), parentLocatorLocation, childNode);
        for (const [name, symlinkTarget] of childSymlinks) {
          symlinks.set(name, symlinkTarget);
        }
      }
    }
    return symlinks;
  };

  for (const [location, node] of locationTree) {
    const symlinks = getBinSymlinks(location, location, node);
    if (symlinks.size > 0) {
      binSymlinks.set(location, new Map([...(binSymlinks.get(location) || new Map()), ...symlinks]));
    }
  }

  return binSymlinks;
}

// The same locators are compared once per location they're installed at, in both the previous and the new tree;
// parsing them (and hashing their devirtualized form) once each is enough
const realLocatorHashes = new Map<LocatorKey, LocatorHash>();

const getRealLocatorHash = (locatorKey: LocatorKey) => {
  let realLocatorHash = realLocatorHashes.get(locatorKey);
  if (typeof realLocatorHash === `undefined`) {
    let locator = structUtils.parseLocator(locatorKey);
    if (structUtils.isVirtualLocator(locator))
      locator = structUtils.devirtualizeLocator(locator);

    realLocatorHashes.set(locatorKey, realLocatorHash = locator.locatorHash);
  }

  return realLocatorHash;
};

const areRealLocatorsEqual = (locatorKey1?: LocatorKey, locatorKey2?: LocatorKey) => {
  if (!locatorKey1 || !locatorKey2)
    return locatorKey1 === locatorKey2;

  return locatorKey1 === locatorKey2 || getRealLocatorHash(locatorKey1) === getRealLocatorHash(locatorKey2);
};

/**
 * Tells whether the node_modules folders still match what the last install
 * wrote, without changing them. The core only asks once it knows that none of
 * the install inputs changed since that install.
 */
export async function isNodeModulesUpToDate(project: Project): Promise<boolean> {
  // A tree written as hardlinks-local because the store is on another filesystem is the tree this setting gives
  const preinstallState = await installProfile.span(`nm.upToDate.findInstallState`, () => findInstallState(project));
  if (preinstallState === null || !isRecordedNmModeCurrent(project, preinstallState.nmMode))
    return false;

  // node_modules and the install state are written separately (an install may stop in between, and CI may restore
  // them from different caches), so they must both come from the last install
  const customData = project.linkersCustomData.get(new NodeModulesLinker().getCustomDataKey()) as NodeModulesCustomData | undefined;
  if (!Array.isArray(customData?.missingBinTargets) || typeof customData.stateFileHash !== `string`)
    return false;

  if (await installProfile.span(`nm.upToDate.stateFileHash`, () => getStateFileHash(project)) !== customData.stateFileHash)
    return false;

  // Same check as the one an install does to find out what the user changed on disk. The install only puts back what
  // went missing (folders and files added since, such as caches, are left alone), so that's all that matters here
  // Binaries are only linked where their targets exist, so an install would remove the links of the targets that
  // disappeared (and write the package again when it's one of ours that lost its file), and add those of the ones that
  // appeared since (e.g. workspace binaries built after the last install)
  const {somethingMissing, missingBinTarget} = installProfile.spanSync(`nm.upToDate.syncWithDisk`, () => syncPreinstallStateWithDisk(preinstallState.locationTree, preinstallState.binSymlinks, preinstallState.mtimeMs, project, {previouslyRepairedBinTargets: customData.repairedBinTargets}));
  if (somethingMissing || missingBinTarget)
    return false;

  const endBinTargets = installProfile.start(`nm.upToDate.binTargets`);
  installProfile.count(`nm.upToDate.missingBinTargets`, customData.missingBinTargets.length);
  for (const target of customData.missingBinTargets)
    if (xfs.existsSync(target))
      return false;

  endBinTargets();

  return true;
}

async function getStateFileHash(project: Project) {
  try {
    const content = await xfs.readFilePromise(ppath.join(project.cwd, NODE_MODULES, INSTALL_STATE_FILE));
    return crypto.createHash(`sha1`).update(content).digest(`hex`);
  } catch {
    return null;
  }
}

export function getGlobalHardlinksStore(configuration: Configuration): PortablePath {
  return ppath.join(configuration.get(`globalFolder`), `store` as Filename);
}

export function getDirCloneStore(configuration: Configuration): PortablePath {
  return ppath.join(configuration.get(`globalFolder`), `nm-dir-clone` as Filename);
}

const getLocationPackageRoot = (targetPath: PortablePath): PortablePath => {
  const parts = targetPath.split(ppath.sep);
  const nmIndex = parts.lastIndexOf(NODE_MODULES);
  if (nmIndex < 0 || nmIndex == parts.length - 1)
    throw new Error(`Assertion failed. Path is outside of any node_modules package ${targetPath}`);

  return parts.slice(0, nmIndex + (parts[nmIndex + 1].startsWith(`@`) ? 3 : 2)).join(ppath.sep) as PortablePath;
};

function getGlobalHardlinksStorePath(configuration: Configuration) {
  return ppath.join(getGlobalHardlinksStore(configuration), `v1` as Filename);
}

/**
 * The link mode an install can use. hardlinks-global needs the store and the
 * project on one filesystem: across two devices no file of the store can be
 * linked into node_modules, so the install works as hardlinks-local, and that
 * is what its state file records. Knowing this before the install starts
 * means that no package is tried against the store, and that the next
 * install finds the mode it expects instead of writing the tree again.
 *
 * Two mounts of one device look the same here although links between them
 * fail too; there the first failed link switches the mode, as it always did.
 */
function getUsableNmMode(project: Project): NodeModulesMode {
  const nmModeSetting = project.configuration.get(`nmMode`);
  if (nmModeSetting !== NodeModulesMode.HARDLINKS_GLOBAL)
    return nmModeSetting;

  try {
    // The store, or the closest folder above it that exists
    let storeDir = getGlobalHardlinksStorePath(project.configuration);
    while (!xfs.existsSync(storeDir) && ppath.dirname(storeDir) !== storeDir)
      storeDir = ppath.dirname(storeDir);

    // The links go into node_modules, which can be a symlink or a mount of its own; until it exists, it is going
    // to be a folder of the project
    const nmDir = ppath.join(project.cwd, NODE_MODULES);
    const linkDir = xfs.existsSync(nmDir) ? nmDir : project.cwd;

    if (xfs.statSync(storeDir).dev !== xfs.statSync(linkDir).dev) {
      return NodeModulesMode.HARDLINKS_LOCAL;
    }
  } catch {
    // Not knowing is not a reason to change mode
  }

  return nmModeSetting;
}

/**
 * Whether the mode an earlier install recorded in its state file is one this
 * install continues from: the mode of the settings, as always, or the mode
 * this install can use. A tree recorded as hardlinks-global that was put on a
 * filesystem its store isn't on (restored from a cache, say) is kept, as it
 * always was; so is a tree an install had to write as hardlinks-local for
 * that reason. Anything else is a change of mode, and a new tree.
 */
function isRecordedNmModeCurrent(project: Project, recordedNmMode: NodeModulesMode) {
  return recordedNmMode === project.configuration.get(`nmMode`) || recordedNmMode === getUsableNmMode(project);
}

/**
 * Mutate binSymlinks by removing binaries related to the changedLocations.
 */
function invalidateBinSymlinks(binSymlinks: BinSymlinkMap, changedLocations: Set<PortablePath>): void {
  for (const binSymlinkMap of binSymlinks.values()) {
    for (const [binFile, binLocation] of binSymlinkMap) {
      if (changedLocations.has(getLocationPackageRoot(binLocation))) {
        binSymlinkMap.delete(binFile);
      }
    }
  }
}

type PersistNodeModulesOptions = {
  project: Project;
  baseFs: FakeFS<PortablePath>;
  report: Report;
  loadManifest: LoadManifest;
  realLocatorChecksums: Map<LocatorHash, string | null>;
  missingBinTargets: Array<PortablePath>;
  // The targets the previous install wrote packages again for, and (filled here) the ones this install does it for
  previouslyRepairedBinTargets: Array<PortablePath>;
  repairedBinTargets: Array<PortablePath>;
};

// The package map of the tree being installed, built only if its file turns out to need writing
type PackageMapSource = {
  isUpToDate: () => boolean;
  build: () => ReturnType<typeof buildPackageMap>;
};

async function persistNodeModules(preinstallState: InstallState, installState: NodeModulesLocatorMap, packageMap: PackageMapSource, opts: PersistNodeModulesOptions) {
  // Most of the filesystem work is done from worker threads, when they're available
  const materializer = Materializer.create(opts.project.configuration);
  try {
    await persistNodeModulesWith(materializer, preinstallState, installState, packageMap, opts);
  } finally {
    await materializer?.destroy();
  }
}

async function persistNodeModulesWith(materializer: Materializer | null, preinstallState: InstallState, installState: NodeModulesLocatorMap, packageMap: PackageMapSource, {baseFs, project, report, loadManifest, realLocatorChecksums, missingBinTargets, previouslyRepairedBinTargets, repairedBinTargets}: PersistNodeModulesOptions) {
  const rootNmDirPath = ppath.join(project.cwd, NODE_MODULES);

  const {
    locationTree: prevLocationTree,
    binSymlinks: prevBinSymlinks,
    locatorLocations: prevLocatorLocations,
    installChangedByUser: installChangedOnDisk,
    damagedLocations,
  } = installProfile.spanSync(`nm.persist.syncWithDisk`, () => syncPreinstallStateWithDisk(preinstallState.locationTree, preinstallState.binSymlinks, preinstallState.mtimeMs, project, {previouslyRepairedBinTargets}));

  // Also when this install writes a damaged package again: the state file has to be newer than what it rewrites
  let installChangedByUser = installChangedOnDisk;

  const locationTree = installProfile.spanSync(`nm.persist.buildLocationTree`, () => buildLocationTree(installState, {skipPrefix: project.cwd}));

  const addQueue: Array<Promise<void>> = [];
  const dirCloneSlots = new Map<PortablePath, PortablePath>();
  let dirCloneFailed = false;

  // Any failure in the clone path turns it off for the rest of the install, and the package is written the regular way
  const tryDirClone = async (dstDir: PortablePath, clone: (cloner: DirCloner) => Promise<void>) => {
    if (dirCloner === null || dirCloneFailed)
      return false;

    try {
      await clone(dirCloner);
      return true;
    } catch (error) {
      if (dirCloneSlots.size > 0 && !dirCloneFailed)
        report.reportWarning(MessageName.UNNAMED, `Falling back to copying packages into node_modules: ${error.message}`);
      dirCloneFailed = true;
      await removeDir(dstDir, {contentsOnly: true});
      return false;
    }
  };

  const concurrency = materializer !== null ? materializer.size * 4 : CONCURRENT_OPERATION_LIMIT;

  // Thousands of packages share the same parent folder (node_modules, or a scope folder), which only needs to be
  // created once
  const parentDirs = new Map<PortablePath, Promise<unknown>>();
  const ensureParentDir = (dir: PortablePath) => {
    let promise = parentDirs.get(dir);
    if (typeof promise === `undefined`)
      parentDirs.set(dir, promise = xfs.mkdirPromise(dir, {recursive: true}));

    return promise;
  };

  const removeModuleDir = async (dir: PortablePath, options: {contentsOnly: boolean, isWorkspaceDir?: boolean}) => {
    if (materializer === null) {
      await removeDir(dir, options);
      return;
    }

    if (dir.split(ppath.sep).indexOf(NODE_MODULES) < 0)
      throw new Error(`Assertion failed: trying to remove dir that doesn't contain node_modules: ${dir}`);

    // Most locations of a fresh install don't exist yet, and checking that here is cheaper than asking a worker
    try {
      xfs.lstatSync(dir);
    } catch (error) {
      if (error.code === `ENOENT`) {
        installProfile.count(`nm.remove.alreadyAbsent`);
        return;
      }
    }

    installProfile.count(`nm.remove.requests`);
    await materializer.remove({dir: npath.fromPortablePath(dir), contentsOnly: options.contentsOnly, isWorkspaceDir: !!options.isWorkspaceDir});
  };

  const addModule = async ({srcDir, dstDir, linkType, globalHardlinksStore, nmMode, windowsLinkType, packageChecksum}: {srcDir: PortablePath, dstDir: PortablePath, linkType: LinkType, globalHardlinksStore: PortablePath | null, nmMode: {value: NodeModulesMode},  windowsLinkType: WindowsLinkType, packageChecksum: string | null}) => {
    const promise: Promise<any> = (async () => {
      try {
        if (linkType === LinkType.SOFT) {
          installProfile.count(`nm.add.softLinks`);
          await ensureParentDir(ppath.dirname(dstDir));
          await symlinkPromise(ppath.resolve(srcDir), dstDir, windowsLinkType);
        } else {
          const cloned = packageChecksum !== null && await tryDirClone(dstDir, async cloner => {
            const slot = getDirCloneSlot(getDirCloneStore(project.configuration), packageChecksum);
            await ensureDirCloneSlot(slot, tmpSlot => copyPromise(tmpSlot, srcDir, {baseFs, globalHardlinksStore: null, nmMode: {value: NodeModulesMode.CLASSIC}, windowsLinkType, packageChecksum: null, materializer}));
            await cloneDirInto(cloner.clone, slot, dstDir, ensureParentDir);
            dirCloneSlots.set(srcDir, slot);
          });

          if (cloned) {
            installProfile.count(`nm.add.dirCloned`);
          } else {
            installProfile.count(`nm.add.copied`);
            await copyPromise(dstDir, srcDir, {baseFs, globalHardlinksStore, nmMode, windowsLinkType, packageChecksum, materializer});
          }
        }
      } catch (e) {
        e.message = `While persisting ${srcDir} -> ${dstDir} ${e.message}`;
        throw e;
      } finally {
        progress.tick();
      }
    })().then(() => addQueue.splice(addQueue.indexOf(promise), 1));
    addQueue.push(promise);
    if (addQueue.length > concurrency) {
      await Promise.race(addQueue);
    }
  };

  const cloneModule = async (srcDir: PortablePath, dstDir: PortablePath, options: {nmMode: {value: NodeModulesMode}, innerLoop?: boolean, dirCloneSlot?: PortablePath}) => {
    const promise: Promise<any> = (async () => {
      const {dirCloneSlot} = options;
      if (dirCloneSlot !== undefined && await tryDirClone(dstDir, cloner => cloneDirInto(cloner.clone, dirCloneSlot, dstDir, ensureParentDir))) {
        installProfile.count(`nm.duplicates.dirCloned`);
        progress.tick();
        return;
      }

      installProfile.count(`nm.duplicates.linkedFromFirstCopy`);

      const cloneDir = async (srcDir: PortablePath, dstDir: PortablePath, options: {nmMode: {value: NodeModulesMode}, innerLoop?: boolean}) => {
        try {
          if (!options.innerLoop)
            await xfs.mkdirPromise(dstDir, {recursive: true});

          const entries = await xfs.readdirPromise(srcDir, {withFileTypes: true});
          for (const entry of entries) {
            if ((!options.innerLoop) && entry.name === DOT_BIN)
              continue;

            const src = ppath.join(srcDir, entry.name);
            const dst = ppath.join(dstDir, entry.name);

            if (entry.isDirectory()) {
              if (entry.name !== NODE_MODULES || (options && options.innerLoop)) {
                await xfs.mkdirPromise(dst, {recursive: true});
                await cloneDir(src, dst, {...options, innerLoop: true});
              }
            } else {
              if (nmMode.value === NodeModulesMode.HARDLINKS_LOCAL || nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL) {
                await xfs.linkPromise(src, dst);
              } else {
                await xfs.copyFilePromise(src, dst, fs.constants.COPYFILE_FICLONE);
              }
            }
          }
        } catch (e) {
          if (!options.innerLoop)
            e.message = `While cloning ${srcDir} -> ${dstDir} ${e.message}`;

          throw e;
        } finally {
          if (!options.innerLoop) {
            progress.tick();
          }
        }
      };

      if (materializer !== null) {
        try {
          await materializer.clone({
            srcDir: npath.fromPortablePath(srcDir),
            dstDir: npath.fromPortablePath(dstDir),
            link: nmMode.value === NodeModulesMode.HARDLINKS_LOCAL || nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL,
          });
        } catch (e) {
          e.message = `While cloning ${srcDir} -> ${dstDir} ${e.message}`;
          throw e;
        } finally {
          progress.tick();
        }
      } else {
        await cloneDir(srcDir, dstDir, options);
      }
    })().then(() => addQueue.splice(addQueue.indexOf(promise), 1));
    addQueue.push(promise);
    if (addQueue.length > concurrency) {
      await Promise.race(addQueue);
    }
  };

  const removeOutdatedDirs = async (location: PortablePath, prevNode: LocationNode, node?: LocationNode) => {
    if (!node) {
      if (prevNode.children.has(NODE_MODULES))
        await removeModuleDir(ppath.join(location, NODE_MODULES), {contentsOnly: false});

      const isWorkspaceNmLocation = ppath.basename(location) === NODE_MODULES && prevLocationTree.has(ppath.join(ppath.dirname(location)));
      await removeModuleDir(location, {contentsOnly: location === rootNmDirPath, isWorkspaceDir: isWorkspaceNmLocation});
    } else {
      for (const [segment, prevChildNode] of prevNode.children) {
        const childNode = node.children.get(segment);
        await removeOutdatedDirs(ppath.join(location, segment), prevChildNode, childNode);
      }
    }
  };

  // Find locations that existed previously, but no longer exist
  let endSpan = installProfile.start(`nm.persist.removeOutdated`);
  for (const [location, prevNode] of prevLocationTree) {
    const node = locationTree.get(location);
    for (const [segment, prevChildNode] of prevNode.children) {
      // '.' segment exists only for top-level locator, skip it
      if (segment === `.`)
        continue;
      const childNode = node ? node.children.get(segment) : node;
      const dirPath = ppath.join(location, segment);
      await removeOutdatedDirs(dirPath, prevChildNode, childNode);
    }
  }

  const cleanNewDirs = async (location: PortablePath, node: LocationNode, prevNode?: LocationNode) => {
    if (!prevNode) {
      // We want to clean only contents of top-level node_modules dir, since we need these dirs to be present
      if (node.children.has(NODE_MODULES))
        await removeModuleDir(ppath.join(location, NODE_MODULES), {contentsOnly: true});

      // 1. If new directory is a symlink, we need to remove it fully
      // 2. If new directory is a hardlink - we just need to clean it up
      const isWorkspaceNmLocation = ppath.basename(location) === NODE_MODULES && locationTree.has(ppath.join(ppath.dirname(location)));
      await removeModuleDir(location, {contentsOnly: node.linkType === LinkType.HARD, isWorkspaceDir: isWorkspaceNmLocation});
    } else {
      if (!areRealLocatorsEqual(node.locator, prevNode.locator))
        await removeModuleDir(location, {contentsOnly: node.linkType === LinkType.HARD});

      for (const [segment, childNode] of node.children) {
        const prevChildNode = prevNode.children.get(segment);
        await cleanNewDirs(ppath.join(location, segment), childNode, prevChildNode);
      }
    }
  };

  // Find new locations that are being added/changed and need to be cleaned up first
  endSpan();
  endSpan = installProfile.start(`nm.persist.cleanNew`);
  for (const [location, node] of locationTree) {
    const prevNode = prevLocationTree.get(location);
    for (const [segment, childNode] of node.children) {
      // '.' segment exists only for top-level locator, skip it
      if (segment === `.`)
        continue;
      const prevChildNode = prevNode ? prevNode.children.get(segment) : prevNode;
      await cleanNewDirs(ppath.join(location, segment), childNode, prevChildNode);
    }
  }

  endSpan();
  endSpan = installProfile.start(`nm.persist.plan`);

  const persistedLocations = new Map<PortablePath, PortablePath>();

  // Update changed locations
  const addList: Array<{srcDir: PortablePath, dstDir: PortablePath, linkType: LinkType, realLocatorHash: LocatorHash}> = [];
  for (const [prevLocator, locations] of prevLocatorLocations) {
    for (const location of locations) {
      const {locationRoot, segments} = parseLocation(location, {
        skipPrefix: project.cwd,
      });

      let node = locationTree.get(locationRoot);
      let curLocation = locationRoot;
      if (node) {
        for (const segment of segments) {
          curLocation = ppath.join(curLocation, segment);
          node = node.children.get(segment);
          if (!node) {
            break;
          }
        }
        if (node) {
          const areLocatorsEqual = areRealLocatorsEqual(node.locator, prevLocator);
          const info = installState.get(node.locator!)!;
          const srcDir = info.target;
          const dstDir = curLocation;
          const linkType = info.linkType;
          if (areLocatorsEqual && linkType === LinkType.HARD && srcDir !== dstDir && damagedLocations.has(dstDir)) {
            // The package is on disk without one of the files its binaries are linked to (see
            // syncPreinstallStateWithDisk): its files are written again. Only its own files go; its node_modules
            // folder, and the packages nested in it, stay as they are. It's no place to copy the package from.
            installProfile.count(`nm.locations.damaged`);
            await removeModuleDir(dstDir, {contentsOnly: true});
            addList.push({srcDir, dstDir, linkType, realLocatorHash: getRealLocatorHash(node.locator!)});
            project.storedBuildState.delete(structUtils.parseLocator(node.locator!).locatorHash);
            repairedBinTargets.push(...damagedLocations.get(dstDir)!);
            installChangedByUser = true;
          } else if (areLocatorsEqual) {
            // Remember the first location for each locator which is already persisted and is not going to be updated
            if (!persistedLocations.has(srcDir)) {
              persistedLocations.set(srcDir, dstDir);
            }
          } else if (srcDir !== dstDir) {
            addList.push({srcDir, dstDir, linkType, realLocatorHash: getRealLocatorHash(node.locator!)});
          }
        }
      }
    }
  }

  // Add new locations
  for (const [locator, {locations}] of installState.entries()) {
    for (const location of locations) {
      const {locationRoot, segments} = parseLocation(location, {
        skipPrefix: project.cwd,
      });

      let prevTreeNode = prevLocationTree.get(locationRoot);
      let node = locationTree.get(locationRoot);
      let curLocation = locationRoot;

      const info = installState.get(locator)!;
      const realLocatorHash = getRealLocatorHash(locator);
      const srcDir = info.target;
      const dstDir = location;
      if (srcDir === dstDir)
        continue;

      const linkType = info.linkType;

      for (const segment of segments)
        node = node!.children.get(segment);

      if (!prevTreeNode) {
        addList.push({srcDir, dstDir, linkType, realLocatorHash});
      } else {
        for (const segment of segments) {
          curLocation = ppath.join(curLocation, segment);
          prevTreeNode = prevTreeNode.children.get(segment);
          if (!prevTreeNode) {
            addList.push({srcDir, dstDir, linkType, realLocatorHash});
            break;
          }
        }
      }
    }
  }

  endSpan();

  if (installProfile.enabled) {
    let locationCount = 0;
    for (const {locations} of installState.values())
      locationCount += locations.length;

    installProfile.count(`nm.locators`, installState.size);
    installProfile.count(`nm.locations`, locationCount);
    installProfile.count(`nm.locations.toWrite`, addList.length);
    installProfile.count(`nm.locations.unchanged`, locationCount - addList.length);
  }

  const progress = Report.progressViaCounter(addList.length);
  const reportedProgress = report.reportProgress(progress);
  const nmModeSetting = project.configuration.get(`nmMode`);
  // With the store on another filesystem than the project, this is hardlinks-local from the start
  const nmMode = {value: getUsableNmMode(project)};
  const windowsLinkType = project.configuration.get(`winLinkType`) as WindowsLinkType;
  // Started only when there is something to write; hardlinks-global keeps its store-shared inodes
  const dirCloner = process.platform === `darwin` && project.configuration.get(`nmDirClone`) && nmModeSetting !== NodeModulesMode.HARDLINKS_GLOBAL && addList.some(({linkType}) => linkType === LinkType.HARD) ? startDirCloner() : null;

  try {
    // For the first pass we'll only want to install a single copy for each
    // source directory. We'll later use the resulting install directories for
    // the other instances of the same package (this will avoid us having to
    // crawl the zip archives for each package).
    const globalHardlinksStore = nmMode.value === NodeModulesMode.HARDLINKS_GLOBAL ? getGlobalHardlinksStorePath(project.configuration) : null;
    if (globalHardlinksStore) {
      if (!await xfs.existsPromise(globalHardlinksStore)) {
        await xfs.mkdirpPromise(globalHardlinksStore);
        for (let idx = 0; idx < 256; idx++) {
          await xfs.mkdirPromise(ppath.join(globalHardlinksStore, idx.toString(16).padStart(2, `0`) as Filename));
        }
      }
    }
    endSpan = installProfile.start(`nm.persist.addModules`);
    for (const entry of addList) {
      if (entry.linkType === LinkType.SOFT || !persistedLocations.has(entry.srcDir)) {
        persistedLocations.set(entry.srcDir, entry.dstDir);
        await addModule({...entry, globalHardlinksStore, nmMode, windowsLinkType, packageChecksum: realLocatorChecksums.get(entry.realLocatorHash) || null});
      }
    }

    await Promise.all(addQueue);
    addQueue.length = 0;

    endSpan();
    endSpan = installProfile.start(`nm.persist.cloneDuplicates`);

    // Second pass: clone module duplicates
    for (const entry of addList) {
      const persistedDir = persistedLocations.get(entry.srcDir)!;
      if (entry.linkType !== LinkType.SOFT && entry.dstDir !== persistedDir) {
        await cloneModule(persistedDir, entry.dstDir, {nmMode, dirCloneSlot: dirCloneSlots.get(entry.srcDir)});
      }
    }

    await Promise.all(addQueue);

    endSpan();
    endSpan = installProfile.start(`nm.persist.packageMap`);

    await xfs.mkdirPromise(rootNmDirPath, {recursive: true});

    if (!packageMap.isUpToDate()) {
      await xfs.changeFilePromise(ppath.join(rootNmDirPath, PACKAGE_MAP_FILE), JSON.stringify(packageMap.build(), null, 2), {
        automaticNewlines: true,
      });
    }

    endSpan();
    endSpan = installProfile.start(`nm.persist.bins.plan`);

    invalidateBinSymlinks(prevBinSymlinks, new Set(addList.map(l => l.dstDir)));
    const binSymlinks = await createBinSymlinkMap(installState, locationTree, project.cwd, {loadManifest, missingBinTargets});

    endSpan();
    endSpan = installProfile.start(`nm.persist.bins.write`);

    await persistBinSymlinks(prevBinSymlinks, binSymlinks, project.cwd, windowsLinkType, dirCloneSlots.size > 0 && nmMode.value === NodeModulesMode.HARDLINKS_LOCAL ? getPackageCopies(installState) : null);

    endSpan();
    endSpan = installProfile.start(`nm.persist.stateFile`);

    await writeInstallState(project, installState, binSymlinks, nmMode, {installChangedByUser});

    endSpan();

    if (nmModeSetting == NodeModulesMode.HARDLINKS_GLOBAL && nmMode.value == NodeModulesMode.HARDLINKS_LOCAL) {
      report.reportWarningOnce(MessageName.NM_HARDLINKS_MODE_DOWNGRADED, `'nmMode' has been downgraded to 'hardlinks-local' due to global cache and install folder being on different devices`);
    }
  } finally {
    reportedProgress.stop();
    dirCloner?.close();
  }
}

// Locations sharing a source are the copies hardlinks-local would back with the same inodes
function getPackageCopies(installState: NodeModulesLocatorMap): Map<PortablePath, Array<PortablePath>> {
  const copiesBySource = new Map<PortablePath, Array<PortablePath>>();
  for (const {target, linkType, locations} of installState.values())
    if (linkType === LinkType.HARD)
      miscUtils.getArrayWithDefault(copiesBySource, target).push(...locations);

  return new Map([...copiesBySource.values()].flatMap(copies => copies.map(location => [location, copies])));
}

async function persistBinSymlinks(previousBinSymlinks: BinSymlinkMap, binSymlinks: BinSymlinkMap, projectCwd: PortablePath, windowsLinkType: WindowsLinkType, packageCopies: Map<PortablePath, Array<PortablePath>> | null) {
  // Delete outdated .bin folders
  for (const location of previousBinSymlinks.keys()) {
    if (ppath.contains(projectCwd, location) === null)
      throw new Error(`Assertion failed. Excepted bin symlink location to be inside project dir, instead it was at ${location}`);
    if (!binSymlinks.has(location)) {
      const binDir = ppath.join(location, NODE_MODULES, DOT_BIN);
      await xfs.removePromise(binDir);
    }
  }

  for (const [location, symlinks] of binSymlinks) {
    if (ppath.contains(projectCwd, location) === null)
      throw new Error(`Assertion failed. Excepted bin symlink location to be inside project dir, instead it was at ${location}`);
    const binDir = ppath.join(location, NODE_MODULES, DOT_BIN);
    const prevSymlinks = previousBinSymlinks.get(location) || new Map();
    await xfs.mkdirPromise(binDir, {recursive: true});
    for (const name of prevSymlinks.keys()) {
      if (!symlinks.has(name)) {
        // Remove outdated symlinks
        installProfile.count(`nm.bins.removed`);
        await xfs.removePromise(ppath.join(binDir, name));
        if (process.platform === `win32`) {
          await xfs.removePromise(ppath.join(binDir, `${name}.cmd`));
        }
      }
    }

    for (const [name, target] of symlinks) {
      const prevTarget = prevSymlinks.get(name);
      const symlinkPath = ppath.join(binDir, name);
      // Skip unchanged .bin symlinks
      if (prevTarget === target) {
        installProfile.count(`nm.bins.unchanged`);
        continue;
      }

      installProfile.count(`nm.bins.written`);

      if (process.platform === `win32`) {
        await cmdShim(npath.fromPortablePath(target), npath.fromPortablePath(symlinkPath), {createPwshFile: false});
      } else {
        await xfs.removePromise(symlinkPath);
        await symlinkPromise(target, symlinkPath, windowsLinkType);
        if (ppath.contains(projectCwd, await xfs.realpathPromise(target)) !== null) {
          // Most binaries are already executable, and a chmod that changes nothing is not free: it costs more than
          // a stat, and it still moves the file's ctime. A workspace's own binaries are tracked files, so git would
          // take them for changed after every install that writes their links, and refresh its whole index.
          const makeExecutable = async (file: PortablePath) => {
            const stats = await xfs.statPromise(file).catch(() => null);
            if (stats === null)
              return;

            if ((stats.mode & 0o7777) === 0o755) {
              installProfile.count(`nm.bins.alreadyExecutable`);
            } else {
              await xfs.chmodPromise(file, 0o755);
            }
          };

          await makeExecutable(target);

          if (packageCopies !== null && target.split(ppath.sep).includes(NODE_MODULES)) {
            // Cloned copies don't share inodes like hardlinked ones, so the mode has to reach each copy explicitly
            const packageRoot = getLocationPackageRoot(target);
            for (const copy of packageCopies.get(packageRoot) ?? []) {
              if (copy !== packageRoot) {
                await makeExecutable(ppath.join(copy, ppath.relative(packageRoot, target)));
              }
            }
          }
        }
      }
    }
  }
}
