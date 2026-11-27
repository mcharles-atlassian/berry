import {Configuration, installProfile} from '@yarnpkg/core';
import {NativePath}                    from '@yarnpkg/fslib';
import {Worker}                        from 'worker_threads';

/**
 * Writing a package into node_modules takes one syscall per file (link,
 * mkdir, chmod, symlink). Each one is cheap, but there are hundreds of
 * thousands of them in a large project, and making them one at a time from the
 * main thread (or through the libuv threadpool, one round-trip per call) leaves
 * most of the machine idle. A materializer makes these calls synchronously from
 * several worker threads instead.
 *
 * It only handles the cases that need nothing but the filesystem:
 *
 * - linking a package from the global hardlinks store, following its index;
 * - adding a package to the global hardlinks store straight from its archive,
 *   and linking it from there, when the store has never seen it;
 * - writing a package straight from its archive, when it's a plain zip file;
 * - writing a package whose files the main thread read from its archive;
 * - cloning a package that was already written somewhere else in node_modules;
 * - removing a package from node_modules.
 *
 * Anything else (archives that aren't plain zip files, verifying or repairing
 * the store) stays on the main thread.
 */
export class Materializer {
  private readonly workers: Array<{worker: Worker, pending: Set<number>, error: Error | null}> = [];
  private readonly callbacks = new Map<number, {resolve: (done: boolean) => void, reject: (error: Error) => void}>();
  private readonly refusals: Array<string> = [];
  private nextId = 0;

  /**
   * True once a worker found that files of the global hardlinks store can't be
   * linked into node_modules (EXDEV): no package can come from the store then.
   */
  public storeOnAnotherDevice = false;

  /**
   * Follows the settings of Yarn's other worker pools (`taskPoolMode`,
   * `taskPoolConcurrency`). Returns null when the work should stay on the
   * main thread, in which case the callers use their regular code path.
   */
  static create(configuration: Configuration) {
    // The worker code doesn't implement Windows junctions (see `symlinkPromise`)
    if (process.platform === `win32` || configuration.get(`taskPoolMode`) !== `workers`)
      return null;

    // A few threads are enough to saturate the filesystem; AFM_YARN_MATERIALIZER_THREADS overrides that for measurements
    const override = Number(process.env.AFM_YARN_MATERIALIZER_THREADS);
    const size = Number.isInteger(override) && override > 0
      ? override
      : Math.min(configuration.get(`taskPoolConcurrency`), 8);
    if (size < 2)
      return null;

    return new Materializer(size);
  }

  private constructor(public readonly size: number) {
  }

  // The workers are only started once there's something for them to do
  private startWorkers() {
    const source = `(${materializerWorker.toString()})(require('worker_threads').parentPort, require('fs'), require('path'), require('zlib'), require('crypto'), require('worker_threads').workerData)`;

    for (let t = 0; t < this.size; ++t) {
      const worker = new Worker(source, {eval: true, workerData: {profile: installProfile.enabled}});
      const slot: Materializer[`workers`][number] = {worker, pending: new Set(), error: null};

      worker.on(`message`, ({id, done, error, profile, refusal, crossDevice}: MaterializerResponse) => {
        slot.pending.delete(id);

        // Shows in the install profile too: nothing else tells these packages from plain hardlinks-local ones
        if (crossDevice) {
          this.storeOnAnotherDevice = true;
          installProfile.count(`nm.worker.crossDevice`);
        }

        // Shows in the install profile: a store that keeps refusing packages would otherwise only look slow
        if (typeof refusal !== `undefined`) {
          installProfile.count(`nm.worker.refusals`);
          if (this.refusals.length < 20)
            this.refusals.push(refusal);

          installProfile.note(`nm.worker.refusals`, this.refusals);
        }

        if (typeof profile !== `undefined`) {
          installProfile.addOps(`worker`, profile.ops);
          installProfile.addTime(`nm.worker.${profile.kind}`, profile.elapsed);
        }

        const callbacks = this.callbacks.get(id);
        if (typeof callbacks === `undefined`)
          return;

        this.callbacks.delete(id);

        if (typeof error !== `undefined`) {
          callbacks.reject(Object.assign(new Error(error.message), {code: error.code}));
        } else {
          callbacks.resolve(done);
        }
      });

      // A worker that crashed fails what it was doing, and isn't given anything else
      const onCrash = (error: Error) => {
        slot.error ??= error;

        for (const id of slot.pending) {
          this.callbacks.get(id)?.reject(slot.error);
          this.callbacks.delete(id);
        }

        slot.pending.clear();
      };

      worker.on(`error`, onCrash);
      worker.on(`exit`, code => onCrash(new Error(`Materializer worker exited unexpectedly (code ${code})`)));

      this.workers.push(slot);
    }
  }

