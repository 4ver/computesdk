/**
 * Helpers behind the inis.run provider. Not part of the package's public API;
 * the unit tests import them from here.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { Client, InisError, Session } from '@inis-run/sdk';
import type { SessionInfo } from '@inis-run/sdk';
import type { CreateInstanceOptions, RunCommandOptions, Volume, VolumeMount } from 'computesdk';

/** `@inis-run/sdk` does not export these types by name. */
export type CreateSessionOptions = NonNullable<Parameters<Client['sessions']['create']>[0]>;
export type EgressPolicy = NonNullable<CreateSessionOptions['egress']>;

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
  /**
   * inis.run's own outbound network policy for every session this provider
   * creates: `{ mode: 'deny', allow: ['api.openai.com'] }`. ComputeSDK's
   * `create({ egress })` is its egress router, which is a separate thing.
   */
  egressPolicy?: EgressPolicy;
  /** Timeout in ms for a command run without one (default 30000, at most 3600000). */
  commandTimeoutMs?: number;
  /**
   * Run commands as root through passwordless sudo (default false: they run
   * as the `sandbox` user). Needs a session that has sudo.
   */
  runAsRoot?: boolean;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** inis.run's own default for a command with no `timeout_ms`. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** Longest `max_lifetime_ms` the API accepts. */
export const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Longest `timeout_ms` the exec API accepts. */
export const MAX_COMMAND_TIMEOUT_MS = 60 * 60 * 1000;
/** Headroom over a command's own timeout, so the HTTP request outlives it. */
export const REQUEST_TIMEOUT_MARGIN_MS = 30_000;

/** The default command timeout from the config, checked against what the API accepts. */
export function commandTimeoutOf(config: InisConfig): number {
  const ms = config.commandTimeoutMs;
  if (ms === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_COMMAND_TIMEOUT_MS) {
    throw new Error(`commandTimeoutMs must be between 1 and ${MAX_COMMAND_TIMEOUT_MS} (got ${ms}).`);
  }
  return ms;
}

/** A command's timeout: its own when positive and finite (capped at 1 hour), otherwise the default, so the client and the platform agree on it. */
export function timeoutOf(timeout: number | undefined, fallback: number): number {
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) return fallback;
  return Math.min(timeout, MAX_COMMAND_TIMEOUT_MS);
}

/** One event from the exec API's server-sent event stream. */
export type ExecEvent =
  | { stream: 'stdout' | 'stderr'; data: string }
  | { stream: 'exit'; exitCode?: number; timedOut?: boolean }
  | { stream: 'error'; data: string };

/**
 * POST /v1/sessions/{id}/exec?stream=true, read as server-sent events.
 * `Session.execStream` takes no abort signal, so its request cannot be closed
 * while a read is pending; this one stops when `signal` aborts.
 */
