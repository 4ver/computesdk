/** Live: `runAsRoot` runs commands as root in /workspace. Skipped without INIS_API_KEY. */
import { describe, expect, it } from 'vitest';
import { inis } from '../index';

describe.skipIf(!process.env.INIS_API_KEY)('inis runAsRoot (live)', () => {
  it('runs as root, keeps the working directory, and can bind port 80', async () => {
    const sandbox = await inis({ runAsRoot: true }).sandbox.create();
    try {
      const r = await sandbox.runCommand('id -u; pwd; python3 -c "import socket; s=socket.socket(); s.bind((\'\', 80)); print(\'bound\')"');
      expect(r).toMatchObject({ exitCode: 0, stdout: '0\n/workspace\nbound\n' });
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
