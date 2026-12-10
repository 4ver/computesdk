---
description: >-
  Set up the inis.run provider for ComputeSDK. Isolated Linux VMs in the EU that
  start in under a second.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# inis.run

[inis.run](https://inis.run) provider for ComputeSDK. Run untrusted or AI-generated code in isolated Linux VMs hosted in the EU. Sessions start in under a second, with persistent sessions when you need them.

The default `base` template is Debian 13 with Node.js and Python. Commands run in `/workspace` as the `sandbox` user (with sudo).

## Installation & Setup

```bash
npm install @computesdk/inis
```

Create an API key at [app.inis.run](https://app.inis.run) and add it to a `.env` file:

```bash
INIS_API_KEY=your_inis_api_key
```

## Usage

```typescript
import { inis } from '@computesdk/inis';

const compute = inis({ apiKey: process.env.INIS_API_KEY });

// Create a session
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/workspace/hello.py', 'print("Hello from inis.run!")');
console.log((await sandbox.runCommand('python3 hello.py')).stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface InisConfig {
  /** API key - if not provided, will use the INIS_API_KEY env var */
  apiKey?: string;
  /** API base URL (INIS_BASE_URL; default https://api.inis.run) */
  baseUrl?: string;
  /** Template booted when create() names none (default: base) */
  template?: string;
  /** Prefix for generated session names, for a key that requires one (INIS_NAME_PREFIX) */
  namePrefix?: string;
  /** HTTP timeout for each API request, in ms (default 120000) */
  requestTimeoutMs?: number;
}
```

`create()` accepts `templateId` (an official template like `python-3.13` or `node-24`, or your own), `snapshotId`, `envs`, `name`, `metadata` (stored as labels), `timeout` (up to 24 hours), and `volumes` (one volume mounted as `/workspace`). Set size with `sizeClass`, or pass native `vcpus` and `memMb`. Other `@inis-run/sdk` options (`idleTimeoutMs`, `egress`, `diskGb`) pass through.

## Standard sizes

Without a size, a session uses the account default (1 vCPU / 2 GiB). `sizeClass` maps to exact VM sizes:

| `sizeClass` | Shape |
| --- | --- |
| `xs` | 1 vCPU / 1024 MiB |
| `sm` | 1 vCPU / 2048 MiB |
| `md` | 2 vCPU / 4096 MiB |
| `lg` | 4 vCPU / 8192 MiB |
| `xl` | 8 vCPU / 16384 MiB |

`2xl` and `3xl` are unsupported. Sessions started from a checkpoint keep the source size, so `sizeClass` cannot be combined with `snapshotId`.

## Commands, files and ports

- **Commands** - `runCommand` runs in a bash login shell and supports `cwd`, `env`, `timeout`, and `background`. Timed-out commands exit with code 124.
- **Streaming** - `onStdout` and `onStderr` stream output directly from inis.run's exec API.
- **Processes** - `startProcess` uses ComputeSDK's shell process runtime.
- **Filesystem** - Files under `/workspace` use inis.run's file API. Other paths and directory listings run over the shell.
- **Ports** - `getUrl({ port })` returns a public `https://<port>-<id>.<region>.inis.run` URL. Pass `public: false` for a URL gated by the session's ingress token.
- **Pause and resume** - `pause()` preserves memory and running processes; `resume()` picks up where they left off. Paused sessions also wake on the next command.
- **Snapshots** - `snapshot.create(id)` checkpoints memory and disk without stopping the session. `create({ snapshotId })` boots a new session from that checkpoint with processes still running. One checkpoint can start multiple sessions and stays around until `snapshot.delete(id)`.
- **Templates** - `template.create({ name, instanceId })` saves a session as a template; `template.create({ name, image })` imports a public OCI image (queued until `status` is `ready`). Boot from it with `create({ templateId })`, list yours and official ones with `template.list()`, and remove yours with `template.delete(id)`.

```typescript
// Set one session up, keep it as a template, and start others from it
await sandbox.runCommand('sudo npm install -g typescript');
const template = await compute.template.create({ name: 'node-tools', instanceId: sandbox.instanceId });
const worker = await compute.instances.create({ templateId: template.id });

// Or checkpoint a running session and start copies of it
const snapshot = await compute.snapshot.create(worker.instanceId);
const copy = await compute.instances.create({ snapshotId: snapshot.id });
```

## Limitations

- **Command timeout** - Commands time out after 30 seconds by default. Pass `timeout` (up to 1 hour) for longer runs.
- **Lifetime** - Sessions run until destroyed, or up to 24 hours when `timeout` is set on `create()`. A session kept awake for 24 hours does a brief pause/resume cycle (a few seconds).
- **Concurrency** - Accounts default to 10 live sessions at once. Exceeding the cap fails with `account_concurrency_exceeded`.
- **Sized sessions** - Sessions created with `sizeClass` (or `vcpus`/`memMb`) share an awake resource cap (default 8 vCPU / 16 GiB on a funded account).
- **Snapshots** - `snapshot.list` requires `{ instanceId }`, because inis.run lists checkpoints per session.
- **Volumes** - A volume replaces `/workspace` rather than mounting at an arbitrary path. Create volumes via `@inis-run/sdk` (`client.volumes.create`); this provider has no `volume` namespace.
- **Images** - `create({ image })` is not supported. Import the image as a template first.
- **Region** - Sessions run in the EU. Because `regionClass` targets US regions, passing `regionMode: 'only'` fails at create time.

## Billing

Awake time is billed by vCPU and memory. A paused session pays for storage only. See [pricing](https://inis.run/pricing).
