import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { access, constants, statfs } from 'node:fs/promises';
import path from 'node:path';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { type Config, SERVER_VERSION } from './config.ts';
import { HttpError } from './errors.ts';
import { ImagebuilderCache } from './imagebuilder.ts';
import { DiskBudget } from './limits.ts';
import type { PackageDetails } from './pkgindex.ts';
import { BuildQueue } from './jobs.ts';
import { BuildQuota, FailureLimiter, clientId } from './ratelimit.ts';
import { HASH_RE, parseBuildRequest, requestHash } from './request.ts';
import { killAll } from './run.ts';
import { Sources, loadSourcesFile } from './sources.ts';
import { Stats } from './stats.ts';
import { type Grant, ManagedTokens, TokenStore, parseTokenSpec, sha256 } from './tokens.ts';
import { Upstream, isSnapshot } from './upstream.ts';
import { Uploads } from './uploads.ts';
import { Workspaces } from './workspace.ts';

/** What the server keeps on disk, by purpose, for the administration page. */
const DATA_PARTS: [string, string][] = [
  ['imagebuilders', 'ib'],
  ['results', 'store'],
  ['packages', 'pkgcache'],
  ['sources', 'sources'],
  ['work', 'work'],
];

/** Megabytes under a directory, or undefined if it cannot be measured in a few seconds. */
function dirSizeMb(dir: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile('du', ['-sm', '--', dir], { timeout: 8_000 }, (err, stdout) => {
      const mb = Number(/^(\d+)\s/.exec(String(stdout))?.[1]);
      resolve(err || !Number.isFinite(mb) ? undefined : mb);
    });
  });
}

export interface App {
  server: FastifyInstance;
  queue: BuildQueue;
  /** Loads persisted state; call once before listening. */
  init(): Promise<void>;
  /** Periodic housekeeping: expiry, cache pruning. */
  housekeeping(): Promise<void>;
  /** Stops accepting work and kills running builds; they are queued again on the next start. */
  shutdown(): Promise<void>;
}

interface Auth {
  provided: boolean;
  trusted: boolean;
  grant?: Grant;
}

const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
const TURNSTILE_VERIFY_URL = `${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`;
/** A pre-warming build that failed is not tried again sooner than this. */
const PREWARM_RETRY_MS = 60 * 60_000;

/** Wrong administrator passwords a client may send before it has to wait. */
const ADMIN_MAX_FAILURES = 5;
const ADMIN_FAILURE_WINDOW_MS = 15 * 60_000;

/** How often the choice among several download servers is reviewed. */
const UPSTREAM_REVIEW_MS = 60 * 60_000;

