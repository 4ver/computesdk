---
description: >-
  inis.run provider for ComputeSDK - Firecracker microVM sandboxes in the EU
  with native command streaming, files, preview URLs, pause with memory kept,
  checkpoints and templates.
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

[inis.run](https://inis.run) provider for ComputeSDK. An inis.run session is a Firecracker microVM with its own kernel, live in under a second. The default template, `base`, is Debian 13 with Node.js and Python, and commands run as the user `sandbox`, who has sudo, in `/workspace`. Sessions pause with their memory kept, and a checkpoint starts any number of copies of a running session.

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

`create()` takes `templateId` (an official template such as `python-3.13` or `node-24`, or one of yours), `snapshotId` (a checkpoint), `envs`, `name`, `metadata` (kept as labels), `timeout` (the session's lifetime, at most 24 hours), `volumes` (one volume, as `/workspace`) and a size: `sizeClass`, or the native `vcpus` and `memMb`. Other `@inis-run/sdk` create options, such as `idleTimeoutMs`, `egress` or `diskGb`, pass through.

## Standard sizes

Without a size, a session gets the account's default (1 vCPU / 2 GiB). `sizeClass` asks for an exact shape:

| `sizeClass` | Shape |
| --- | --- |
| `xs` | 1 vCPU / 1024 MiB |
| `sm` | 1 vCPU / 2048 MiB |
| `md` | 2 vCPU / 4096 MiB |
| `lg` | 4 vCPU / 8192 MiB |
| `xl` | 8 vCPU / 16384 MiB |

`2xl` and `3xl` are unsupported. A session from a checkpoint keeps its source's size, so `sizeClass` cannot be passed with `snapshotId`.

## Commands, files and ports

- **Commands** - `runCommand` runs in a bash login shell and takes `cwd`, `env`, `timeout` and `background`. A command stopped by its timeout reports exit code 124.
- **Live output** - with `onStdout`/`onStderr`, output arrives from inis.run's streamed exec as the command writes it.
- **Processes** - `startProcess` uses ComputeSDK's shell process runtime.
- **Filesystem** - files under `/workspace` go through inis.run's file API. Other paths, and directory listings, go through the shell.
- **Ports** - `getUrl({ port })` returns a public `https://<port>-<id>.<region>.inis.run` URL. `getUrl({ port, public: false })` returns one that needs the session's ingress token.
- **Pause and resume** - `pause()` keeps memory and processes, and `resume()` continues where it was. A paused session also wakes on the next command.
- **Snapshots** - `snapshot.create(id)` takes a checkpoint, memory and disk, while the session keeps running. `create({ snapshotId })` starts a new session from it, with running processes continuing, and one checkpoint starts any number of them. A checkpoint outlives the session it came from and is kept until `snapshot.delete(id)`.
- **Templates** - `template.create({ name, instanceId })` saves a session as a template, and `template.create({ name, image })` imports a public OCI image (the build is queued; the template is ready when its `status` is `ready`). `create({ templateId })` starts a session from it. `template.list()` returns your templates and the official ones, and `template.delete(id)` deletes one of yours.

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

- **Command timeout** - a command without a `timeout` is stopped after 30 seconds. Pass `timeout` (up to 1 hour) for longer ones.
- **Lifetime** - a session runs until it is destroyed. `timeout` on create sets a lifetime of up to 24 hours. A session that stays live for 24 hours is paused and resumed once, which takes a few seconds.
- **Concurrency** - an account runs 10 live sessions at once by default. A create over the cap fails with `account_concurrency_exceeded`.
- **Sized sessions** - sessions created with `sizeClass` (or native `vcpus`/`memMb`) share an account cap on awake vCPU and memory: 8 vCPU / 16 GiB on a funded account by default.
- **Snapshots** - `snapshot.list` needs `{ instanceId }`: inis.run lists checkpoints per session.
- **Volumes** - a volume replaces `/workspace` rather than mounting elsewhere, and volumes are created through `@inis-run/sdk` (`client.volumes.create`), so the provider has no `volume` namespace.
- **Images** - `create({ image })` is refused: import the image as a template first.
- **Region** - sessions run in the EU. `regionClass` names US areas, so with `regionMode: 'only'` a create fails before it starts.

## Billing

Awake time is billed by vCPU and memory. A paused session pays for storage only. See [pricing](https://inis.run/pricing).
