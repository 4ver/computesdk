/**
 * Request mapping against a local HTTP server: no API key is used and no VM boots.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inis } from '../index';
import { buildScript } from '../internal';

interface Call { method: string; path: string; body?: Record<string, unknown> & { command?: string[]; name?: string; timeout_ms?: number }; auth?: string; idempotencyKey?: string }

let calls: Call[];
/** `raw` is sent as-is (for server-sent events); `delayMs` holds the answer back; `hold` never ends the response. */
interface Reply { status: number; body?: unknown; raw?: string; contentType?: string; delayMs?: number; hold?: boolean }
/** Responses sent with `hold`, and whether the client has closed each one. */
let held: { closed: boolean }[] = [];
let responder: (c: Call) => Reply;
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const c: Call = { method: req.method ?? 'GET', path: req.url ?? '', body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization, idempotencyKey: req.headers['idempotency-key'] as string | undefined };
    calls.push(c);
    const r = responder(c);
    if (r.delayMs) await new Promise((resolve) => setTimeout(resolve, r.delayMs));
    res.writeHead(r.status, { 'content-type': r.contentType ?? 'application/json' });
    if (r.hold) {
      const entry = { closed: false };
      held.push(entry);
      res.on('close', () => { entry.closed = true; });
      res.write(r.raw ?? '');
      return;
    }
    res.end(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => { calls = []; held = []; });
