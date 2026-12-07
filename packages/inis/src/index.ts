/**
 * inis.run provider for ComputeSDK.
 *
 * Firecracker microVM sessions on inis.run (https://inis.run), driven through
 * the official `@inis-run/sdk`. `create()` resolves once the VM accepts
 * commands; a session runs until it is destroyed.
 */

import { randomUUID } from 'node:crypto';
import { Client, InisError, Session } from '@inis-run/sdk';
import type { SessionInfo, TemplateInfo } from '@inis-run/sdk';
import { defineProvider, InstanceSizeError, ShellFileSystem } from '@computesdk/provider';
import type { InstanceSizeManager, Provider, ProviderSnapshotManager, ProviderTemplateManager, RegionManager } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ListSnapshotsOptions,
  RunCommandOptions,
  Volume,
  VolumeMount,
} from 'computesdk';

/** inis.run configuration. */
export interface InisConfig {
  /** inis.run API key. Falls back to the INIS_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Falls back to INIS_BASE_URL, then https://api.inis.run. */
  baseUrl?: string;
  /** Template booted when create() names none (default: the account default, `base`). */
  template?: string;
  /**
   * Prefix for generated session names. Only needed for an API key that
   * requires one (falls back to INIS_NAME_PREFIX); without it sessions are
   * created unnamed.
   */
  namePrefix?: string;
  /** HTTP timeout in ms for each API request (default 120000). */
  requestTimeoutMs?: number;
}

/** A session handle plus the client that made it. */
export interface InisInstance {
  session: Session;
  client: Client;
  info?: SessionInfo;
}

/** A checkpoint: a retained save-point of a live session, memory included. */
export interface InisSnapshot {
  id: string;
  provider: 'inis';
  createdAt: Date;
  metadata: { name?: string; sourceInstanceId?: string; sizeBytes: number; labels?: Record<string, string> };
}

/** An inis.run template, addressed by name. */
export interface InisTemplate {
  id: string;
  name: string;
  kind?: 'official' | 'user';
  status?: 'queued' | 'building' | 'ready' | 'failed';
  description?: string;
  sourceImage?: string;
  createdAt?: Date;
}

/**
 * `template.create` options: save a session as a template (`instanceId`), or
 * import a public OCI image (`image`). Exactly one of the two.
 */
export interface InisTemplateOptions extends CreateTemplateOptions {
  instanceId?: string;
  image?: string;
}

/** `@inis-run/sdk` does not export these two types by name. */
type CreateSessionOptions = NonNullable<Parameters<Client['sessions']['create']>[0]>;
type CheckpointInfo = Awaited<ReturnType<Session['checkpoint']>>;

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** Headroom over a command's own timeout, so the HTTP request outlives it. */
const REQUEST_TIMEOUT_MARGIN_MS = 30_000;
/** Longest `max_lifetime_ms` the API accepts. */
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Checkpoint ids carry this prefix. */
const CHECKPOINT_PREFIX = 'ckpt_';

/** Standard sizes as exact vCPU / memory requests (inis.run takes 1, 2, 4 or 8 vCPUs). */
const SIZES: Readonly<Partial<Record<InstanceSizeClass, { vcpus: number; memMb: number }>>> = Object.freeze({
  xs: { vcpus: 1, memMb: 1024 },
  sm: { vcpus: 1, memMb: 2048 },
  md: { vcpus: 2, memMb: 4096 },
  lg: { vcpus: 4, memMb: 8192 },
  xl: { vcpus: 8, memMb: 16384 },
});

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** ComputeSDK create options that are not passed through as native session options. */
const PORTABLE_OPTIONS = [
  'timeout', 'envs', 'name', 'metadata', 'templateId', 'image', 'volumes', 'snapshotId', 'runtime',
  'sizeClass', 'regionClass', 'regionMode', 'signal', 'sandboxId', 'instanceId', 'namespace', 'directory', 'ephemeral',
];

function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
}

function clientOf(config: InisConfig, timeoutMs?: number): Client {
  const token = config.apiKey || env('INIS_API_KEY');
  if (!token) {
    throw new Error(
      'Missing inis.run API key.\n\n' +
      'Create one at https://app.inis.run (API keys)\n' +
      'Then pass it: inis({ apiKey: "..." })\n' +
      'Or set INIS_API_KEY in your environment.'
    );
  }
  return new Client({
    token,
    baseUrl: config.baseUrl || env('INIS_BASE_URL'),
    timeoutMs: timeoutMs ?? config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });
}

