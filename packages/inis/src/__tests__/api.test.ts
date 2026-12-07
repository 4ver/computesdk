/**
 * Request mapping against a local HTTP server: no API key is used and no VM boots.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildScript, inis } from '../index';

interface Call { method: string; path: string; body?: Record<string, unknown> & { command?: string[]; name?: string; timeout_ms?: number }; auth?: string; idempotencyKey?: string }

let calls: Call[];
let responder: (c: Call) => { status: number; body?: unknown };
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const c: Call = { method: req.method ?? 'GET', path: req.url ?? '', body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization, idempotencyKey: req.headers['idempotency-key'] as string | undefined };
    calls.push(c);
    const r = responder(c);
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.body === undefined ? '' : JSON.stringify(r.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => { calls = []; });

const live = { session_id: 's_1', state: 'live', created_at: '2026-12-01T00:00:00Z' };
const provider = (extra: Record<string, unknown> = {}) => inis({ apiKey: 'test-key', baseUrl, ...extra });

/** Answers a create and then an exec with the given result. */
function sessionThenExec(exec: Record<string, unknown> = { stdout: 'ok\n', stderr: '', exit_code: 0 }) {
  responder = (c) => {
    if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
    if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: exec };
    if (c.path.startsWith('/v1/sessions/s_1')) return { status: 200, body: live };
    return { status: 404, body: { error: 'not_found' } };
  };
}

describe('create', () => {
  it('sends nothing but what was asked for, with bearer auth', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    expect(sb.instanceId).toBe('s_1');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions', body: {}, auth: 'Bearer test-key' });
    expect(calls).toHaveLength(1);
  });

  it('maps template, env, metadata, lifetime and name prefix', async () => {
    sessionThenExec();
    await provider({ namePrefix: 'bench-' }).sandbox.create({
      templateId: 'python-3.13', envs: { A: '1' }, metadata: { team: 'x', n: 2 }, timeout: 600_000,
    });
    const body = calls[0].body!;
    expect(body).toMatchObject({ template: 'python-3.13', env: { A: '1' }, labels: { team: 'x', n: '2' }, max_lifetime_ms: 600_000 });
    expect(String(body.name)).toMatch(/^bench-/);
  });

  it('maps a standard size class to exact vCPU and memory', async () => {
    sessionThenExec();
    await provider().sandbox.create({ sizeClass: 'xl' });
    expect(calls[0].body).toMatchObject({ vcpus: 8, mem_mb: 16384 });
    expect(calls[0].body!.size).toBeUndefined();
  });

  it('mounts one volume as /workspace and refuses anything else', async () => {
    sessionThenExec();
    await provider().sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/workspace' }] });
    expect(calls[0].body).toMatchObject({ volume_id: 'vol_1' });
    await expect(provider().sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/data' }] })).rejects.toThrow(/\/workspace/);
  });

  it('refuses an image', async () => {
    sessionThenExec();
    await expect(provider().sandbox.create({ image: 'node:22' })).rejects.toThrow(/template\.create/);
    expect(calls).toHaveLength(0);
  });

  it('starts a session from a checkpoint', async () => {
    responder = (c) => c.path === '/v1/checkpoints/ckpt_1/sessions'
      ? { status: 200, body: { session_id: 's_2', state: 'creating' } }
      : c.path === '/v1/sessions/s_2' ? { status: 200, body: { session_id: 's_2', state: 'live' } } : { status: 404, body: {} };
    const sb = await provider().sandbox.create({ snapshotId: 'ckpt_1' });
    expect(sb.instanceId).toBe('s_2');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });

  it('destroys a session that fails while starting', async () => {
    const keys: (string | undefined)[] = [];
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') {
        keys.push(c.idempotencyKey);
        return { status: 200, body: { session_id: 's_bad', state: 'creating' } };
      }
      if (c.method === 'GET' && c.path.startsWith('/v1/sessions/s_bad')) return { status: 200, body: { session_id: 's_bad', state: 'failed' } };
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create()).rejects.toThrow(/Failed to create/);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_bad')).toBe(true);
    // The replay that finds the session reuses the first create's key.
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('destroys a session from a checkpoint that fails while starting', async () => {
    responder = (c) => {
      if (c.path === '/v1/checkpoints/ckpt_1/sessions') return { status: 200, body: { session_id: 's_bad', state: 'creating' } };
      if (c.method === 'GET' && c.path === '/v1/sessions/s_bad') return { status: 200, body: { session_id: 's_bad', state: 'failed' } };
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create({ snapshotId: 'ckpt_1' })).rejects.toThrow(/failed/);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_bad')).toBe(true);
  });

  it('explains a missing key', async () => {
    const saved = process.env.INIS_API_KEY;
    delete process.env.INIS_API_KEY;
    try {
      await expect(inis({ baseUrl }).sandbox.create()).rejects.toThrow(/INIS_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.INIS_API_KEY = saved;
    }
  });
});

describe('runCommand', () => {
  it('puts env and cwd in the script, since exec only takes a cwd under /workspace', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    const result = await sb.runCommand('pwd', { cwd: '/tmp', env: { GREETING: "it's" } });
    expect(result).toMatchObject({ stdout: 'ok\n', exitCode: 0 });
    const exec = calls.find((c) => c.path.endsWith('/exec'))!;
    expect(exec.body!.command).toEqual(['bash', '-lc', buildScript('pwd', { cwd: '/tmp', env: { GREETING: "it's" } })]);
    expect(exec.body!.cwd).toBeUndefined();
  });

  it('reports the lifetime set at create', async () => {
    responder = (c) => c.method === 'POST' ? { status: 200, body: live } : { status: 200, body: { ...live, max_lifetime_ms: 600_000 } };
    const sb = await provider().sandbox.create({ timeout: 600_000 });
    expect((await sb.getInfo()).timeout).toBe(600_000);
  });

  it('reports a timed-out command as exit code 124', async () => {
    sessionThenExec({ stdout: '', stderr: '', exit_code: -1, timed_out: true });
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('sleep 5', { timeout: 100 })).exitCode).toBe(124);
    expect(calls.find((c) => c.path.endsWith('/exec'))!.body!.timeout_ms).toBe(100);
  });

  it('decodes base64 output', async () => {
    sessionThenExec({ stdout: Buffer.from('héllo').toString('base64'), stdout_encoding: 'base64', stderr: '', exit_code: 3 });
    const sb = await provider().sandbox.create();
    expect(await sb.runCommand('x')).toMatchObject({ stdout: 'héllo', exitCode: 3 });
  });
});