export function createApp(cfg: Config, fetchImpl: typeof fetch = fetch, logger = true): App {
  const server: FastifyInstance = fastify({
    logger,
    trustProxy: cfg.trustProxy.length > 0 ? cfg.trustProxy : false,
    bodyLimit: Math.max(512 * 1024, cfg.maxDefaultsLength * 6 + 64 * 1024),
  });

  const upstream = new Upstream(cfg, fetchImpl);
  const disk = new DiskBudget(cfg);
  const imagebuilders = new ImagebuilderCache(cfg, upstream, fetchImpl, disk);
  const uploads = new Uploads(cfg, disk);
  const sources = new Sources(cfg.dataDir, loadSourcesFile(cfg.sourcesFile), fetchImpl, server.log, disk);
  const workspaces = new Workspaces(cfg);
  imagebuilders.onEvict = (key) => workspaces.purge(key);
  const queue = new BuildQueue(cfg, upstream, imagebuilders, uploads, sources, workspaces, server.log, disk);
  let upstreamReviewedAt = 0;

  const reviewUpstream = async () => {
    upstreamReviewedAt = Date.now();
    const results = await upstream.select();
    if (results.length === 0) return;
    const candidates = results.map((r) => ({ url: r.url, ok: r.ok, ms: r.ms }));
    if (results.some((r) => r.ok)) server.log.info({ candidates, using: upstream.baseUrl }, 'download servers measured');
    else server.log.warn({ candidates, using: upstream.baseUrl }, 'no download server responded');
  };
  const quota = new BuildQuota(cfg.buildsPerHour, path.join(cfg.dataDir, 'quota.json'));
  const managed = new ManagedTokens(path.join(cfg.dataDir, 'tokens.json'));
  const tokens = new TokenStore(cfg.tokens, cfg.tokensFile, server.log, managed);
  const adminFailures = new FailureLimiter(ADMIN_MAX_FAILURES, ADMIN_FAILURE_WINDOW_MS);
  const stats = new Stats(cfg.dataDir);
  let ready = false;

  queue.onFinished = (job, seconds) => {
    stats.finished(job.state === 'done', `${job.request.version} ${job.request.target} ${job.request.profile}`, seconds);
  };

  // Whatever makes the server build the same request differently goes into the request's identity.
  const sourcesSalt =
    cfg.sourcesFile === '' ? '' : `sources:${createHash('sha256').update(readFileSync(cfg.sourcesFile)).digest('hex')}`;

  /** Checks a Turnstile response with Cloudflare. Fails closed: no answer means no build. */
  const passedCaptcha = async (token: string, ip: string): Promise<boolean> => {
    if (!cfg.turnstile || token === '' || token.length > 2048) return false;
    let res: Response;
    try {
      res = await fetchImpl(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        body: new URLSearchParams({ secret: cfg.turnstile.secret, response: token, remoteip: ip }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new HttpError(503, 'The verification service could not be reached; try again shortly');
    }
    if (!res.ok) throw new HttpError(503, 'The verification service could not be reached; try again shortly');
    return ((await res.json()) as { success?: unknown }).success === true;
  };

  const downloads = new Map<string, { hash: string; digest: Buffer; expires: number; finished?: string; name?: string }>();
  const validDownload = (id: string) => {
    const session = downloads.get(id);
    if (!session) return;
    const job = queue.get(session.hash);
    if (session.expires <= Date.now() || !tokens.lookupDigest(session.digest) ||
        job?.state !== 'done' || job.finished_at !== session.finished) {
      downloads.delete(id);
      return;
    }
    return session;
  };
  const downloadCookie = (req: FastifyRequest, id: string, hash: string) => {
    const secure = req.protocol === 'https' ? '; Secure' : '';
    return `fwgen_download=${id}; Path=/store/${hash}/; Max-Age=300; HttpOnly; SameSite=Strict${secure}`;
  };
  const authenticate = (req: FastifyRequest): Auth => {
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!m) return { provided: false, trusted: false };
    const grant = tokens.lookup(m[1]!);
    return { provided: true, trusted: grant !== undefined, grant };
  };

  const requireReader = (req: FastifyRequest): void => {
    if (cfg.tokenRequired && !authenticate(req).trusted) throw new HttpError(401, 'A valid access token is required');
  };

  server.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ status: err.status, detail: err.message, ...err.extra });
    }
    const e = err as { statusCode?: unknown; message?: unknown; detail?: unknown; retry_after?: unknown };
    const status = typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500;
    if (status === 500) {
      req.log.error({ err }, 'request failed');
      return reply.code(500).send({ status: 500, detail: 'Internal server error' });
    }
    const body: Record<string, unknown> = {
      status,
      detail: typeof e.detail === 'string' ? e.detail : typeof e.message === 'string' ? e.message : 'Bad request',
    };
    if (typeof e.retry_after === 'number') body.retry_after = e.retry_after;
    return reply.code(status).send(body);
  });

  server.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
  });

  // A coarse flood guard for every route; build submissions have their own quota below.
  void server.register(rateLimit, {
    max: cfg.requestsPerMinute,
    timeWindow: 60_000,
    keyGenerator: (req) => clientId(req.ip),
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      detail: 'Too many requests',
      retry_after: Math.ceil(context.ttl / 1000),
    }),
  });
  // Addresses that do not exist count against the same allowance; the plugin leaves them out by default.
  void server.after(() => {
    server.setNotFoundHandler({ preHandler: server.rateLimit() }, (_req, reply) =>
      reply.code(404).send({ status: 404, detail: 'Not found' }),
    );
  });

  void server.register(
    async (api) => {
      await api.register(compress, { threshold: 1024 });
      await api.register(multipart, {
        limits: { fileSize: cfg.maxFilesSizeMb * 1024 * 1024, files: 1, fields: 4, parts: 5 },
      });

      const sendJson = (reply: import('fastify').FastifyReply, text: string) =>
        reply.header('cache-control', 'public, max-age=300').type('application/json; charset=utf-8').send(text);

      api.get('/overview', async (req, reply) => {
        const { versions, defaultVersion } = await upstream.versions();
        const auth = authenticate(req);
        reply.header('cache-control', 'no-store');
        return {
          site: { title: cfg.siteTitle, title_en: cfg.siteTitleEn, notice: cfg.siteNotice },
          server: {
            name: 'fwgen',
            version: SERVER_VERSION,
            allow_defaults: cfg.maxDefaultsLength > 0,
            max_defaults_length: cfg.maxDefaultsLength,
            max_custom_rootfs_size_mb: cfg.maxRootfsSizeMb,
            allow_files: cfg.allowFiles,
            max_files_size_mb: cfg.maxFilesSizeMb,
            token_required: cfg.tokenRequired,
            trusted: auth.trusted,
            can_upload: cfg.allowFiles && auth.grant?.files === true,
            result_ttl_hours: cfg.resultTtlHours,
            captcha: cfg.turnstile ? { provider: 'turnstile', site_key: cfg.turnstile.siteKey } : null,
            sandbox: workspaces.sandboxed,
            queue: { ...queue.counts(), max_pending: cfg.maxPending },
          },
          upstream_url: upstream.baseUrl,
          extra_sources: sources.summary(),
          versions,
          default_version: defaultVersion,
          asu: cfg.asuUrl ? { url: cfg.asuUrl } : null,
          github: cfg.githubActions ? { enabled: true } : null,
          admin: cfg.adminDigest ? { enabled: true } : null,
        };
      });

      api.get<{ Params: { version: string } }>('/meta/:version/overview', async (req, reply) =>
        sendJson(reply, await upstream.overviewText(req.params.version)),
      );

      api.get<{ Params: { version: string; target: string; subtarget: string } }>(
        '/meta/:version/:target/:subtarget/profiles',
        async (req, reply) => {
          const { version, target, subtarget } = req.params;
          return sendJson(reply, await upstream.profilesText(version, target, subtarget));
        },
      );

      api.get<{ Params: { version: string; target: string; subtarget: string } }>(
        '/meta/:version/:target/:subtarget/packages',
        async (req, reply) => {
          const { version, target, subtarget } = req.params;
          await upstream.assertTarget(version, target, subtarget);
          if (!sources.configured) return sendJson(reply, await upstream.packagesText(version, target, subtarget));
          const official = await upstream.packageIndex(version, target, subtarget);
          const extra = await sources.index({ version, target: `${target}/${subtarget}`, arch: official.architecture });
          // What only an extra source provides is listed apart: the official ASU cannot install it.
          const extraPackages: Record<string, string> = {};
          for (const [name, v] of Object.entries(extra.packages)) {
            if (!(name in official.packages)) extraPackages[name] = v;
          }
          return sendJson(
            reply,
            JSON.stringify({ ...official, extra_packages: extraPackages, featured: extra.featured }),
          );
        },
      );

      // [extension] How big packages are and what they pull in, for the size estimates in the page.
      api.get<{ Params: { version: string; target: string; subtarget: string } }>(
        '/meta/:version/:target/:subtarget/sizes',
        async (req, reply) => {
          const { version, target, subtarget } = req.params;
          await upstream.assertTarget(version, target, subtarget);
          let extra: PackageDetails[] = [];
          if (sources.configured) {
            const arch = (await upstream.profiles(version, target, subtarget)).arch_packages;
            extra = await sources.details({ version, target: `${target}/${subtarget}`, arch });
          }
          return sendJson(reply, await upstream.sizesText(version, target, subtarget, extra));
        },
      );

      api.post('/build', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const auth = authenticate(req);
        if (auth.provided && !auth.trusted) throw new HttpError(401, 'Invalid access token');
        if (cfg.tokenRequired && !auth.trusted) throw new HttpError(401, 'An access token is required to build');

        const request = parseBuildRequest(req.body, {
          maxPackages: cfg.maxPackages,
          maxDefaultsLength: cfg.maxDefaultsLength,
          maxRootfsSizeMb: cfg.maxRootfsSizeMb,
        });
        // Resolve the server default now, so the request hash reflects what is actually built.
        request.image = { ...request.image, formats: request.image?.formats ?? [...cfg.defaultFormats].sort() };

        if (request.files_id) {
          if (!cfg.allowFiles) throw new HttpError(403, 'File packages are disabled on this server');
          if (!auth.grant?.files) throw new HttpError(403, 'File packages require an access token that allows them');
          if (!(await uploads.touch(request.files_id))) {
            throw new HttpError(400, 'The uploaded file package has expired; upload it again');
          }
        }

        const [target, subtarget] = request.target.split('/') as [string, string];
        // A snapshot changes daily under the same name: which one is built is part of the request's identity.
        const salt = isSnapshot(request.version)
          ? `${sourcesSalt}|${(await upstream.imagebuilder(request.version, target, subtarget)).sha256}`
          : sourcesSalt;
        const hash = requestHash(request, salt);
        const existing = queue.get(hash);
        if (existing && existing.state !== 'failed') {
          stats.count('cached');
          const body = await queue.describe(existing);
          return reply.code(body.status).send(body);
        }

        const profiles = await upstream.profiles(request.version, target, subtarget);
        if (!Object.hasOwn(profiles.profiles, request.profile)) {
          throw new HttpError(400, `Unsupported profile: ${request.profile}`);
        }
        await upstream.imagebuilder(request.version, target, subtarget);

        const client = clientId(req.ip);
        const reject = (status: number, detail: string, extra?: Record<string, unknown>) => {
          stats.count('rejected');
          return new HttpError(status, detail, extra);
        };
        // A token with an allowance of its own is counted by itself, whatever address it comes from.
        const limited = auth.grant
          ? auth.grant.buildsPerHour === undefined
            ? undefined
            : { key: `token:${auth.grant.name}`, limit: auth.grant.buildsPerHour }
          : { key: client, limit: cfg.buildsPerHour };
        const checkLimits = (): void => {
          if (queue.counts().pending >= cfg.maxPending) {
            throw reject(529, 'The build queue is full; try again later');
          }
          if (!auth.trusted && queue.activeFor(client) >= cfg.maxPendingPerClient) {
            throw reject(429, 'You already have builds in progress; wait for them to finish', { retry_after: 60 });
          }
          if (limited) {
            const wait = quota.retryAfter(limited.key, Date.now(), limited.limit);
            if (wait > 0) {
              reply.header('retry-after', String(wait));
              throw reject(429, 'Build limit reached; try again later', { retry_after: wait });
            }
          }
        };
        checkLimits();
        // After the limits, because a verification can be used only once: it should not be
        // spent on a request that is turned away anyway.
        if (cfg.turnstile && !auth.trusted) {
          const given = req.headers['x-captcha-token'];
          if (!(await passedCaptcha(typeof given === 'string' ? given : '', req.ip))) {
            throw reject(403, 'Please complete the verification and try again', { captcha_required: true });
          }
          // The verification took a moment, and requests sent together were all waiting in
          // it: check again, now with nothing left to wait for before the build is counted.
          checkLimits();
        }

        const job = queue.submit(hash, request, client);
        if (job.request === request && limited) quota.record(limited.key);
        const body = await queue.describe(job);
        return reply.code(body.status).send(body);
      });

      api.get<{ Params: { hash: string } }>('/build/:hash', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        requireReader(req);
        const job = HASH_RE.test(req.params.hash) ? queue.get(req.params.hash) : undefined;
        if (!job) throw new HttpError(404, 'Could not find the requested build; it may have expired');
        const body = await queue.describe(job);
        if (body.status === 202) {
          reply.header('x-imagebuilder-status', String(body.imagebuilder_status));
          reply.header('x-queue-position', String(body.queue_position));
        }
        return reply.code(body.status).send(body);
      });

      api.get<{ Params: { hash: string }; Querystring: { offset?: string } }>(
        '/build/:hash/log',
        async (req, reply) => {
          reply.header('cache-control', 'no-store');
          requireReader(req);
          const job = HASH_RE.test(req.params.hash) ? queue.get(req.params.hash) : undefined;
          if (!job) throw new HttpError(404, 'Could not find the requested build; it may have expired');
          const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
          if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'Invalid offset');
          return { status: 200, ...(await queue.readLog(job, offset)) };
        },
      );

      api.post<{ Params: { hash: string }; Body: { name?: string } }>('/build/:hash/download-session', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        if (!cfg.tokenRequired) throw new HttpError(404, 'Not found');
        requireReader(req);
        const { hash } = req.params;
        const job = HASH_RE.test(hash) ? queue.get(hash) : undefined;
        if (job?.state !== 'done') throw new HttpError(404, 'No such build');
        const name = req.body?.name;
        if (name !== undefined && (!name || !job.result?.images.some((image) => image.name === name))) {
          throw new HttpError(404, 'No such image');
        }
        const id = randomBytes(24).toString('hex');
        const digest = sha256(req.headers.authorization!.replace(/^Bearer\s+/i, ''));
        if (downloads.size >= 4096) downloads.delete(downloads.keys().next().value!);
        downloads.set(id, { hash, digest, expires: Date.now() + 300_000, finished: job.finished_at, name });
        if (name) return { share: id };
        reply.header('set-cookie', downloadCookie(req, id, hash));
        return { status: 200 };
      });

      api.post<{ Body: { share?: string } }>('/download', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const id = req.body?.share;
        const session = id && validDownload(id);
        if (!id || !session || !session.name) throw new HttpError(401, 'Invalid or expired download link');
        reply.header('set-cookie', downloadCookie(req, id, session.hash));
        return { hash: session.hash, name: session.name };
      });

      api.delete<{ Params: { hash: string } }>('/build/:hash/download-session', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        if (!cfg.tokenRequired) throw new HttpError(404, 'Not found');
        requireReader(req);
        const digest = sha256(req.headers.authorization!.replace(/^Bearer\s+/i, ''));
        for (const [id, session] of downloads) {
          if (session.hash === req.params.hash && session.digest.equals(digest)) downloads.delete(id);
        }
        return { status: 200 };
      });

      api.post('/files', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        if (!cfg.allowFiles) throw new HttpError(403, 'File packages are disabled on this server');
        const auth = authenticate(req);
        if (!auth.trusted) {
          throw new HttpError(auth.provided ? 401 : 403, 'File packages require a valid access token');
        }
        if (!auth.grant?.files) throw new HttpError(403, 'This access token does not allow file packages');
        if (!req.isMultipart()) throw new HttpError(400, 'Expected a multipart/form-data upload');
        const part = await req.file();
        if (!part || part.fieldname !== 'file') throw new HttpError(400, 'Missing "file" field');
        return { status: 200, ...(await uploads.save(part.file, part.filename)) };
      });

      // The administration page: creating and revoking access tokens. Only with a password configured.
      const adminDigest = cfg.adminDigest;
      if (adminDigest) {
        await api.register(
          async (admin) => {
            admin.addHook('onRequest', async (req, reply) => {
              reply.header('cache-control', 'no-store');
              // Guessing is counted per /48 for IPv6: a /64 each would hand one network 65,536 tries.
              const client = clientId(req.ip, 3);
              const wait = adminFailures.retryAfter(client);
              if (wait > 0) {
                reply.header('retry-after', String(wait));
                throw new HttpError(429, 'Too many failed sign-in attempts; try again later', { retry_after: wait });
              }
              const header = req.headers.authorization;
              const m = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
              if (!m) throw new HttpError(401, 'The administrator password is required');
              if (!timingSafeEqual(sha256(m[1]!), adminDigest)) {
                adminFailures.fail(client);
                req.log.warn({ client }, 'wrong administrator password');
                throw new HttpError(401, 'Wrong administrator password');
              }
            });

            admin.get('/tokens', async () => ({
              status: 200,
              tokens: managed.list().map(({ sha256: _hash, ...rest }) => rest),
              configured: tokens.configured(),
              token_required: cfg.tokenRequired,
              allow_files: cfg.allowFiles,
            }));

            admin.get('/stats', async () => {
              const fsInfo = await statfs(cfg.dataDir);
              const mb = (blocks: number) => Math.round((blocks * fsInfo.bsize) / (1024 * 1024));
              const sizes = await Promise.all(DATA_PARTS.map(([, dir]) => dirSizeMb(path.join(cfg.dataDir, dir))));
              const used: Record<string, number> = {};
              DATA_PARTS.forEach(([name], i) => {
                if (sizes[i] !== undefined) used[name] = sizes[i];
              });
              return {
                status: 200,
                queue: { ...queue.counts(), max_pending: cfg.maxPending },
                disk: { free_mb: mb(fsInfo.bavail), total_mb: mb(fsInfo.blocks), min_free_mb: cfg.minFreeMb, used_mb: used },
                ...stats.report(),
              };
            });

            admin.post('/tokens', async (req, reply) => {
              const spec = parseTokenSpec(req.body);
              const taken = new Set(tokens.configured().map((t) => t.name));
              const { token, entry } = managed.create(spec, taken);
              req.log.info({ id: entry.id, name: entry.name }, 'access token created');
              const { sha256: _hash, ...rest } = entry;
              return reply.code(201).send({ status: 201, token, entry: rest });
            });

            admin.patch<{ Params: { id: string } }>('/tokens/:id', async (req) => {
              const body = req.body as { disabled?: unknown } | null;
              if (typeof body !== 'object' || body === null || typeof body.disabled !== 'boolean') {
                throw new HttpError(400, 'disabled: must be true or false');
              }
              const entry = managed.setDisabled(req.params.id, body.disabled);
              if (!entry) throw new HttpError(404, 'No such token');
              req.log.info({ id: entry.id, name: entry.name, disabled: entry.disabled }, 'access token changed');
              const { sha256: _hash, ...rest } = entry;
              return { status: 200, entry: rest };
            });

            admin.delete<{ Params: { id: string } }>('/tokens/:id', async (req) => {
              const entry = managed.remove(req.params.id);
              if (!entry) throw new HttpError(404, 'No such token');
              req.log.info({ id: entry.id, name: entry.name }, 'access token deleted');
              return { status: 200 };
            });
          },
          { prefix: '/admin' },
        );
      }

      api.get('/stats', async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const auth = authenticate(req);
        if (!auth.trusted) throw new HttpError(auth.provided ? 401 : 403, 'Statistics require a valid access token');
        return { status: 200, queue: { ...queue.counts(), max_pending: cfg.maxPending }, ...stats.report() };
      });
    },
    { prefix: '/api/v1' },
  );

  // For load balancers and container health checks: cheap, and says nothing about the site.
  server.get('/healthz', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      if (!ready) throw new Error('starting');
      await access(cfg.dataDir, constants.W_OK);
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  // Build artifacts are always downloads: never rendered, whatever their name.
  void server.register(async (store) => {
    store.addHook('onRequest', async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      if (!cfg.tokenRequired || authenticate(req).trusted) return;
      const id = /(?:^|;\s*)fwgen_download=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const session = id && validDownload(id);
      const [hash, name, extra] = (req.params as { '*': string })['*'].split('/');
      if (!session || hash !== session.hash || !name || extra !== undefined || name === '.' || name === '..' ||
          /[\\%\0]/.test(name) || (session.name && name !== session.name)) {
        throw new HttpError(401, 'A valid access token is required');
      }
    });
    await store.register(fastifyStatic, {
      root: queue.storeRoot,
      prefix: '/store/',
      index: false,
      dotfiles: 'deny',
      cacheControl: false,
      setHeaders: (res) => {
        res.setHeader('content-disposition', 'attachment');
        res.setHeader('cache-control', 'private, no-store');
      },
    });
    // The plugin picks a content type by file name after setHeaders has run, so the
    // generic one is put back here.
    store.addHook('onSend', async (_req, reply) => {
      if (reply.statusCode === 200 || reply.statusCode === 206) reply.header('content-type', 'application/octet-stream');
    });
  });

  if (cfg.webDir) {
    // The page talks to the official build server and to GitHub's API directly.
    const connect =
      (cfg.asuUrl ? ` ${new URL(cfg.asuUrl).origin}` : '') + (cfg.githubActions ? ' https://api.github.com' : '');
    // The verification widget is a script and a frame served by Cloudflare.
    const captcha = cfg.turnstile ? [`script-src 'self' ${TURNSTILE_ORIGIN}`, `frame-src ${TURNSTILE_ORIGIN}`] : [];
    const csp = [
      "default-src 'self'",
      ...captcha,
      `connect-src 'self'${connect}`,
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ');
    void server.register(async (web) => {
      await web.register(compress, { threshold: 1024 });
      await web.register(fastifyStatic, {
        root: cfg.webDir,
        prefix: '/',
        decorateReply: false,
        cacheControl: false,
        setHeaders: (res, file) => {
          const hashed = file.includes(`${path.sep}assets${path.sep}`);
          res.setHeader('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
          res.setHeader('content-security-policy', csp);
        },
      });
    });
  }

  /** Builds the default firmware of the configured targets, so their packages are downloaded before a visitor asks. */
  const prewarmFailed = new Map<string, number>();
  const prewarm = async () => {
    if (cfg.prewarm.length === 0) return;
    const { defaultVersion } = await upstream.versions();
    for (const entry of cfg.prewarm) {
      try {
        const [target, subtarget] = entry.target.split('/') as [string, string];
        const profiles = await upstream.profiles(defaultVersion, target, subtarget);
        const ids = Object.keys(profiles.profiles).sort();
        const profile = entry.profile ?? (ids.includes('generic') ? 'generic' : ids[0]);
        if (!profile || !profiles.profiles[profile]) throw new Error(`no such profile: ${entry.profile ?? '(none)'}`);
        const request = parseBuildRequest(
          { version: defaultVersion, target: entry.target, profile, packages: [] },
          { maxPackages: cfg.maxPackages, maxDefaultsLength: cfg.maxDefaultsLength, maxRootfsSizeMb: cfg.maxRootfsSizeMb },
        );
        request.image = { formats: [...cfg.defaultFormats].sort() };
        const hash = requestHash(request, sourcesSalt);
        const existing = queue.get(hash);
        if (existing && existing.state !== 'failed') continue;
        if (Date.now() - (prewarmFailed.get(hash) ?? 0) < PREWARM_RETRY_MS) continue;
        if (existing) prewarmFailed.set(hash, Date.now());
        if (queue.counts().pending >= cfg.maxPending) continue;
        queue.submit(hash, request, 'prewarm');
        server.log.info({ version: defaultVersion, target: entry.target, profile }, 'pre-warming');
      } catch (err) {
        server.log.warn({ target: entry.target, err: err instanceof Error ? err.message : String(err) }, 'could not pre-warm');
      }
    }
  };

  return {
    server,
    queue,
    async init() {
      // With the administration page, the first token can be created once the server is up.
      if (cfg.tokenRequired && tokens.empty && !cfg.adminDigest) {
        throw new Error('FWGEN_TOKEN_REQUIRED is set but there are no tokens');
      }
      await reviewUpstream();
      await workspaces.init();
      await imagebuilders.init();
      await uploads.init();
      await sources.init();
      await stats.load();
      await quota.load();
      await queue.load();
      await queue.cleanup();
      ready = true;
      // In the background: the site is usable while the first targets warm up.
      void prewarm().catch((err) => server.log.warn({ err }, 'pre-warming failed'));
    },
    async housekeeping() {
      for (const [id, session] of downloads) if (session.expires <= Date.now()) downloads.delete(id);
      if (Date.now() - upstreamReviewedAt >= UPSTREAM_REVIEW_MS) await reviewUpstream();
      await queue.cleanup();
      await quota.save();
      await stats.save();
      managed.flush();
      await prewarm();
    },
    async shutdown() {
      ready = false;
      queue.stop();
      killAll();
      await quota.save();
      await stats.save();
      managed.flush();
      await server.close();
    },
  };
}