function statusOf(error: unknown): number | undefined {
  return error instanceof InisError ? (error as InisError & { status?: number }).status : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(what: string, error: unknown): never {
  if (statusOf(error) === 401) throw new Error('inis.run authentication failed. Check your INIS_API_KEY.');
  throw new Error(`${what}: ${message(error)}`);
}

/** A session that still exists (an ended or failed one is not an instance). */
function isActive(state: string | undefined): boolean {
  return state === 'live' || state === 'creating' || state === 'paused';
}

/** Single-quote a value for bash. */
function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The native file API serves /workspace only; other paths go through the shell. */
function inWorkspace(path: string): boolean {
  return path === '/workspace' || path.startsWith('/workspace/') || !path.startsWith('/');
}

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function decode(text: string, encoding?: 'base64'): string {
  return encoding === 'base64' ? Buffer.from(text, 'base64').toString('utf8') : text;
}

/** The exec API takes no env and only a cwd under /workspace, so both go into the script. */
export function buildScript(command: string, options?: RunCommandOptions): string {
  let script = command;
  const vars = Object.entries(options?.env ?? {});
  if (vars.length > 0) {
    for (const [key] of vars) {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    }
    script = `${vars.map(([k, v]) => `export ${k}=${quote(v)}`).join('; ')}; ${script}`;
  }
  if (options?.cwd) script = `cd ${quote(options.cwd)} && { ${script}\n}`;
  if (options?.background) script = `nohup bash -c ${quote(script)} > /dev/null 2>&1 &`;
  return script;
}

/** A handle whose HTTP timeout outlives the command's own timeout. */
function handleFor(instance: InisInstance, timeout?: number): Session {
  const { client, session } = instance;
  if (timeout === undefined || timeout + REQUEST_TIMEOUT_MARGIN_MS <= client.timeoutMs) return session;
  return new Session(client.baseUrl, client.token, timeout + REQUEST_TIMEOUT_MARGIN_MS, session.sessionId);
}

async function runCommand(instance: InisInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const started = Date.now();
  const script = buildScript(command, options);
  try {
    const result = await handleFor(instance, options?.timeout).exec(script, {
      ...(options?.timeout !== undefined && { timeoutMs: options.timeout }),
    });
    return {
      stdout: decode(result.stdout, result.stdoutEncoding),
      stderr: decode(result.stderr, result.stderrEncoding),
      exitCode: result.timedOut ? 124 : result.exitCode,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    fail('inis.run command failed', error);
  }
}

/** Live output over the exec API's server-sent events. */
async function streamCommand(instance: InisInstance, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.background) return runCommand(instance, command, options);
  const started = Date.now();
  const script = buildScript(command, options);
  let stdout = '';
  let stderr = '';
  try {
    // execStream has no HTTP timeout of its own (plain fetch), so unlike runCommand it needs no longer-lived handle.
    for await (const event of instance.session.execStream(script, {
      ...(options.timeout !== undefined && { timeoutMs: options.timeout }),
    })) {
      if (event.stream === 'stdout') {
        stdout += event.data;
        options.onStdout?.(event.data);
      } else if (event.stream === 'stderr') {
        stderr += event.data;
        options.onStderr?.(event.data);
      } else if (event.stream === 'exit') {
        const exitCode = event.timedOut ? 124 : event.exitCode ?? 0;
        return { stdout, stderr, exitCode, durationMs: Date.now() - started };
      } else if (event.stream === 'error') {
        throw new Error(event.data);
      }
    }
  } catch (error) {
    fail('inis.run command failed', error);
  }
  throw new Error('inis.run command stream ended without an exit status');
}

function volumeId(volume: string | Volume): string {
  const id = typeof volume === 'string' ? volume : volume.id ?? volume.name;
  if (!id) throw new Error('An inis.run volume is addressed by its id (vol_...).');
  return id;
}

/** Native create options from ComputeSDK's. */
export function createOptionsOf(config: InisConfig, options: CreateInstanceOptions = {}): CreateSessionOptions {
  const { timeout, envs, name, metadata, templateId, image, volumes } = options;
  const native: Record<string, unknown> = { ...options };
  // Handled here, handled by the framework, or not applicable to a session.
  for (const key of PORTABLE_OPTIONS) delete native[key];
  // ComputeSDK's egress router (`{ injectorUrl, ... }`) is set up by the framework after create;
  // only inis.run's own policy (`{ mode, allow }`) goes to the session.
  const egress = native.egress;
  if (egress !== undefined && (typeof egress !== 'object' || Array.isArray(egress) || 'injectorUrl' in (egress as object))) {
    delete native.egress;
  }

  if (image !== undefined) {
    throw new Error('inis.run boots templates, not images: import the image with template.create({ name, image }) and pass its name as templateId.');
  }

  const out: CreateSessionOptions = { ...(native as CreateSessionOptions) };
  const prefix = config.namePrefix ?? env('INIS_NAME_PREFIX');
  const sessionName = name ?? (prefix ? `${prefix}${suffix()}` : undefined);
  if (sessionName) out.name = sessionName;

  if (metadata && typeof metadata === 'object') {
    const labels: Record<string, string> = { ...(out.labels ?? {}) };
    for (const [k, v] of Object.entries(metadata)) labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
    if (Object.keys(labels).length > 0) out.labels = labels;
  }
  if (envs && Object.keys(envs).length > 0) out.env = { ...(out.env ?? {}), ...envs };

  const template = templateId ?? out.template ?? config.template;
  if (template) out.template = template;

  // ComputeSDK's `timeout` is the instance's lifetime.
  if (timeout !== undefined && out.maxLifetimeMs === undefined) out.maxLifetimeMs = timeout;

  if (volumes && volumes.length > 0) {
    const [mount, ...rest] = volumes as VolumeMount[];
    if (rest.length > 0 || mount.mountPath !== '/workspace' || mount.readOnly) {
      throw new Error('An inis.run session takes one volume, as its read-write /workspace.');
    }
    out.volumeId = volumeId(mount.volume);
  }
  return out;
}

/** Longest wait for a session created from a checkpoint to come up. */
const READY_TIMEOUT_MS = 5 * 60 * 1000;

/** Polls a new session until it leaves `creating`; throws unless it is usable. */
export async function waitUntilReady(session: Session, timeoutMs = READY_TIMEOUT_MS): Promise<SessionInfo> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const info = await session.get();
    if (info.state === 'live' || info.state === 'paused') return info;
    if (info.state !== 'creating') throw new Error(`session ${session.sessionId} is ${info.state}`);
    if (Date.now() >= deadline) throw new Error(`session ${session.sessionId} did not become ready in time`);
    await new Promise((resolve) => setTimeout(resolve, [25, 50, 100, 200][Math.min(attempt, 3)]));
  }
}

