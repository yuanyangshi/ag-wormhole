import * as assert from 'assert';
import {
    AgyRuntimeMismatchTracker,
    DEFAULT_PERSISTED_PORT_TTL_MS,
    resolveEffectiveRemotePort,
    resolveInitialPreInjectPort
} from '../core/runtimeProxyPolicy';

suite('Runtime Proxy Policy Unit Tests', () => {
    test('resolveEffectiveRemotePort returns configuredPort when metrics are missing or relaying', () => {
        assert.strictEqual(resolveEffectiveRemotePort(7895), 7895);
        assert.strictEqual(resolveEffectiveRemotePort(7895, { isRelaying: false }), 7895);
        assert.strictEqual(resolveEffectiveRemotePort(7895, { isRelaying: false, activeTunnelPort: 0 }), 7895);
        assert.strictEqual(resolveEffectiveRemotePort(7895, { isRelaying: true, activeTunnelPort: 7896 }), 7895);
    });

    test('resolveEffectiveRemotePort returns unrelayed activeTunnelPort when valid', () => {
        assert.strictEqual(resolveEffectiveRemotePort(7895, { isRelaying: false, activeTunnelPort: 7896 }), 7896);
    });
    test('resolveInitialPreInjectPort returns remotePort when no persisted state exists', () => {
        assert.strictEqual(resolveInitialPreInjectPort(7895, undefined, 10000), 7895);
    });

    test('resolveInitialPreInjectPort returns valid fallback port within TTL', () => {
        const now = 1_000_000;
        const resolved = resolveInitialPreInjectPort(
            7895,
            { basePort: 7895, port: 7896, updatedAt: now - 30_000 },
            now
        );
        assert.strictEqual(resolved, 7896);
    });

    test('resolveInitialPreInjectPort falls back to remotePort when TTL has expired', () => {
        const now = 1_000_000;
        const resolved = resolveInitialPreInjectPort(
            7895,
            {
                basePort: 7895,
                port: 7896,
                updatedAt: now - DEFAULT_PERSISTED_PORT_TTL_MS - 1
            },
            now
        );
        assert.strictEqual(resolved, 7895);
    });

    test('resolveInitialPreInjectPort ignores state with mismatched basePort or future timestamp', () => {
        const now = 1_000_000;
        assert.strictEqual(
            resolveInitialPreInjectPort(7895, { basePort: 7890, port: 7896, updatedAt: now - 1000 }, now),
            7895
        );
        assert.strictEqual(
            resolveInitialPreInjectPort(7895, { basePort: 7895, port: 7896, updatedAt: now + 5000 }, now),
            7895
        );
    });

    test('resolveInitialPreInjectPort rejects out-of-range, non-fallback, or identical ports', () => {
        const now = 1_000_000;
        assert.strictEqual(
            resolveInitialPreInjectPort(7895, { basePort: 7895, port: 7895, updatedAt: now - 1000 }, now),
            7895
        );
        assert.strictEqual(
            resolveInitialPreInjectPort(7895, { basePort: 7895, port: 9999, updatedAt: now - 1000 }, now),
            7895
        );
        assert.strictEqual(
            resolveInitialPreInjectPort(65535, { basePort: 65535, port: 65536, updatedAt: now - 1000 }, now),
            65535
        );
    });

    test('AgyRuntimeMismatchTracker requires two consecutive confirmations and deduplicates prompts', () => {
        const tracker = new AgyRuntimeMismatchTracker(2);

        assert.strictEqual(tracker.hasPendingMismatch(), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), false);
        assert.strictEqual(tracker.hasPendingMismatch(), true);

        // Second consecutive tick triggers prompt
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), true);

        // Subsequent ticks for the exact same tuple are deduplicated
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), false);
    });

    test('AgyRuntimeMismatchTracker resets cleanly and re-prompts when pid or targetPort changes', () => {
        const tracker = new AgyRuntimeMismatchTracker(2);

        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false), true);

        // Target port shift requires fresh confirmation and prompts again
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false), true);

        // Reset clears both pending and prompted state
        tracker.reset();
        assert.strictEqual(tracker.hasPendingMismatch(), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false), true);

        // New PID triggers a new prompt after confirmation
        assert.strictEqual(tracker.recordMismatch(5678, 7895, 7897, false), false);
        assert.strictEqual(tracker.recordMismatch(5678, 7895, 7897, false), true);
    });

    test('AgyRuntimeMismatchTracker supports immediate prompt for unproxied recovery and deduplicates', () => {
        const tracker = new AgyRuntimeMismatchTracker(2);

        assert.strictEqual(tracker.recordMismatch(4321, undefined, 7896, true), true);
        assert.strictEqual(tracker.recordMismatch(4321, undefined, 7896, true), false);
    });
});
