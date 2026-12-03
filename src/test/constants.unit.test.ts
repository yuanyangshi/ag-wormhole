import * as assert from 'assert';
import * as constants from '../shared/constants';

suite('Constants and Branding Validation', () => {
    test('all command IDs must begin with ag-wormhole.', () => {
        const commandValues = [
            constants.CMD_SETUP,
            constants.CMD_ROLLBACK,
            constants.CMD_ENABLE_FORWARDING,
            constants.CMD_DISABLE_FORWARDING,
            constants.CMD_TUNNEL_STATUS,
            constants.CMD_CHECK_PROXY,
            constants.CMD_SHOW_OUTPUT,
            constants.CMD_SHOW_STATUS_PANEL,
            constants.CMD_REFRESH_STATUS,
            constants.CMD_DIAGNOSE,
            constants.CMD_SHOW_TRAFFIC,
            constants.CMD_RECLAIM_PORT,
            constants.CMD_OPTIMIZE_SSH,
            constants.CMD_PURGE_CACHE,
            constants.CMD_BYPASS_TERMINAL_PROXY,
            constants.CMD_RESTORE_TERMINAL_PROXY
        ];

        for (const cmd of commandValues) {
            assert.ok(
                cmd.startsWith('ag-wormhole.'),
                `Command identifier ${cmd} should strictly start with 'ag-wormhole.'`
            );
        }
    });

    test('config section must be ag-wormhole', () => {
        assert.strictEqual(constants.CONFIG_SECTION, 'ag-wormhole');
    });

    test('SSH config constants must follow wormhole naming', () => {
        assert.strictEqual(constants.WORMHOLE_SSH_CONFIG_FILENAME, 'config.wormhole');
        assert.strictEqual(constants.WORMHOLE_SSH_INCLUDE_LINE, 'Include config.wormhole');
    });

    test('default ports should be standard 17895', () => {
        assert.strictEqual(constants.DEFAULT_PROXY_PORT, 17895);
        assert.strictEqual(constants.KEEPER_PORT_OFFSET, 3);
        assert.ok(Array.isArray(constants.MAIN_FALLBACK_PORT_OFFSETS));
        assert.ok(!constants.MAIN_FALLBACK_PORT_OFFSETS.includes(constants.KEEPER_PORT_OFFSET));
        assert.ok(Array.isArray(constants.ALL_FALLBACK_PORT_OFFSETS));
        assert.ok(constants.ALL_FALLBACK_PORT_OFFSETS.includes(constants.KEEPER_PORT_OFFSET));
    });
});