function wrap(client: Client, session: Session, info?: SessionInfo) {
  return { instance: { session, client, info } as InisInstance, instanceId: session.sessionId };
}

function snapshotOf(checkpoint: CheckpointInfo): InisSnapshot {
  return {
    id: checkpoint.checkpointId,
    provider: 'inis',
    createdAt: checkpoint.createdAt ? new Date(checkpoint.createdAt) : new Date(),
    metadata: {
      name: checkpoint.name,
      sourceInstanceId: checkpoint.parentSessionId,
      sizeBytes: checkpoint.sizeBytes,
      labels: checkpoint.labels,
    },
  };
}

function templateOf(template: TemplateInfo): InisTemplate {
  return {
    id: template.name,
    name: template.name,
    kind: template.kind,
    status: template.status,
    description: template.description,
    sourceImage: template.sourceImage,
    createdAt: template.createdAt ? new Date(template.createdAt) : undefined,
  };
}

/** Labels from string-valued metadata. */
function labelsOf(metadata?: Record<string, unknown>): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
  return Object.keys(labels).length > 0 ? labels : undefined;
}

/** The inis.run provider, with its own template options (`instanceId`, `image`). */
export interface InisProvider extends Provider<InisInstance, InisTemplate, InisSnapshot> {
  snapshot: ProviderSnapshotManager<InisSnapshot>;
  template: ProviderTemplateManager<InisTemplate, InisTemplateOptions>;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
}