export async function* execEvents(
  client: Client,
  sessionId: string,
  script: string,
  timeoutMs: number,
  signal: AbortSignal,
): AsyncGenerator<ExecEvent> {
  const resp = await fetch(`${client.baseUrl}/v1/sessions/${sessionId}/exec?stream=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: ['bash', '-lc', script], timeout_ms: timeoutMs }),
    signal,
  });
  if (!resp.ok || !resp.body) throw await errorOf(resp);
  const reader = resp.body.getReader();
  const lines = new TextDecoder();
  // Output arrives base64-encoded; one decoder per stream keeps a character split across chunks whole.
  const out = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let buf = '';
  let event = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += lines.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if ((event === 'stdout' || event === 'stderr') && raw) {
            const data = out[event].decode(Buffer.from(raw, 'base64'), { stream: true });
            if (data) yield { stream: event, data };
          } else if (event === 'exit') {
            for (const stream of ['stdout', 'stderr'] as const) {
              const data = out[stream].decode();
              if (data) yield { stream, data };
            }
            let parsed: { exit_code?: unknown; timed_out?: unknown } = {};
            try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* treated as no exit code */ }
            yield {
              stream: 'exit',
              exitCode: typeof parsed.exit_code === 'number' ? parsed.exit_code : undefined,
              timedOut: parsed.timed_out === true,
            };
            return;
          } else if (event === 'error') {
            yield { stream: 'error', data: raw };
            return;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** ComputeSDK create options that are not passed through as native session options. */
const PORTABLE_OPTIONS = [
  'timeout', 'envs', 'name', 'metadata', 'templateId', 'image', 'volumes', 'snapshotId', 'runtime',
  'sizeClass', 'regionClass', 'regionMode', 'signal', 'sandboxId', 'instanceId', 'namespace', 'directory', 'ephemeral',
  // ComputeSDK's egress router, set up by the framework after create. inis.run's own policy is `InisConfig.egressPolicy`.
  'egress',
];

export function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
}

export function clientOf(config: InisConfig, timeoutMs?: number): Client {
  commandTimeoutOf(config); // fail on a bad setting before anything is created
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

export function statusOf(error: unknown): number | undefined {
  return error instanceof InisError ? (error as InisError & { status?: number }).status : undefined;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fail(what: string, error: unknown): never {
  if (statusOf(error) === 401) throw new Error('inis.run authentication failed. Check your INIS_API_KEY.');
  throw new Error(`${what}: ${message(error)}`);
}

/** Single-quote a value for bash. */
export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The session's working directory, which relative paths resolve against. */
export const WORKSPACE = '/workspace';

/** An absolute, normalized path: a relative one resolves against /workspace. */
export function resolvePath(path: string): string {
  return posix.resolve(WORKSPACE, path);
}

/** The native file API serves /workspace only; other paths go through the shell. Takes a resolved path. */
export function inWorkspace(path: string): boolean {
  return path === WORKSPACE || path.startsWith(`${WORKSPACE}/`);
}

/**
 * A 400 for a path the native file API will not serve but the shell can: a
 * path through a symlink, or one that resolves outside /workspace. Any other
 * error is real and is reported, not retried.
 */
export function notServedByFileApi(error: unknown): boolean {
  return statusOf(error) === 400 && /symlinks? (are )?not allowed|must be under \/workspace/i.test(message(error));
}

/** Larger JSON writes go through the streaming endpoint (PUT .../files takes at most 8 MiB per request). */
export const JSON_WRITE_LIMIT_BYTES = 4 * 1024 * 1024;

/** The InisError for a failed response, as the SDK builds it. */
async function errorOf(resp: Response): Promise<InisError> {
  const text = await resp.text();
  let error: string | undefined;
  let code: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown };
    if (typeof body.error === 'string') error = body.error;
    if (typeof body.code === 'string') code = body.code;
  } catch { /* not JSON */ }
  return new InisError(`${resp.status}: ${error || text || `HTTP ${resp.status}`}`, { status: resp.status, code: code ?? 'error' });
}

/** Transfer time allowed for a file: the request timeout plus a second per MiB. */
function transferTimeoutMs(client: Client, bytes: number): number {
  return client.timeoutMs + Math.ceil(bytes / (1024 * 1024)) * 1000;
}

/**
 * GET /v1/sessions/{id}/files/stream: the whole file as raw bytes. Unlike
 * `op=read` it has no 4 MiB cap.
 */
export async function readFileStream(client: Client, sessionId: string, path: string): Promise<string> {
  const params = new URLSearchParams({ path });
  const resp = await fetch(`${client.baseUrl}/v1/sessions/${sessionId}/files/stream?${params}`, {
    headers: { Authorization: `Bearer ${client.token}` },
    signal: AbortSignal.timeout(transferTimeoutMs(client, 128 * 1024 * 1024)),
  });
  if (!resp.ok) throw await errorOf(resp);
  return Buffer.from(await resp.arrayBuffer()).toString('utf8');
}

/**
 * PUT /v1/sessions/{id}/files/stream: raw bytes, with no 8 MiB body cap.
 * Checks the server's byte count and sha256 against what was sent.
 */
export async function writeFileStream(client: Client, sessionId: string, path: string, content: string): Promise<void> {
  const bytes = Buffer.from(content, 'utf8');
  const params = new URLSearchParams({ path });
  const resp = await fetch(`${client.baseUrl}/v1/sessions/${sessionId}/files/stream?${params}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/octet-stream' },
    body: bytes,
    signal: AbortSignal.timeout(transferTimeoutMs(client, bytes.length)),
  });
  if (!resp.ok) throw await errorOf(resp);
  const data = (await resp.json()) as { bytes?: unknown; sha256?: unknown };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (Number(data.bytes) !== bytes.length || (data.sha256 !== undefined && data.sha256 !== sha256)) {
    throw new Error(`upload of ${path} did not arrive intact (sent ${bytes.length} bytes, server has ${String(data.bytes)})`);
  }
}

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function decode(text: string, encoding?: 'base64'): string {
  return encoding === 'base64' ? Buffer.from(text, 'base64').toString('utf8') : text;
}

/** The exec API takes no env and only a cwd under /workspace, so both go into the script. */
export function buildScript(command: string, options?: RunCommandOptions, asRoot = false): string {
  let script = command;
  const vars = Object.entries(options?.env ?? {});
  if (vars.length > 0) {
    for (const [key] of vars) {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    }
    script = `${vars.map(([k, v]) => `export ${k}=${quote(v)}`).join('; ')}; ${script}`;
  }
  if (options?.cwd) script = `cd ${quote(options.cwd)} && { ${script}\n}`;
  // sudo keeps the working directory; -H gives root its own HOME.
  if (asRoot) script = `sudo -n -H bash -lc ${quote(script)}`;
  if (options?.background) script = `nohup bash -c ${quote(script)} > /dev/null 2>&1 &`;
  return script;
}