afterEach(() => { vi.useRealTimers(); });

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

  it('sets no lifetime unless the caller asks for one of up to 24 hours', async () => {
    sessionThenExec();
    await provider().sandbox.create();
    await provider().sandbox.create({ timeout: 24 * 3600_000 + 1 });
    await provider().sandbox.create({ timeout: 24 * 3600_000 });
    expect(calls.map((c) => c.body!.max_lifetime_ms)).toEqual([undefined, undefined, 24 * 3600_000]);
  });

  it('declares no default or maximum lifetime', () => {
    expect(provider().sandbox.lifetime).toEqual({ extendable: false });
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

  it('starts a session from a checkpoint, forwarding name, labels and lifetime', async () => {
    responder = (c) => c.path === '/v1/checkpoints/ckpt_1/sessions'
      ? { status: 200, body: { session_id: 's_2', state: 'creating' } }
      : c.path === '/v1/sessions/s_2' ? { status: 200, body: { session_id: 's_2', state: 'live' } } : { status: 404, body: {} };
    const sb = await provider().sandbox.create({ snapshotId: 'ckpt_1', name: 'copy', metadata: { team: 'x' }, timeout: 600_000 });
    expect(sb.instanceId).toBe('s_2');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    expect(calls[0].body).toEqual({ name: 'copy', labels: { team: 'x' }, max_lifetime_ms: 600_000 });
  });

  it('does not replay a create the API refused with a 4xx', async () => {
    responder = () => ({ status: 400, body: { error: 'bad template', code: 'invalid_request' } });
    await expect(provider().sandbox.create({ templateId: 'nope' })).rejects.toThrow(/bad template/);
    expect(calls).toHaveLength(1);
  });

  it('replays a create that hit a 5xx, to find and destroy what it may have made', async () => {
    let posts = 0;
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') {
        posts += 1;
        return posts === 1 ? { status: 502, body: { error: 'bad gateway' } } : { status: 200, body: { session_id: 's_orphan', state: 'creating' } };
      }
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create()).rejects.toThrow(/Failed to create/);
    expect(posts).toBe(2);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_orphan')).toBe(true);
  });

  it('sends inis.run egress policy from the config', async () => {
    sessionThenExec();
    await provider({ egressPolicy: { mode: 'deny', allow: ['api.openai.com'] } }).sandbox.create();
    expect(calls[0].body).toMatchObject({ egress: { mode: 'deny', allow: ['api.openai.com'] } });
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
    expect(exec.body!.command).toEqual(['bash', '-lc', `cd '/tmp' && { export GREETING='it'\\''s'; pwd\n}`]);
    expect(exec.body!.cwd).toBeUndefined();
  });

  it('reports the lifetime set at create', async () => {
    responder = (c) => c.method === 'POST' ? { status: 200, body: live } : { status: 200, body: { ...live, max_lifetime_ms: 600_000 } };
    const sb = await provider().sandbox.create({ timeout: 600_000 });
    expect((await sb.getInfo()).timeout).toBe(600_000);
  });

  it('sends the platform default timeout and holds the request open past it', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: { stdout: 'slow\n', stderr: '', exit_code: 0 }, delayMs: 400 };
      return { status: 200, body: live };
    };
    // A request timeout shorter than the command: the exec request must still wait for it.
    const sb = await provider({ requestTimeoutMs: 150 }).sandbox.create();
    expect(await sb.runCommand('sleep 0.3; echo slow')).toMatchObject({ stdout: 'slow\n', exitCode: 0 });
    expect(calls.find((c) => c.path.endsWith('/exec'))!.body!.timeout_ms).toBe(30_000);
  });

  it('treats a command timeout of 0 or less as the default', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    await sb.runCommand('x', { timeout: 0 });
    await sb.runCommand('x', { timeout: -5 });
    expect(calls.filter((c) => c.path.endsWith('/exec')).map((c) => c.body!.timeout_ms)).toEqual([30_000, 30_000]);
  });

  it('treats a non-finite timeout as the default and caps a long one at 1 hour', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    await sb.runCommand('x', { timeout: Infinity });
    await sb.runCommand('x', { timeout: 7_200_000 });
    expect(calls.filter((c) => c.path.endsWith('/exec')).map((c) => c.body!.timeout_ms)).toEqual([30_000, 3_600_000]);
  });

  it('uses commandTimeoutMs from the config for commands without a timeout', async () => {
    sessionThenExec();
    const sb = await provider({ commandTimeoutMs: 120_000 }).sandbox.create();
    await sb.runCommand('x');
    await sb.runCommand('x', { timeout: 5000 });
    expect(calls.filter((c) => c.path.endsWith('/exec')).map((c) => c.body!.timeout_ms)).toEqual([120_000, 5000]);
  });

  it('refuses a commandTimeoutMs outside 1ms to 1 hour before creating anything', async () => {
    sessionThenExec();
    await expect(provider({ commandTimeoutMs: 0 }).sandbox.create()).rejects.toThrow(/commandTimeoutMs/);
    await expect(provider({ commandTimeoutMs: 3_600_001 }).sandbox.create()).rejects.toThrow(/commandTimeoutMs/);
    expect(calls).toHaveLength(0);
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

/** A server-sent event stream as the exec API sends it: output base64-encoded, exit as JSON. */
function sse(events: [string, string][]): string {
  return events.map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`).join('');
}
const b64 = (text: string) => Buffer.from(text).toString('base64');

function sessionThenStream(raw: string) {
  responder = (c) => {
    if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
    if (c.path === '/v1/sessions/s_1/exec?stream=true') return { status: 200, raw, contentType: 'text/event-stream' };
    return { status: 200, body: live };
  };
}

describe('streamCommand', () => {
  it('streams stdout and stderr and reports the exit code', async () => {
    sessionThenStream(sse([['stdout', b64('one\n')], ['stderr', b64('warn\n')], ['stdout', b64('two\n')], ['exit', '{"exit_code":3}']]));
    const sb = await provider().sandbox.create();
    const out: string[] = [];
    const err: string[] = [];
    const result = await sb.runCommand('x', { onStdout: (d) => out.push(d), onStderr: (d) => err.push(d) });
    expect(result).toMatchObject({ stdout: 'one\ntwo\n', stderr: 'warn\n', exitCode: 3 });
    expect(out).toEqual(['one\n', 'two\n']);
    expect(err).toEqual(['warn\n']);
    expect(calls.find((c) => c.path.includes('/exec'))!.body!.timeout_ms).toBe(30_000);
  });

  it('reports an exit with no exit code as a failure', async () => {
    sessionThenStream(sse([['stdout', b64('partial')], ['exit', '{}']]));
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('x', { onStdout: () => {} })).exitCode).toBe(-1);
  });

  it('gives up on a stream that never exits, and closes its request', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec?stream=true') {
        return { status: 200, raw: sse([['stdout', b64('started\n')]]), contentType: 'text/event-stream', hold: true };
      }
      return { status: 200, body: live };
    };
    const sb = await provider().sandbox.create();
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const out: string[] = [];
    const result = sb.runCommand('sleep infinity', { timeout: 1000, onStdout: (d) => out.push(d) });
    const settled = result.then(() => 'resolved', (e: Error) => e.message);
    // Let real I/O through; fake time moves 1ms a step, so undici's own timers still run.
    for (let i = 0; i < 300 && out.length === 0; i++) {
      await new Promise((r) => realSetTimeout(r, 10));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(out).toEqual(['started\n']);
    await vi.advanceTimersByTimeAsync(1000 + 30_000);
    vi.useRealTimers();
    expect(await settled).toMatch(/no exit status 31000ms/);
    await vi.waitFor(() => expect(held[0]?.closed).toBe(true), { timeout: 2000 });
  });

  it('treats a timeout of 0 or less as the default', async () => {
    sessionThenStream(sse([['exit', '{"exit_code":0}']]));
    const sb = await provider().sandbox.create();
    await sb.runCommand('x', { onStdout: () => {}, timeout: -1 });
    expect(calls.find((c) => c.path.includes('/exec'))!.body!.timeout_ms).toBe(30_000);
  });

  it('reports a timed-out stream as exit code 124', async () => {
    sessionThenStream(sse([['exit', '{"exit_code":-1,"timed_out":true}']]));
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('x', { onStdout: () => {}, timeout: 100 })).exitCode).toBe(124);
  });
});

describe('getUrl', () => {
  function exposing(previewUrl: string, ingressToken?: string) {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/expose') {
        return { status: 200, body: { session_id: 's_1', port: c.body!.port, preview_url: previewUrl, ingress_token: ingressToken } };
      }
      return { status: 200, body: live };
    };
  }

  it('exposes a public port by default', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000 })).toBe('https://3000-s_1.ams1.sb.inis.run');
    expect(calls.find((c) => c.path.endsWith('/expose'))!.body).toEqual({ port: 3000, visibility: 'public' });
  });

  it('puts the ingress token in a private URL', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/', 'tok_abc');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000, public: false })).toBe('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc');
    expect(calls.find((c) => c.path.endsWith('/expose'))!.body).toEqual({ port: 3000, visibility: 'token' });
  });

  it('keeps a private URL that already carries the token', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc', 'tok_abc');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000, public: false })).toBe('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc');
  });
});

describe('filesystem', () => {
  function files(read: Reply) {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path.startsWith('/v1/sessions/s_1/files')) return c.method === 'GET' ? read : { status: 204 };
      if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: { stdout: 'from shell', stderr: '', exit_code: 0 } };
      return { status: 200, body: live };
    };
  }

  it('uses the file API under /workspace and the shell elsewhere', async () => {
    files({ status: 200, body: { content: 'hi' } });
    const sb = await provider().sandbox.create();
    expect(await sb.filesystem.readFile('/workspace/a.txt')).toBe('hi');
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: '/v1/sessions/s_1/files?path=%2Fworkspace%2Fa.txt&op=read' });
    await sb.filesystem.writeFile('notes.txt', 'x');
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: '/v1/sessions/s_1/files', body: { path: 'notes.txt', content: 'x' } });
    calls = [];
    await sb.filesystem.readFile('/etc/hostname');
    expect(calls.some((c) => c.path.includes('/files'))).toBe(false);
    const exec = calls.find((c) => c.path.endsWith('/exec'))!;
    expect(exec.body!.command![2]).toContain('/etc/hostname');
  });

  it('reports a 404 as file not found', async () => {
    files({ status: 404, body: { error: 'no such file', code: 'not_found' } });
    const sb = await provider().sandbox.create();
    await expect(sb.filesystem.readFile('/workspace/missing')).rejects.toThrow(/^File not found: \/workspace\/missing/);
  });

  it('does not call other read errors file not found', async () => {
    files({ status: 500, body: { error: 'disk on fire' } });
    const sb = await provider().sandbox.create();
    const error = await sb.filesystem.readFile('/workspace/a.txt').catch((e: Error) => e);
    expect(String(error)).toMatch(/Failed to read \/workspace\/a\.txt: 500: disk on fire/);
    expect(String(error)).not.toMatch(/not found/i);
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
    const snap = await provider().snapshot.create('s_1', { name: 'clean', metadata: { team: 'x' } });
    expect(snap).toMatchObject({ id: 'ckpt_9', provider: 'inis', metadata: { sourceInstanceId: 's_1' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/checkpoints' });
    expect(calls[0].body).toEqual({ name: 'clean', labels: { team: 'x' } });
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
