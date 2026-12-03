import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Provisioner } from '../core/provisioner';

suite('Shell Profile Auto-Sync Unit Tests', function (this: Mocha.Suite) {
    this.timeout(10000);

    test('upsertShellProfileBlock appends managed block cleanly without trailing newline and preserves existing exports', () => {
        const original = 'export http_proxy="http://127.0.0.1:7895"\nexport PATH="$HOME/bin:$PATH"';
        const updated = Provisioner.upsertShellProfileBlock(original);

        assert.ok(updated.startsWith(original + '\n\n'));
        assert.ok(updated.includes(Provisioner.SHELL_PROFILE_MARKER_START));
        assert.ok(updated.includes('. "$HOME/.ag-wormhole/proxy.env"'));
        assert.ok(updated.includes(Provisioner.SHELL_PROFILE_MARKER_END));
        assert.ok(updated.endsWith('\n'));
    });

    test('upsertShellProfileBlock is strictly idempotent', () => {
        const original = '# User rc\nexport FOO=bar\n';
        const first = Provisioner.upsertShellProfileBlock(original);
        const second = Provisioner.upsertShellProfileBlock(first);
        assert.strictEqual(second, first);
    });

    test('upsertShellProfileBlock updates an existing stale managed block in-place', () => {
        const stale = [
            'export FOO=bar',
            '',
            Provisioner.SHELL_PROFILE_MARKER_START,
            'export http_proxy="http://127.0.0.1:7895"',
            Provisioner.SHELL_PROFILE_MARKER_END,
            '',
            'export BAZ=qux',
            ''
        ].join('\n');

        const updated = Provisioner.upsertShellProfileBlock(stale);
        assert.ok(updated.includes('export FOO=bar'));
        assert.ok(updated.includes('export BAZ=qux'));
        assert.ok(updated.includes('. "$HOME/.ag-wormhole/proxy.env"'));
        assert.ok(!updated.includes('127.0.0.1:7895'));
    });

    test('removeShellProfileBlock removes managed block cleanly while preserving surrounding user lines', () => {
        const initial = 'export FOO=bar\n';
        const withBlock = Provisioner.upsertShellProfileBlock(initial);
        const removed = Provisioner.removeShellProfileBlock(withBlock);
        assert.strictEqual(removed, initial);

        const middle = [
            'export FIRST=1',
            Provisioner.getManagedShellProfileBlock(),
            'export SECOND=2',
            ''
        ].join('\n');
        const removedMiddle = Provisioner.removeShellProfileBlock(middle);
        assert.strictEqual(removedMiddle, 'export FIRST=1\nexport SECOND=2\n');
    });

    test('syncShellProfiles updates only existing rc files and is a no-op on subsequent calls', async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agw-shell-sync-'));
        try {
            const bashrcPath = path.join(tmpDir, '.bashrc');
            const profilePath = path.join(tmpDir, '.profile');
            const zshrcPath = path.join(tmpDir, '.zshrc');

            await fs.promises.writeFile(bashrcPath, 'export http_proxy="http://127.0.0.1:7895"\n', 'utf-8');
            await fs.promises.writeFile(profilePath, '# ~/.profile\n', 'utf-8');

            const firstPass = await Provisioner.syncShellProfiles(true, tmpDir);
            assert.deepStrictEqual(firstPass, ['.bashrc', '.profile']);
            assert.strictEqual(fs.existsSync(zshrcPath), false, 'Should not create missing .zshrc');

            const bashrcContent = await fs.promises.readFile(bashrcPath, 'utf-8');
            assert.ok(bashrcContent.includes('. "$HOME/.ag-wormhole/proxy.env"'));

            const secondPass = await Provisioner.syncShellProfiles(true, tmpDir);
            assert.deepStrictEqual(secondPass, []);

            const disablePass = await Provisioner.syncShellProfiles(false, tmpDir);
            assert.deepStrictEqual(disablePass, ['.bashrc', '.profile']);

            const revertedBashrc = await fs.promises.readFile(bashrcPath, 'utf-8');
            assert.strictEqual(revertedBashrc, 'export http_proxy="http://127.0.0.1:7895"\n');
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });
});
