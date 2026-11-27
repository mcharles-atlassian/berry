import {installProfile}       from '@yarnpkg/core';
import {npath, ppath}         from '@yarnpkg/fslib';
import {spawn}                from 'child_process';
import crypto, {KeyObject}    from 'crypto';
import fs                     from 'fs';

/**
 * A remote for the two caches the linker keeps in the global folder: the node_modules tree of a dependency graph
 * (`nm-tree-cache`) and what it reads from package manifests (`nm-package-data`). Both are small, and both are the
 * same on every machine that installs the same graph, so a machine that doesn't have them yet (a new CI runner, a
 * checkout right after a dependency change someone else already installed) can fetch them instead of working them
 * out again.
 *
 * `AFM_YARN_LINK_CACHE_REMOTE` names it: an http(s) URL, or a folder (one that came with a CI image, or a mount).
 *
 * It must never make an install fail, wait, or linger:
 * - it's only asked for what the local caches don't have;
 * - every exchange happens in a helper process that is killed at a deadline (`AFM_YARN_LINK_CACHE_REMOTE_TIMEOUT`,
 *   milliseconds), so a resolver, a handshake or a stale mount that hangs holds up neither the install nor the exit
 *   of this process;
 * - after the first exchange that goes wrong (not one that only says "not found") the remote is left alone for the
 *   rest of the install.
 *
 * What a remote serves decides what gets linked, and some of it can only be proven right by redoing the work it
 * saves. `AFM_YARN_LINK_CACHE_REMOTE_KEY` holds an Ed25519 key (PEM, or the path of a PEM file): objects are then
 * only used when they carry a signature made with it. A public key is enough to read; uploads
 * (`AFM_YARN_LINK_CACHE_REMOTE_UPLOAD=1`) need the private one. Without a key the remote is taken at its word, which
 * is for folders that are trusted like the machine itself. The callers check on top of that that what they got can
 * only make the linker do things an install of this project could.
 *
 * These aren't `YARN_*` variables on purpose: those are settings, which are part of what decides whether an install
 * can be skipped, and where the caches come from doesn't change what gets installed. They are removed from the
 * environment once read: the installs that build scripts start are small and have no use for a remote, and the
 * scripts have no business with its credentials.
 */
export type RemoteLinkCache = {
  /** The object stored under that name; null when the remote doesn't have it, can't be reached, or isn't trusted. Never throws. */
  get(name: string): Promise<Buffer | null>;
  /** Stores the object, when uploads are enabled. Failures are ignored. Never throws. */
  put(name: string, data: Buffer): Promise<void>;
  readonly canUpload: boolean;
};

const ENV_NAME = `AFM_YARN_LINK_CACHE_REMOTE`;

const DEFAULT_TIMEOUT_MS = 2000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60000;
const UPLOAD_TIMEOUT_FACTOR = 5;

// The tree of a project with 14,000 workspaces takes 2 MB
const MAX_BYTES = 32 * 1024 * 1024;

const ENVELOPE_MAGIC = Buffer.from(`AFM-LINK-CACHE-1\n`);
const SIGNATURE_BYTES = 64;

// Exit code of the helper for an object that isn't there
const NOT_FOUND = 44;

let remote: RemoteLinkCache | null | undefined;

export function getRemoteLinkCache(): RemoteLinkCache | null {
  if (typeof remote === `undefined`) {
    const settings = {
      location: process.env[ENV_NAME],
      timeout: process.env[`${ENV_NAME}_TIMEOUT`],
      upload: process.env[`${ENV_NAME}_UPLOAD`],
      authorization: process.env[`${ENV_NAME}_AUTHORIZATION`],
      key: process.env[`${ENV_NAME}_KEY`],
    };

    for (const name of Object.keys(process.env)) {
      if (name === ENV_NAME || name.startsWith(`${ENV_NAME}_`)) {
        delete process.env[name];
      }
    }

    remote = makeRemoteLinkCache(settings);
  }

  return remote;
}

type Settings = {
  location: string | undefined;
  timeout: string | undefined;
  upload: string | undefined;
  authorization: string | undefined;
  key: string | undefined;
};

type Keys = {verify: KeyObject, sign: KeyObject | null};

// What the helper is told to do, apart from the object's name
type Target = {url: string, authorization?: string} | {folder: string};

// The key itself (PEM, the way a CI secret is handed over), or the path of a file that holds it
function loadKeys(value: string): Keys | null {
  try {
    const pem = value.includes(`-----BEGIN`) ? value.replace(/\\n/g, `\n`) : fs.readFileSync(value, `utf8`);

    let sign: KeyObject | null = null;
    try {
      sign = crypto.createPrivateKey(pem);
    } catch {}

    const verify = sign !== null ? crypto.createPublicKey(sign) : crypto.createPublicKey(pem);
    if (verify.asymmetricKeyType !== `ed25519`)
      return null;

    return {verify, sign};
  } catch {
    return null;
  }
}