  /**
   * Links a package from the global hardlinks store. Resolves to `false`,
   * without having written anything, if the store can't be used as it is
   * (no index, missing or possibly modified files); the regular code path then
   * takes over, and verifies or repairs the store.
   */
  linkFromStore(opts: {dstDir: NativePath, indexPath: NativePath, storePath: NativePath, mtimeAccuracy: number}) {
    return this.run({kind: `store`, ...opts});
  }

  /**
   * Adds a package to the global hardlinks store, and links it from there:
   * the worker reads the archive, stores every file under the hash of its
   * content, and writes the index of the package last, so that later installs
   * can use `linkFromStore`. Resolves to `false`, with no file left in the
   * destination, if the archive isn't one the worker can read, or if the store
   * isn't as expected (a stored file whose content differs, a store on another
   * device); the regular code path then takes over, and repairs the store.
   */
  storeFromArchive(opts: {archivePath: NativePath, prefix: string, dstDir: NativePath, indexPath: NativePath, storePath: NativePath}) {
    return this.run({kind: `storeArchive`, ...opts});
  }

  /**
   * Writes a package straight from its archive: the worker reads the zip
   * file itself, so neither the reads, the decompression nor the writes go
   * through the main thread. Resolves to `false`, without having written
   * anything, if the archive isn't one the worker can read (zip64, encrypted,
   * names that would need normalizing, ...); the caller then reads it through
   * the regular zip layer, and uses `write`.
   */
  extractFromArchive(opts: {archivePath: NativePath, prefix: string, dstDir: NativePath}) {
    return this.run({kind: `extract`, ...opts});
  }

  /**
   * Writes files read from a package archive, in order (directories come
   * before what they contain). The content buffers are transferred to the
   * worker, so they must not be used afterwards.
   */
  async write(opts: {dstDir: NativePath, entries: Array<MaterializerWriteEntry>}) {
    const transferList = opts.entries.flatMap(entry => entry.kind === `file` ? [entry.content.buffer as ArrayBuffer] : []);
    await this.run({kind: `write`, ...opts}, transferList);
  }

  /**
   * Hardlinks (or copies, if `link` is false) every file of a package that was
   * already written in node_modules, except for its own node_modules and
   * `.bin` folders.
   */
  async clone(opts: {srcDir: NativePath, dstDir: NativePath, link: boolean}) {
    await this.run({kind: `clone`, ...opts});
  }

  /**
   * Same as `removeDir` in NodeModulesLinker.
   */
  async remove(opts: {dir: NativePath, contentsOnly: boolean, isWorkspaceDir: boolean}) {
    await this.run({kind: `remove`, ...opts});
  }

  async destroy() {
    await Promise.all(this.workers.map(({worker}) => {
      worker.removeAllListeners(`exit`);
      return worker.terminate();
    }));
  }

  private run(request: MaterializerRequestData, transferList: Array<ArrayBuffer> = []) {
    if (this.workers.length === 0)
      this.startWorkers();

    let slot: Materializer[`workers`][number] | null = null;
    for (const candidate of this.workers)
      if (candidate.error === null && (slot === null || candidate.pending.size < slot.pending.size))
        slot = candidate;

    if (slot === null)
      return Promise.reject(this.workers[0].error);

    const id = this.nextId++;
    slot.pending.add(id);

    return new Promise<boolean>((resolve, reject) => {
      this.callbacks.set(id, {resolve, reject});
      try {
        slot.worker.postMessage({id, ...request} satisfies MaterializerRequest, transferList);
      } catch (error) {
        slot.pending.delete(id);
        this.callbacks.delete(id);
        reject(error);
      }
    });
  }
}

export type MaterializerWriteEntry = {
  relativePath: string;
  kind: `file`;
  mode: number;
  content: Uint8Array;
} | {
  relativePath: string;
  kind: `directory`;
} | {
  relativePath: string;
  kind: `symlink`;
  symlinkTo: string;
};

