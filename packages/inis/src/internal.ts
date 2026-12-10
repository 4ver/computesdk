/**
 * Helpers behind the inis.run provider. Not part of the package's public API;
 * the unit tests import them from here.
 */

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
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** inis.run's own default for a command with no `timeout_ms`. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** Headroom over a command's own timeout, so the HTTP request outlives it. */
export const REQUEST_TIMEOUT_MARGIN_MS = 30_000;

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

/** The native file API serves /workspace only; other paths go through the shell. */
export function inWorkspace(path: string): boolean {
  return path === '/workspace' || path.startsWith('/workspace/') || !path.startsWith('/');
}

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function decode(text: string, encoding?: 'base64'): string {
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