/** Volume ids carry this prefix; inis.run volumes have no names. */
export const VOLUME_PREFIX = 'vol_';

/** A volume's id, refusing anything that is not one. */
export function volumeIdOf(volume: string | Volume): string {
  const id = typeof volume === 'string' ? volume : volume.id ?? volume.name;
  if (!id || !id.startsWith(VOLUME_PREFIX)) {
    throw new Error(`inis.run volumes are addressed by id (${VOLUME_PREFIX}...), not by name; got ${id ?? 'none'}.`);
  }
  return id;
}

/** Where a session's volume shows up: the volume is the session's /workspace disk, bind-mounted at any other path asked for. */
export interface VolumePlan {
  volumeId: string;
  /** A path other than /workspace to bind-mount /workspace at after create. */
  bindPath?: string;
}

/** The one volume a session can take, from ComputeSDK's `volumes`. */
export function volumePlanOf(volumes: CreateInstanceOptions['volumes']): VolumePlan | undefined {
  if (!volumes || volumes.length === 0) return undefined;
  const mounts = volumes as VolumeMount[];
  if (mounts.length > 1) throw new Error('An inis.run session takes one volume; got ' + mounts.length + '.');
  const [mount] = mounts;
  if (mount.readOnly) throw new Error('inis.run mounts a volume read-write only; readOnly is not supported.');
  const path = mount.mountPath ?? WORKSPACE;
  if (!posix.isAbsolute(path)) throw new Error(`Volume mountPath must be absolute; got ${path}.`);
  const normalized = posix.normalize(path).replace(/(.)\/$/, '$1');
  if (normalized !== WORKSPACE && (inWorkspace(normalized) || normalized === '/')) {
    throw new Error(`A volume is the session's ${WORKSPACE}; a second path for it cannot be inside it (${normalized}).`);
  }
  return { volumeId: volumeIdOf(mount.volume), ...(normalized !== WORKSPACE && { bindPath: normalized }) };
}

/** The script that makes the volume (the session's /workspace) visible at `path` too. */
export function bindScript(path: string): string {
  return `sudo -n mkdir -p ${quote(path)} && sudo -n mount --bind ${WORKSPACE} ${quote(path)}`;
}

/** Native create options from ComputeSDK's. */
export function createOptionsOf(config: InisConfig, options: CreateInstanceOptions = {}): CreateSessionOptions {
  const { timeout, envs, name, metadata, templateId, image, volumes } = options;
  const native: Record<string, unknown> = { ...options };
  // Handled here, handled by the framework, or not applicable to a session.
  for (const key of PORTABLE_OPTIONS) delete native[key];

  if (image !== undefined) {
    throw new Error('inis.run boots templates, not images: import the image with template.create({ name, image }) and pass its name as templateId.');
  }

  const out: CreateSessionOptions = { ...(native as CreateSessionOptions) };
  if (config.egressPolicy) out.egress = config.egressPolicy;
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

  // ComputeSDK's `timeout` is the instance's lifetime, and only the caller sets
  // it (core injects no default). A session never gets a lifetime it was not
  // asked for: one longer than inis.run's 24-hour cap (or not a positive
  // number) means none, so the session runs until destroyed.
  if (out.maxLifetimeMs === undefined && timeout !== undefined && Number.isFinite(timeout) && timeout > 0 && timeout <= MAX_LIFETIME_MS) {
    out.maxLifetimeMs = timeout;
  }

  const plan = volumePlanOf(volumes);
  if (plan) out.volumeId = plan.volumeId;
  return out;
}

/** Longest wait for a session created from a checkpoint to come up. */
const READY_TIMEOUT_MS = 5 * 60 * 1000;
/** Poll delays; the last one repeats. */
const READY_POLL_MS = [25, 50, 100, 250, 500, 1000];

/** Polls a new session until it leaves `creating`; throws unless it is usable. */
export async function waitUntilReady(session: Session, timeoutMs = READY_TIMEOUT_MS): Promise<SessionInfo> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const info = await session.get();
    if (info.state === 'live' || info.state === 'paused') return info;
    if (info.state !== 'creating') throw new Error(`session ${session.sessionId} is ${info.state}`);
    if (Date.now() >= deadline) throw new Error(`session ${session.sessionId} did not become ready in time`);
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS[Math.min(attempt, READY_POLL_MS.length - 1)]));
  }
}