const createInisProvider = defineProvider<InisInstance, InisConfig, InisTemplate, InisSnapshot>({
  name: 'inis',
  // inis.run runs in the EU only; it has no US placement.
  regions: {
    support: () => ({ placement: 'fixed', regions: {}, reason: 'inis.run sessions run in the EU; none runs in the US.' }),
    nativeOptions: () => ({}),
  },
  sizes: (_config, profile, options) => {
    const native = options as Record<string, unknown> | undefined;
    if (native?.size !== undefined || native?.vcpus !== undefined || native?.memMb !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native inis.run size/vcpus/memMb');
    }
    if (native?.snapshotId !== undefined || native?.volumes !== undefined) {
      return { status: 'unsupported', reason: 'A session from a checkpoint or on a volume keeps its source\'s size.' };
    }
    const size = SIZES[profile.sizeClass];
    if (!size) return { status: 'unsupported', reason: 'inis.run sessions top out at 8 vCPU / 16 GiB.' };
    return { status: 'supported', nativeOptions: { vcpus: size.vcpus, memMb: size.memMb } };
  },
  methods: {
    instances: {
      create: async (config, options) => {
        const client = clientOf(config);
        const snapshotId = options?.snapshotId;
        if (snapshotId !== undefined) {
          if (!snapshotId.startsWith(CHECKPOINT_PREFIX)) {
            throw new Error(`${snapshotId} is not an inis.run checkpoint id (${CHECKPOINT_PREFIX}...). A saved template is passed as templateId.`);
          }
          const native = createOptionsOf(config, options);
          let session: Session;
          try {
            // Returns as soon as the session exists; readiness is checked below.
            session = await client.checkpoints.createSession(snapshotId, {
              ...(native.name && { name: native.name }),
              ...(native.labels && { labels: native.labels }),
              ...(native.maxLifetimeMs !== undefined && { maxLifetimeMs: native.maxLifetimeMs }),
              ...(native.idleTimeoutMs !== undefined && { idleTimeoutMs: native.idleTimeoutMs }),
            });
          } catch (error) {
            fail('Failed to create inis.run session', error);
          }
          try {
            return wrap(client, session, await waitUntilReady(session));
          } catch (error) {
            await session.destroy().catch(() => {});
            fail('Failed to create inis.run session', error);
          }
        }
        // The SDK waits for readiness itself. If that wait fails, replaying the
        // create with the same idempotency key returns the session it made (or
        // a new one, if the first never arrived), so nothing is left running.
        // This keeps the happy path at one request, with no extra readiness GET.
        const native = createOptionsOf(config, options);
        const createOptions = { ...native, idempotencyKey: native.idempotencyKey ?? `csdk-${randomUUID()}` };
        try {
          return wrap(client, await client.sessions.create(createOptions));
        } catch (error) {
          await client.sessions.create({ ...createOptions, wait: false })
            .then((orphan) => orphan.destroy())
            .catch(() => {});
          fail('Failed to create inis.run session', error);
        }
      },

      getById: async (config, sessionId) => {
        const client = clientOf(config);
        try {
          const info = await client.sessions.get(sessionId);
          return isActive(info.state) ? wrap(client, client.sessions.attach(sessionId), info) : null;
        } catch (error) {
          if (statusOf(error) === 404) return null;
          fail(`Failed to get inis.run session ${sessionId}`, error);
        }
      },

      list: async (config) => {
        const client = clientOf(config);
        const out: { instance: InisInstance; instanceId: string }[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.sessions.list({ cursor, limit: 100 });
          for (const info of page.sessions) {
            if (isActive(info.state)) out.push(wrap(client, client.sessions.attach(info.sessionId), info));
          }
          cursor = page.nextCursor;
        } while (cursor);
        return out;
      },

      destroy: async (config, sessionId) => {
        const client = clientOf(config);
        try {
          await client.sessions.attach(sessionId).destroy();
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to destroy inis.run session ${sessionId}`, error);
        }
      },

      runCommand,
      streamCommand,

      getInfo: async (instance): Promise<InstanceInfo> => {
        const info = await instance.session.get();
        instance.info = info;
        const status: InstanceInfo['status'] =
          info.state === 'live' || info.state === 'creating' ? 'running'
            : info.state === 'paused' ? 'stopped'
              : 'error';
        return {
          id: instance.session.sessionId,
          provider: 'inis',
          status,
          createdAt: info.createdAt ? new Date(info.createdAt) : new Date(0),
          // The lifetime set at create; 0 when there is none (it runs until destroyed).
          timeout: info.maxLifetimeMs && info.maxLifetimeMs > 0 ? info.maxLifetimeMs : 0,
          metadata: {
            state: info.state,
            name: info.name,
            template: info.template,
            size: info.size,
            vcpus: info.vcpus,
            memMb: info.memMb,
            volumeId: info.volumeId,
            labels: info.labels,
          },
        };
      },

      getUrl: async (instance, options) => {
        try {
          // `public: false` asks for a URL that needs the session's ingress token.
          const exposed = await instance.session.expose(options.port, options.public === false ? 'token' : 'public');
          const url = new URL(exposed.previewUrl);
          if (options.protocol) url.protocol = `${options.protocol.replace(/:$/, '')}:`;
          return url.toString().replace(/\/$/, '');
        } catch (error) {
          fail(`Failed to expose port ${options.port}`, error);
        }
      },

      // Pause snapshots the whole VM, memory included; resume restores it.
      pause: async (instance) => {
        await instance.session.pause();
      },
      resume: async (instance) => {
        await instance.session.resume();
      },
      pauseCapabilities: { memory: true },

      // No lifetime cap unless asked for one, at most 24 hours.
      lifetime: { maxMs: MAX_LIFETIME_MS },

      filesystem: {
        readFile: async (instance, path, run) => {
          if (!inWorkspace(path)) return new ShellFileSystem((c, o) => run(instance, c, o)).readFile(path);
          try {
            return await instance.session.readFile(path);
          } catch (error) {
            throw new Error(`File not found or cannot be read: ${path} (${message(error)})`);
          }
        },
        writeFile: async (instance, path, content, run) => {
          if (!inWorkspace(path)) return new ShellFileSystem((c, o) => run(instance, c, o)).writeFile(path, content);
          await instance.session.writeFile(path, content);
        },
        mkdir: async (instance, path, run) => {
          if (!inWorkspace(path)) return new ShellFileSystem((c, o) => run(instance, c, o)).mkdir(path);
          await instance.session.mkdir(path);
        },
        readdir: async (instance, path, run): Promise<FileEntry[]> => {
          return new ShellFileSystem((c, o) => run(instance, c, o)).readdir(path);
        },
        exists: async (instance, path, run) => {
          return new ShellFileSystem((c, o) => run(instance, c, o)).exists(path);
        },
        remove: async (instance, path, run) => {
          if (!inWorkspace(path)) return new ShellFileSystem((c, o) => run(instance, c, o)).remove(path);
          try {
            await instance.session.remove(path, { recursive: true });
          } catch (error) {
            if (statusOf(error) !== 404) throw error;
          }
        },
      },

      getInstance: (instance) => instance,
    },

    // Checkpoints: memory and disk, taken while the session keeps running.
    // One checkpoint starts any number of sessions, and outlives its source.
    snapshot: {
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true },
      create: async (config, instanceId, options?: CreateSnapshotOptions) => {
        const client = clientOf(config);
        try {
          const checkpoint = await client.sessions.attach(instanceId).checkpoint({
            ...(options?.name && { name: options.name }),
            ...(labelsOf(options?.metadata) && { labels: labelsOf(options?.metadata) }),
          });
          return snapshotOf(checkpoint);
        } catch (error) {
          fail(`Failed to checkpoint inis.run session ${instanceId}`, error);
        }
      },
      list: async (config, options?: ListSnapshotsOptions) => {
        const instanceId = options?.instanceId ?? options?.sandboxId;
        if (!instanceId) {
          throw new Error('inis.run lists checkpoints per session: pass { instanceId }.');
        }
        const client = clientOf(config);
        const checkpoints = (await client.sessions.attach(instanceId).checkpoints()).map(snapshotOf);
        return options?.limit !== undefined ? checkpoints.slice(0, options.limit) : checkpoints;
      },
      delete: async (config, snapshotId) => {
        const client = clientOf(config);
        try {
          await client.checkpoints.delete(snapshotId);
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to delete inis.run checkpoint ${snapshotId}`, error);
        }
      },
    },

    template: {
      create: async (config, options: InisTemplateOptions) => {
        const client = clientOf(config);
        if ((options.instanceId === undefined) === (options.image === undefined)) {
          throw new Error('Pass instanceId (save a session as a template) or image (import an OCI image), not both or neither.');
        }
        try {
          const template = options.instanceId !== undefined
            ? await client.sessions.attach(options.instanceId).saveAsTemplate(options.name, {
              ...(options.description && { description: options.description }),
            })
            : await client.templates.import(options.image!, options.name);
          return templateOf(template);
        } catch (error) {
          fail(`Failed to create inis.run template ${options.name}`, error);
        }
      },
      list: async (config, options) => {
        const templates = (await clientOf(config).templates.list()).map(templateOf);
        return options?.limit !== undefined ? templates.slice(0, options.limit) : templates;
      },
      delete: async (config, templateId) => {
        try {
          await clientOf(config).templates.delete(templateId);
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to delete inis.run template ${templateId}`, error);
        }
      },
    },
  },
});

export function inis(config: InisConfig = {}): InisProvider {
  return createInisProvider(config) as InisProvider;
}