// The name is signed with the content: an object can't be served under the name of another one
function getSignedMessage(name: string, payload: Buffer) {
  return Buffer.concat([Buffer.from(`afm-link-cache:${name}\n`), payload]);
}

function seal(name: string, payload: Buffer, key: KeyObject) {
  return Buffer.concat([ENVELOPE_MAGIC, crypto.sign(null, getSignedMessage(name, payload), key), payload]);
}

// The content of an object as it came from the remote, or null when it isn't signed the way this machine requires
function unseal(name: string, data: Buffer, keys: Keys | null) {
  const headerBytes = ENVELOPE_MAGIC.length + SIGNATURE_BYTES;
  const isSealed = data.length >= headerBytes && data.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC);

  if (!isSealed)
    return keys === null ? data : null;

  const payload = data.subarray(headerBytes);
  if (keys === null)
    return payload;

  try {
    return crypto.verify(null, getSignedMessage(name, payload), keys.verify, data.subarray(ENVELOPE_MAGIC.length, headerBytes)) ? payload : null;
  } catch {
    return null;
  }
}

function makeRemoteLinkCache(settings: Settings): RemoteLinkCache | null {
  const {location} = settings;
  if (typeof location !== `string` || location.length === 0)
    return null;

  let target: (name: string) => Target;
  if (/^https?:\/\//i.test(location)) {
    let base: URL;
    try {
      base = new URL(location);
    } catch {
      return null;
    }

    // Objects go below the path of the remote; what follows the path (a token, say) stays
    const basePath = base.pathname.replace(/\/+$/, ``);
    const authorization = typeof settings.authorization === `string` && settings.authorization.length > 0 ? settings.authorization : undefined;

    target = name => {
      const url = new URL(base.href);
      url.pathname = `${basePath}/${name}`;
      return {url: url.href, authorization};
    };
  } else {
    const folder = npath.toPortablePath(location.replace(/^file:\/\//i, ``));
    if (!ppath.isAbsolute(folder))
      return null;

    target = () => ({folder: npath.fromPortablePath(folder)});
  }

  let keys: Keys | null = null;
  if (typeof settings.key === `string` && settings.key.length > 0) {
    keys = loadKeys(settings.key);
    // A key that can't be used must not turn into "no key"
    if (keys === null) {
      installProfile.note(`nm.remoteCache.failure`, `the key can't be read, or isn't an Ed25519 key`);
      return null;
    }
  }

  const configuredTimeout = Number(settings.timeout);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? Math.min(Math.max(configuredTimeout, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;

  // Uploads have to be signed where signatures are required
  const canUpload = settings.upload === `1` && (keys === null || keys.sign !== null);

  // Set by the first exchange that fails for another reason than the object not being there
  let broken = false;

  const fail = (name: string, reason: string) => {
    broken = true;
    installProfile.count(`nm.remoteCache.failed`);
    installProfile.note(`nm.remoteCache.failure`, `${name}: ${reason}`);
  };

  return {
    canUpload,

    async get(name) {
      if (broken)
        return null;

      return await installProfile.time(`nm.remoteCache.get`, async () => {
        const result = await runHelper({method: `GET`, name, maxBytes: MAX_BYTES, ...target(name)}, null, timeoutMs);

        if (result.code === NOT_FOUND) {
          installProfile.count(`nm.remoteCache.miss`);
          return null;
        }

        if (result.code !== 0 || result.output.length > MAX_BYTES) {
          fail(name, result.code === 0 ? `too large` : result.reason);
          return null;
        }

        installProfile.count(`nm.remoteCache.fetched`);
        installProfile.count(`nm.remoteCache.fetchedBytes`, result.output.length);

        const payload = unseal(name, result.output, keys);
        if (payload === null)
          installProfile.count(`nm.remoteCache.unsigned`);

        return payload;
      });
    },

    async put(name, data) {
      if (broken || !canUpload)
        return;

      await installProfile.time(`nm.remoteCache.put`, async () => {
        const body = keys !== null ? seal(name, data, keys.sign!) : data;
        const result = await runHelper({method: `PUT`, name, maxBytes: MAX_BYTES, ...target(name)}, body, Math.min(timeoutMs * UPLOAD_TIMEOUT_FACTOR, MAX_TIMEOUT_MS));

        if (result.code === 0) {
          installProfile.count(`nm.remoteCache.uploaded`);
          installProfile.count(`nm.remoteCache.uploadedBytes`, body.length);
        } else {
          fail(name, result.reason);
        }
      });
    },
  };
}

type HelperResult = {code: number | null, output: Buffer, reason: string};

/**
 * Runs one exchange with the remote in a process of its own, and gives up on it at the deadline: the process is
 * killed, and whether it dies or not (one stuck in a stale mount doesn't) it's no longer waited for.
 */
function runHelper(spec: Record<string, unknown>, body: Buffer | null, timeoutMs: number) {
  return new Promise<HelperResult>(resolve => {
    let settled = false;
    const finish = (result: HelperResult) => {
      if (settled)
        return;

      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const chunks: Array<Buffer> = [];
    let size = 0;
    let reason = ``;

    const child = spawn(process.execPath, [`-e`, HELPER_SOURCE, JSON.stringify(spec)], {stdio: [`pipe`, `pipe`, `pipe`], windowsHide: true});

    const timer = setTimeout(() => {
      try {
        child.kill(`SIGKILL`);
      } catch {}

      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();

      finish({code: null, output: Buffer.alloc(0), reason: `timed out`});
    }, timeoutMs);

    child.on(`error`, error => {
      finish({code: null, output: Buffer.alloc(0), reason: error.message});
    });

    child.stdout!.on(`data`, (chunk: Buffer) => {
      size += chunk.length;
      // One more chunk than allowed is kept, to tell "too large" from "as large as allowed"
      if (size - chunk.length <= MAX_BYTES) {
        chunks.push(chunk);
      }
    });

    child.stderr!.on(`data`, (chunk: Buffer) => {
      if (reason.length < 500) {
        reason += chunk.toString();
      }
    });

    // The helper may be gone before it read what it was sent
    child.stdin!.on(`error`, () => {});
    child.stdout!.on(`error`, () => {});
    child.stderr!.on(`error`, () => {});

    child.on(`close`, code => {
      finish({code, output: Buffer.concat(chunks), reason: reason.trim().slice(0, 500) || `exit code ${code}`});
    });

    child.stdin!.end(body ?? undefined);
  });
}

/**
 * The helper: `node -e <this> <spec>`. GET writes the object to its output; PUT stores what it's sent. It exits
 * with 0, with 44 when the object isn't there, and with 1 (and a reason on its error output) for anything else.
 * It only uses what comes with Node, and has no deadline of its own: the process that started it has one.
 */
const HELPER_SOURCE = `
const fs = require('fs');
const path = require('path');

const spec = JSON.parse(process.argv[1]);

const fail = reason => {
  process.stderr.write(String(reason).slice(0, 400), () => process.exit(1));
};

process.on('uncaughtException', error => fail(error && error.message));
process.on('unhandledRejection', error => fail(error && error.message));

const done = (code, output) => {
  if (output) {
    process.stdout.write(output, () => process.exit(code));
  } else {
    process.exit(code);
  }
};

const readInput = () => new Promise((resolve, reject) => {
  const chunks = [];
  process.stdin.on('data', chunk => chunks.push(chunk));
  process.stdin.on('error', reject);
  process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
});

async function folder() {
  const target = path.join(spec.folder, spec.name);

  if (spec.method === 'GET') {
    let stats;
    try {
      stats = fs.lstatSync(target);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        return done(${NOT_FOUND});
      throw error;
    }

    // Nothing that could block or lead elsewhere: no pipes, devices or links
    if (!stats.isFile())
      throw new Error('not a regular file');
    if (stats.size > spec.maxBytes)
      throw new Error('too large');

    return done(0, fs.readFileSync(target));
  }

  const body = await readInput();
  const tmp = target + '.' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(target), {recursive: true});
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }

  return done(0);
}

function request(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? require('https') : require('http');

    const req = transport.request(url, {method, headers, agent: false}, res => {
      const chunks = [];
      let size = 0;

      res.on('data', chunk => {
        size += chunk.length;
        if (size > spec.maxBytes) {
          req.destroy(new Error('too large'));
        } else {
          chunks.push(chunk);
        }
      });

      res.on('error', reject);
      res.on('end', () => {
        if (res.complete) {
          resolve({status: res.statusCode, body: Buffer.concat(chunks), location: res.headers.location});
        } else {
          reject(new Error('connection closed before the end of the response'));
        }
      });
    });

    req.on('error', reject);
    req.end(body);
  });
}

async function web() {
  const base = new URL(spec.url);

  // Credentials are for the remote itself, not for wherever it redirects to
  const headersFor = url => spec.authorization && url.origin === base.origin ? {authorization: spec.authorization} : {};

  if (spec.method === 'GET') {
    let url = base;
    for (let redirects = 0; ; ++redirects) {
      const res = await request('GET', url, headersFor(url));

      if (res.status === 200)
        return done(0, res.body);

      // Not there, or not for us: what every miss looks like
      if (res.status === 404 || res.status === 410 || res.status === 403)
        return done(${NOT_FOUND});

      if ([301, 302, 303, 307, 308].includes(res.status) && typeof res.location === 'string' && redirects < 3) {
        url = new URL(res.location, url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
          throw new Error('redirected to ' + url.protocol);
        continue;
      }

      throw new Error('HTTP ' + res.status);
    }
  }

  const body = await readInput();
  const res = await request('PUT', base, {...headersFor(base), 'content-type': 'application/octet-stream', 'content-length': String(body.length)}, body);
  if (res.status < 200 || res.status >= 300)
    throw new Error('HTTP ' + res.status);

  return done(0);
}

(spec.folder ? folder() : web()).catch(error => fail(error && error.message));
`;
