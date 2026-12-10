/** Live: `runAsRoot` runs commands as root in /workspace. Skipped without INIS_API_KEY. */
import { describe, expect, it } from 'vitest';
import { inis } from '../index';

describe.skipIf(!process.env.INIS_API_KEY)('inis runAsRoot (live)', () => {
  it('runs as root, keeps the working directory, and can bind port 80', async () => {
    const sandbox = await inis({ runAsRoot: true }).sandbox.create();
    const user = await inis({}).sandbox.getById(sandbox.sandboxId);
    try {
      // The sandbox user's PATH is kept; HOME is root's.
      const userPath = (await user!.runCommand('echo $PATH')).stdout;
      expect((await sandbox.runCommand('echo $PATH')).stdout).toBe(userPath);
      expect((await sandbox.runCommand('echo $HOME')).stdout).toBe('/root\n');
      const r = await sandbox.runCommand('id -u; pwd; python3 -c "import socket; s=socket.socket(); s.bind((\'\', 80)); print(\'bound\')"');
      expect(r).toMatchObject({ exitCode: 0, stdout: '0\n/workspace\nbound\n' });
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it.each([true, false])('writes a large file over a root-owned one (runAsRoot %s)', async (runAsRoot) => {
    const sandbox = await inis({ runAsRoot }).sandbox.create();
    try {
      expect((await sandbox.runCommand('sudo -n sh -c "echo old > /workspace/owned.txt" && stat -c %U /workspace/owned.txt')).stdout).toBe('root\n');
      const content = 'x'.repeat(33 * 1024 * 1024);
      await sandbox.filesystem.writeFile('owned.txt', content);
      expect((await sandbox.filesystem.readFile('owned.txt')) === content).toBe(true);
      expect((await sandbox.runCommand('ls -A /workspace | grep -c csdk || true')).stdout).toBe('0\n');
    } finally {
      await sandbox.destroy();
    }
  }, 180_000);
});