describe('buildScript', () => {
  it('quotes values and refuses bad names', () => {
    expect(buildScript('echo $A', { env: { A: "a'b" } })).toBe(`export A='a'\\''b'; echo $A`);
    expect(buildScript('ls', { cwd: '/my dir' })).toBe(`cd '/my dir' && { ls\n}`);
    expect(buildScript('sleep 1', { background: true })).toBe(`nohup bash -c 'sleep 1' > /dev/null 2>&1 &`);
    expect(() => buildScript('x', { env: { 'A;rm': '1' } })).toThrow(/Invalid environment variable name/);
  });
});

describe('getById and destroy', () => {
  it('treats a missing or ended session as gone', async () => {
    responder = (c) => c.path === '/v1/sessions/s_gone' ? { status: 404, body: { error: 'not_found' } } : { status: 200, body: { session_id: 's_end', state: 'destroyed' } };
    expect(await provider().sandbox.getById('s_gone')).toBeNull();
    expect(await provider().sandbox.getById('s_end')).toBeNull();
  });

  it('ignores a 404 on destroy', async () => {
    responder = () => ({ status: 404, body: { error: 'not_found' } });
    await expect(provider().sandbox.destroy('s_gone')).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/v1/sessions/s_gone' });
  });
});

describe('snapshots and templates', () => {
  it('checkpoints a session', async () => {
    responder = () => ({ status: 200, body: { checkpoint_id: 'ckpt_9', parent_session_id: 's_1', size_bytes: 10, created_at: '2026-12-01T00:00:00Z' } });
    const snap = await provider().snapshot.create('s_1', { name: 'clean' });
    expect(snap).toMatchObject({ id: 'ckpt_9', provider: 'inis', metadata: { sourceInstanceId: 's_1' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/checkpoints', body: { name: 'clean' } });
  });

  it('lists checkpoints per session only', async () => {
    await expect(provider().snapshot.list()).rejects.toThrow(/instanceId/);
  });

  it('saves a session as a template, or imports an image', async () => {
    responder = () => ({ status: 200, body: { name: 'mine', kind: 'user', status: 'ready' } });
    expect(await provider().template.create({ name: 'mine', instanceId: 's_1' })).toMatchObject({ id: 'mine', kind: 'user' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/templates', body: { name: 'mine' } });
    await provider().template.create({ name: 'img', image: 'node:22' });
    expect(calls[1].method).toBe('POST');
    expect(JSON.stringify(calls[1].body)).toContain('node:22');
    await expect(provider().template.create({ name: 'x' })).rejects.toThrow(/instanceId/);
  });
});

describe('sizes', () => {
  it('maps xs through xl exactly and refuses 2xl and 3xl', () => {
    const sizes = provider().sizes!;
    expect(sizes.resolve('xs')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 1, memMb: 1024 } });
    expect(sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 2, memMb: 4096 } });
    expect(sizes.resolve('xl')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 8, memMb: 16384 } });
    expect(sizes.resolve('2xl').status).toBe('unsupported');
    expect(sizes.resolve('md', { snapshotId: 'ckpt_1' }).status).toBe('unsupported');
    expect(() => sizes.resolve('md', { vcpus: 2 })).toThrow(/cannot combine/);
  });
});