type MaterializerRequestData = {
  kind: `extract`;
  archivePath: NativePath;
  // The package folder inside the archive (`node_modules/<name>`)
  prefix: string;
  dstDir: NativePath;
} | {
  kind: `store`;
  dstDir: NativePath;
  indexPath: NativePath;
  storePath: NativePath;
  mtimeAccuracy: number;
} | {
  kind: `storeArchive`;
  archivePath: NativePath;
  prefix: string;
  dstDir: NativePath;
  indexPath: NativePath;
  storePath: NativePath;
} | {
  kind: `clone`;
  srcDir: NativePath;
  dstDir: NativePath;
  link: boolean;
} | {
  kind: `write`;
  dstDir: NativePath;
  entries: Array<MaterializerWriteEntry>;
} | {
  kind: `remove`;
  dir: NativePath;
  contentsOnly: boolean;
  isWorkspaceDir: boolean;
};

type MaterializerRequest = MaterializerRequestData & {id: number};

type MaterializerResponse = {
  id: number;
  done: boolean;
  error?: {message: string, code?: string};
  // Only when the install is profiled: what the request did, and how long the worker spent on it
  profile?: {kind: string, elapsed: number, ops: Record<string, number>};
  // Why the worker left the package to the main thread, when something went wrong
  refusal?: string;
  // A link between the global hardlinks store and node_modules failed because they're on different filesystems
  crossDevice?: boolean;
};

type StoreIndexEntry = {
  kind: `file`;
  mode: number;
  digest?: string;
  mtimeMs?: number;
} | {
  kind: `directory`;
} | {
  kind: `symlink`;
  symlinkTo: string;
};

// Runs in the worker threads, from its source: it must not reference anything but its parameters
function materializerWorker(parentPort: import('worker_threads').MessagePort, fs: typeof import('fs'), path: typeof import('path'), zlib: typeof import('zlib'), crypto: typeof import('crypto'), workerData: {profile: boolean}) {
  // When the install is profiled, every filesystem call the worker makes is counted, and sent back with the response
  let ops: Record<string, number> = {};
  if (workerData.profile) {
    fs = new Proxy(fs, {
      get(target, property) {
        const value = (target as any)[property];
        if (typeof value !== `function` || typeof property !== `string`)
          return value;

        const name = property.endsWith(`Sync`) ? property.slice(0, -4) : property;
        return (...args: Array<any>) => {
          ops[name] = (ops[name] ?? 0) + 1;
          return value.apply(target, args);
        };
      },
    });
  }

  // Creates a directory, and records every directory that didn't exist before (a scope folder too), so that undoing
  // removes the empty ones
  const mkdirRecorded = (dir: string, createdDirs: Array<string>) => {
    const firstCreated = fs.mkdirSync(dir, {recursive: true});
    if (typeof firstCreated === `undefined`)
      return;

    const created = [dir];
    for (let parent = path.dirname(dir); parent.length >= firstCreated.length && parent !== created[created.length - 1]; parent = path.dirname(parent))
      created.push(parent);

    createdDirs.push(...created.reverse());
  };

  // Removes what a package that couldn't be completed left behind: its files, and the folders that are its own.
  // The package folder itself, the folders above it and a `node_modules` folder inside it stay, even when this call
  // created them: other threads create packages in there at the same time, and a folder that disappears under a
  // recursive mkdir makes that mkdir fail (ENOENT on macOS, ENOTDIR on Linux), which fails the install. With a
  // store that no package can be linked from (another filesystem), every package ends up here.
  const undo = (createdFiles: Array<string>, createdDirs: Array<string>, dstDir: string) => {
    for (const file of createdFiles.reverse()) {
      try {
        fs.rmSync(file, {force: true});
      } catch {}
    }

    const ownPrefix = `${dstDir.replace(/[\\/]+$/, ``)}${path.sep}`;
    const sharedDir = `${ownPrefix}node_modules`;
    for (const dir of createdDirs.reverse()) {
      if (!dir.startsWith(ownPrefix) || dir === sharedDir || dir.startsWith(`${sharedDir}${path.sep}`))
        continue;

      try {
        fs.rmdirSync(dir);
      } catch {}
    }
  };

  // Set when a link between the store and a package folder failed with EXDEV; sent along with the next response
  let crossDevice = false;

  const linkFromStore = ({dstDir, indexPath, storePath, mtimeAccuracy}: {dstDir: string, indexPath: string, storePath: string, mtimeAccuracy: number}) => {
    let entries: Array<[string, StoreIndexEntry]>;
    try {
      entries = Object.entries(JSON.parse(fs.readFileSync(indexPath, `utf8`)));
    } catch {
      return false;
    }

    // Same check as the main thread does before linking a file from the store, except that we don't repair
    // anything: if a single file isn't known to be intact, the whole package is left to the main thread
    const contentPaths: Array<string | null> = [];
    for (const [, entry] of entries) {
      if (entry.kind === `file`) {
        if (!entry.digest || !entry.mtimeMs)
          return false;

        const contentPath = path.join(storePath, entry.digest.substring(0, 2), `${entry.digest.substring(2)}.dat`);

        let stats;
        try {
          stats = fs.statSync(contentPath);
        } catch {
          return false;
        }

        if (stats.mtimeMs > entry.mtimeMs || stats.mtimeMs < entry.mtimeMs - mtimeAccuracy)
          return false;

        contentPaths.push(contentPath);
      } else if (entry.kind === `directory` || entry.kind === `symlink`) {
        contentPaths.push(null);
      } else {
        return false;
      }
    }

    const createdFiles: Array<string> = [];
    const createdDirs: Array<string> = [];
    const mkdir = (dir: string) => mkdirRecorded(dir, createdDirs);

    try {
      mkdir(dstDir);

      for (let t = 0; t < entries.length; ++t) {
        const [relativePath, entry] = entries[t];
        const dstPath = path.join(dstDir, relativePath);

        if (entry.kind === `directory`) {
          mkdir(dstPath);
        } else if (entry.kind === `file`) {
          fs.linkSync(contentPaths[t]!, dstPath);
          createdFiles.push(dstPath);

          // Files have rw-r--r-- permissions by default
          const mode = entry.mode & 0o777;
          if (mode !== 0o644) {
            fs.chmodSync(dstPath, mode);
          }
        } else {
          const dstDirname = path.dirname(dstPath);
          fs.symlinkSync(path.relative(dstDirname, path.resolve(dstDirname, entry.symlinkTo)), dstPath);
          createdFiles.push(dstPath);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === `EXDEV`)
        crossDevice = true;

      // The store changed under our feet, or is on another filesystem: undo what we did, and let the main thread
      // deal with the package
      undo(createdFiles, createdDirs, dstDir);
      return false;
    }

    return true;
  };

  type ZipEntry = {
    name: string;
    isUnix: boolean;
    unixMode: number;
    compressionMethod: number;
    compressedSize: number;
    size: number;
    localHeaderOffset: number;
  };

  // Archives are read whole when they're small enough, which saves two read calls per file
  const WHOLE_ARCHIVE_LIMIT = 256 * 1024 * 1024;

  // Same parsing as `JsZipImpl` in @yarnpkg/libzip, except that archives it would reject (or that this reader
  // doesn't handle) yield null instead of an error: the main thread then deals with them
  // Throws on anything that isn't valid UTF-8, instead of replacing it
  const utf8Decoder = new TextDecoder(`utf-8`, {fatal: true});

  const readZipEntries = (read: (position: number, length: number) => Buffer, fileSize: number) => {
    if (fileSize < 22)
      return null;

    // The end of central directory record is 22 bytes long when the archive has no comment
    let eocd = read(fileSize - 22, 22);
    let eocdOffset = 0;

    if (eocd.readUInt32LE(0) !== 0x06054b50) {
      const tailSize = Math.min(65557, fileSize);
      eocd = read(fileSize - tailSize, tailSize);

      eocdOffset = -1;
      for (let t = eocd.length - 22; t >= 0; --t) {
        if (eocd.readUInt32LE(t) === 0x06054b50) {
          eocdOffset = t;
          break;
        }
      }

      if (eocdOffset === -1) {
        return null;
      }
    }

    const diskNumber = eocd.readUInt16LE(eocdOffset + 4);
    const totalEntries = eocd.readUInt16LE(eocdOffset + 10);
    const centralDirSize = eocd.readUInt32LE(eocdOffset + 12);
    const centralDirOffset = eocd.readUInt32LE(eocdOffset + 16);

    // Zip64 and multi-disk archives
    if (diskNumber !== 0 || totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff)
      return null;

    if (centralDirOffset + centralDirSize > fileSize || totalEntries > centralDirSize / 46)
      return null;

    const centralDir = read(centralDirOffset, centralDirSize);
    const entries: Array<ZipEntry> = [];

    let offset = 0;
    for (let t = 0; t < totalEntries; ++t) {
      if (offset + 46 > centralDir.length || centralDir.readUInt32LE(offset) !== 0x02014b50)
        return null;

      const flags = centralDir.readUInt16LE(offset + 8);
      const compressionMethod = centralDir.readUInt16LE(offset + 10);
      const compressedSize = centralDir.readUInt32LE(offset + 20);
      const size = centralDir.readUInt32LE(offset + 24);
      const nameLength = centralDir.readUInt16LE(offset + 28);
      const extraLength = centralDir.readUInt16LE(offset + 30);
      const commentLength = centralDir.readUInt16LE(offset + 32);
      const externalAttributes = centralDir.readUInt32LE(offset + 38);
      const localHeaderOffset = centralDir.readUInt32LE(offset + 42);

      // Encrypted entries, compression methods other than store and deflate, zip64 sizes
      if ((flags & 0x0001) !== 0 || (compressionMethod !== 0 && compressionMethod !== 8))
        return null;
      if (compressedSize === 0xffffffff || size === 0xffffffff || localHeaderOffset === 0xffffffff)
        return null;

      const nameStart = offset + 46;
      const nameEnd = nameStart + nameLength;
      if (nameEnd > centralDir.length)
        return null;

      // Names are read the way libzip (behind the zip layer) reads them: plain ASCII as it is, and UTF-8 when the
      // entry is flagged as such and valid. Anything else (control characters, other encodings, which libzip
      // converts or rejects) is left to the zip layer.
      let isAscii = true;
      for (let u = nameStart; u < nameEnd; ++u) {
        const byte = centralDir[u];
        if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)
          return null;

        if (byte >= 0x80) {
          isAscii = false;
        }
      }

      if (!isAscii && (flags & 0x0800) === 0)
        return null;

      let name: string;
      try {
        name = isAscii
          ? centralDir.toString(`latin1`, nameStart, nameEnd)
          : utf8Decoder.decode(centralDir.subarray(nameStart, nameEnd));
      } catch {
        return null;
      }

      entries.push({
        name,
        isUnix: centralDir.readUInt16LE(offset + 4) >>> 8 === 3,
        unixMode: externalAttributes >>> 16,
        compressionMethod,
        compressedSize,
        size,
        localHeaderOffset,
      });

      offset = nameEnd + extraLength + commentLength;
    }

    if (offset !== centralDir.length)
      return null;

    return entries;
  };

  type OpenPackage = {
    fd: number;
    // Every folder of the package, parents first
    directories: Array<string>;
    // Files and symlinks, in the order of the archive
    files: Map<string, ZipEntry>;
    readContent: (entry: ZipEntry) => Buffer;
  };

  // Reads the listing of a package in its archive: the same view of it as the zip layer gives to
  // `writePackageFromArchive` in NodeModulesLinker. Returns null for the archives that are left to the zip layer.
  // The caller closes `fd`.
  const openPackage = (archivePath: string, prefix: string): OpenPackage | null => {
    const fd = fs.openSync(archivePath, `r`);
    try {
      // A folder whose name ends with .zip, somewhere above the archive: the zip layer knows how to tell
      const archiveStat = fs.fstatSync(fd);
      if (!archiveStat.isFile()) {
        fs.closeSync(fd);
        return null;
      }

      const fileSize = archiveStat.size;

      let archive: Buffer | null = null;
      if (fileSize <= WHOLE_ARCHIVE_LIMIT) {
        archive = Buffer.allocUnsafe(fileSize);
        if (fs.readSync(fd, archive, 0, fileSize, 0) !== fileSize) {
          fs.closeSync(fd);
          return null;
        }
      }

      const read = (position: number, length: number) => {
        if (position < 0 || position + length > fileSize)
          throw new Error(`Invalid zip archive (${archivePath})`);

        if (archive !== null)
          return archive.subarray(position, position + length);

        const buffer = Buffer.allocUnsafe(length);
        if (fs.readSync(fd, buffer, 0, length, position) !== length)
          throw new Error(`Invalid zip archive (${archivePath})`);

        return buffer;
      };

      const listing = ((): {directories: Set<string>, files: Map<string, ZipEntry>} | null => {
        const zipEntries = readZipEntries(read, fileSize);
        if (zipEntries === null)
          return null;

        // Same view of the archive as the zip layer builds: every parent of an entry is a folder, and of two entries
        // of the same name the last one wins
        const root = `${prefix}/`;
        const directories = new Set<string>();
        const files = new Map<string, ZipEntry>();

        const addParents = (relativePath: string) => {
          for (let idx = relativePath.lastIndexOf(`/`); idx !== -1; idx = relativePath.lastIndexOf(`/`, idx - 1)) {
            const parent = relativePath.substring(0, idx);
            if (directories.has(parent))
              break;

            directories.add(parent);
          }
        };

        let found = false;
        for (const entry of zipEntries) {
          const isDirectory = entry.name.endsWith(`/`);
          const name = isDirectory ? entry.name.slice(0, -1) : entry.name;

          // Names the zip layer would have to normalize; none of the archives Yarn generates has any
          if (name.startsWith(`/`) || name.includes(`\\`) || name.split(`/`).some(segment => segment === `` || segment === `.` || segment === `..`))
            return null;

          if (name === prefix) {
            found = true;
            continue;
          }

          if (!name.startsWith(root))
            continue;

          found = true;

          const relativePath = name.substring(root.length);

          // The package's own node_modules folder is created, but left empty. A file or a symlink of that name is
          // for the zip layer to deal with.
          if (relativePath === `node_modules` || relativePath.startsWith(`node_modules/`)) {
            if (relativePath === `node_modules` && !isDirectory)
              return null;

            directories.add(`node_modules`);
            continue;
          }

          addParents(relativePath);

          if (isDirectory) {
            directories.add(relativePath);
            files.delete(relativePath);
          } else {
            files.set(relativePath, entry);
          }
        }

        if (!found)
          return null;

        // An entry that's both a file and a folder is a folder for the zip layer; leave those to it
        for (const relativePath of files.keys())
          if (directories.has(relativePath))
            return null;

        return {directories, files};
      })();

      if (listing === null) {
        fs.closeSync(fd);
        return null;
      }

      const readContent = (entry: ZipEntry) => {
        const header = read(entry.localHeaderOffset, 30);
        if (header.readUInt32LE(0) !== 0x04034b50)
          throw new Error(`Invalid zip archive (${archivePath})`);

        const dataOffset = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        const data = read(dataOffset, entry.compressedSize);

        const content = entry.compressionMethod === 0
          ? data
          : zlib.inflateRawSync(data, {chunkSize: Math.min(Math.max(entry.size, 64), 64 * 1024 * 1024)});

        if (content.length !== entry.size)
          throw new Error(`Invalid zip archive (${archivePath}): ${entry.name} is ${content.length} bytes long instead of ${entry.size}`);

        return content;
      };

      return {fd, directories: [...listing.directories].sort(), files: listing.files, readContent};
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  };

  const isSymlinkEntry = (entry: ZipEntry) => entry.isUnix && (entry.unixMode & 0o170000) === 0o120000;

  // Why the last request left its package to the main thread, when it wasn't for an archive this code doesn't read
  let refusal: string | null = null;

  // Writes the same tree as `writePackageFromArchive` in NodeModulesLinker does through the zip layer
  const extract = ({archivePath, prefix, dstDir}: {archivePath: string, prefix: string, dstDir: string}) => {
    const pkg = openPackage(archivePath, prefix);
    if (pkg === null)
      return false;

    try {
      fs.mkdirSync(dstDir, {recursive: true});

      for (const relativePath of pkg.directories)
        fs.mkdirSync(path.join(dstDir, relativePath), {recursive: true});

      for (const [relativePath, entry] of pkg.files) {
        const content = pkg.readContent(entry);
        const dstPath = path.join(dstDir, relativePath);

        if (isSymlinkEntry(entry)) {
          const dstDirname = path.dirname(dstPath);
          fs.symlinkSync(path.relative(dstDirname, path.resolve(dstDirname, content.toString())), dstPath);
        } else {
          fs.writeFileSync(dstPath, content);

          // Files have rw-r--r-- permissions by default
          const mode = (entry.isUnix ? entry.unixMode : 0o644) & 0o777;
          if (mode !== 0o644) {
            fs.chmodSync(dstPath, mode);
          }
        }
      }

      return true;
    } finally {
      fs.closeSync(pkg.fd);
    }
  };

  // What `copyPromise` in NodeModulesLinker does on the main thread for a package the global hardlinks store has no
  // index of: every file goes into the store under the hash of its content, unless it's there already, the package
  // folder gets a link to it, and the index is written once everything is in place.
  const storeFromArchive = ({archivePath, prefix, dstDir, indexPath, storePath}: {archivePath: string, prefix: string, dstDir: string, indexPath: string, storePath: string}) => {
    const pkg = openPackage(archivePath, prefix);
    if (pkg === null)
      return false;

    const createdFiles: Array<string> = [];
    const createdDirs: Array<string> = [];

    try {
      const index: Array<[string, StoreIndexEntry]> = [];

      mkdirRecorded(dstDir, createdDirs);

      for (const relativePath of pkg.directories) {
        mkdirRecorded(path.join(dstDir, relativePath), createdDirs);
        index.push([relativePath, {kind: `directory`}]);
      }

      for (const [relativePath, entry] of pkg.files) {
        const content = pkg.readContent(entry);
        const dstPath = path.join(dstDir, relativePath);

        if (isSymlinkEntry(entry)) {
          const symlinkTo = content.toString();
          const dstDirname = path.dirname(dstPath);
          fs.symlinkSync(path.relative(dstDirname, path.resolve(dstDirname, symlinkTo)), dstPath);
          createdFiles.push(dstPath);
          index.push([relativePath, {kind: `symlink`, symlinkTo}]);
          continue;
        }

        const digest = crypto.createHash(`sha1`).update(content).digest(`hex`);
        const contentPath = path.join(storePath, digest.substring(0, 2), `${digest.substring(2)}.dat`);

        let stats;
        try {
          stats = fs.statSync(contentPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== `ENOENT`) {
            throw error;
          }
        }

        let mtimeMs: number;
        if (typeof stats !== `undefined`) {
          // Stored by another package, or by an earlier install. There's no index to say when it was last known
          // to be intact, so its content is compared (the main thread hashes it); repairing is the main thread's job
          if (!fs.readFileSync(contentPath).equals(content))
            throw new Error(`Unexpected content in ${contentPath}`);

          fs.linkSync(contentPath, dstPath);
          createdFiles.push(dstPath);
          mtimeMs = Math.ceil(stats.mtimeMs);
        } else {
          // The file is written where it belongs, and the store gets a link to it once it's complete. A file that's
          // already there is never opened: it could share its inode with the store.
          try {
            fs.writeFileSync(dstPath, content, {flag: `wx`});
          } catch (error) {
            // A write that failed halfway leaves a file that nothing else would remove
            if ((error as NodeJS.ErrnoException).code !== `EEXIST`) {
              try {
                fs.unlinkSync(dstPath);
              } catch {}
            }

            throw error;
          }

          createdFiles.push(dstPath);
          mtimeMs = Math.ceil(fs.statSync(dstPath).mtimeMs);

          try {
            fs.linkSync(dstPath, contentPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== `EEXIST`)
              throw error;

            // Another thread or process stored the same content in the meantime: every copy shares the store's inode
            fs.unlinkSync(dstPath);
            if (!fs.readFileSync(contentPath).equals(content))
              throw new Error(`Unexpected content in ${contentPath}`);

            fs.linkSync(contentPath, dstPath);
            mtimeMs = Math.ceil(fs.statSync(contentPath).mtimeMs);
          }
        }

        // Files have rw-r--r-- permissions by default
        const mode = (entry.isUnix ? entry.unixMode : 0o644) & 0o777;
        if (mode !== 0o644)
          fs.chmodSync(dstPath, mode);

        // The mode as the zip layer reports it: a regular file, with these permissions
        index.push([relativePath, {kind: `file`, mode: 0o100000 | mode, digest, mtimeMs}]);
      }

      // Written under another name, then moved into place: an index is either absent or complete. A package
      // without files gets none, as on the main thread.
      if (index.some(([, entry]) => entry.kind === `file`)) {
        const tmpPath = path.join(storePath, `${crypto.randomBytes(16).toString(`hex`)}.tmp`);
        try {
          fs.writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(index)));
          fs.renameSync(tmpPath, indexPath);
        } catch (error) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {}

          throw error;
        }
      }

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === `EXDEV`)
        crossDevice = true;

      // No file is left in the destination (empty folders may be); what went into the store is complete, and
      // stays there
      undo(createdFiles, createdDirs, dstDir);
      refusal = `${(error as Error)?.message ?? error}`;
      return false;
    } finally {
      fs.closeSync(pkg.fd);
    }
  };

  // Mirrors the end of `copyPromise` in NodeModulesLinker
  const write = (dstDir: string, entries: Array<MaterializerWriteEntry>) => {
    fs.mkdirSync(dstDir, {recursive: true});

    for (const entry of entries) {
      const dstPath = path.join(dstDir, entry.relativePath);

      if (entry.kind === `directory`) {
        fs.mkdirSync(dstPath, {recursive: true});
      } else if (entry.kind === `file`) {
        fs.writeFileSync(dstPath, entry.content);

        // Files have rw-r--r-- permissions by default
        const mode = entry.mode & 0o777;
        if (mode !== 0o644) {
          fs.chmodSync(dstPath, mode);
        }
      } else {
        const dstDirname = path.dirname(dstPath);
        fs.symlinkSync(path.relative(dstDirname, path.resolve(dstDirname, entry.symlinkTo)), dstPath);
      }
    }
  };

  // Mirrors `cloneModule` in NodeModulesLinker
  const clone = (srcDir: string, dstDir: string, link: boolean, innerLoop: boolean) => {
    if (!innerLoop)
      fs.mkdirSync(dstDir, {recursive: true});

    for (const entry of fs.readdirSync(srcDir, {withFileTypes: true})) {
      if (!innerLoop && entry.name === `.bin`)
        continue;

      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name !== `node_modules` || innerLoop) {
          fs.mkdirSync(dst, {recursive: true});
          clone(src, dst, link, true);
        }
      } else if (link) {
        fs.linkSync(src, dst);
      } else {
        fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
      }
    }
  };

  // Mirrors `removeDir` in NodeModulesLinker
  const remove = (dir: string, {contentsOnly, innerLoop, isWorkspaceDir}: {contentsOnly: boolean, innerLoop: boolean, isWorkspaceDir: boolean}) => {
    try {
      let dirStats;
      if (!innerLoop) {
        dirStats = fs.lstatSync(dir);
        if ((!dirStats.isDirectory() && !dirStats.isSymbolicLink()) || (dirStats.isSymbolicLink() && !isWorkspaceDir)) {
          fs.unlinkSync(dir);
          return;
        }
      }

      for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const targetPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== `node_modules` || innerLoop) {
            remove(targetPath, {innerLoop: true, contentsOnly: false, isWorkspaceDir: false});
          }
        } else {
          fs.unlinkSync(targetPath);
        }
      }

      const isExternalWorkspaceSymlink = !innerLoop && isWorkspaceDir && dirStats?.isSymbolicLink();
      if (!contentsOnly && !isExternalWorkspaceSymlink) {
        fs.rmdirSync(dir);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== `ENOENT` && code !== `ENOTEMPTY`) {
        throw error;
      }
    }
  };

  parentPort.on(`message`, (request: MaterializerRequest) => {
    const started = workerData.profile ? performance.now() : 0;

    let response: MaterializerResponse;
    try {
      if (request.kind === `extract`) {
        response = {id: request.id, done: extract(request)};
      } else if (request.kind === `store`) {
        response = {id: request.id, done: linkFromStore(request)};
      } else if (request.kind === `storeArchive`) {
        response = {id: request.id, done: storeFromArchive(request)};
      } else if (request.kind === `write`) {
        write(request.dstDir, request.entries);
        response = {id: request.id, done: true};
      } else if (request.kind === `clone`) {
        clone(request.srcDir, request.dstDir, request.link, false);
        response = {id: request.id, done: true};
      } else {
        remove(request.dir, {contentsOnly: request.contentsOnly, innerLoop: false, isWorkspaceDir: request.isWorkspaceDir});
        response = {id: request.id, done: true};
      }
    } catch (error) {
      response = {id: request.id, done: false, error: {message: `${(error as Error)?.message ?? error}`, code: (error as NodeJS.ErrnoException)?.code}};
    }

    if (workerData.profile) {
      response.profile = {kind: request.kind, elapsed: performance.now() - started, ops};
      ops = {};
    }

    if (refusal !== null) {
      response.refusal = refusal;
      refusal = null;
    }

    if (crossDevice) {
      response.crossDevice = true;
      crossDevice = false;
    }

    parentPort.postMessage(response);
  });
}
