import * as assert from 'assert';
import {
    AgyRuntimeMismatchTracker,
    DEFAULT_MISMATCH_CONFIRM_DURATION_MS,
    DEFAULT_PERSISTED_PORT_TTL_MS,
    parsePersistedEffectivePortState,
    resolveEffectiveRemotePort,
    resolveInitialPreInjectPort,
    selectNewestPersistedPortState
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

    test('AgyRuntimeMismatchTracker requires confirmation count and minimum dwell duration, then deduplicates', () => {
        const tracker = new AgyRuntimeMismatchTracker(2, DEFAULT_MISMATCH_CONFIRM_DURATION_MS);
        const t0 = 1_000_000;

        assert.strictEqual(tracker.hasPendingMismatch(), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false, t0), false);
        assert.strictEqual(tracker.hasPendingMismatch(), true);

        // Rapid cold-start burst ticks within minDurationMs do NOT trigger prompt
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false, t0 + 250), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false, t0 + 1600), false);
        assert.strictEqual(
            tracker.recordMismatch(1234, 7895, 7896, false, t0 + DEFAULT_MISMATCH_CONFIRM_DURATION_MS - 1),
            false
        );

        // Tick at or after minDurationMs triggers prompt
        assert.strictEqual(
            tracker.recordMismatch(1234, 7895, 7896, false, t0 + DEFAULT_MISMATCH_CONFIRM_DURATION_MS),
            true
        );

        // Subsequent ticks for the exact same tuple are deduplicated
        assert.strictEqual(
            tracker.recordMismatch(1234, 7895, 7896, false, t0 + DEFAULT_MISMATCH_CONFIRM_DURATION_MS + 10000),
            false
        );
        assert.strictEqual(
            tracker.recordMismatch(1234, 7895, 7896, false, t0 + DEFAULT_MISMATCH_CONFIRM_DURATION_MS + 20000),
            false
        );
    });

    test('AgyRuntimeMismatchTracker resets cleanly and re-prompts when pid or targetPort changes', () => {
        const tracker = new AgyRuntimeMismatchTracker(2, 5000);
        const t0 = 2_000_000;

        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false, t0), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7896, false, t0 + 5000), true);

        // Target port shift requires fresh confirmation + dwell duration and prompts again
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false, t0 + 6000), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false, t0 + 8000), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false, t0 + 11000), true);

        // Reset clears both pending and prompted state
        tracker.reset();
        assert.strictEqual(tracker.hasPendingMismatch(), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false, t0 + 12000), false);
        assert.strictEqual(tracker.recordMismatch(1234, 7895, 7897, false, t0 + 17000), true);

        // New PID triggers a new prompt after confirmation + dwell duration
        assert.strictEqual(tracker.recordMismatch(5678, 7895, 7897, false, t0 + 18000), false);
        assert.strictEqual(tracker.recordMismatch(5678, 7895, 7897, false, t0 + 23000), true);
    });

    test('AgyRuntimeMismatchTracker supports immediate prompt for unproxied recovery and deduplicates', () => {
        const tracker = new AgyRuntimeMismatchTracker(2, DEFAULT_MISMATCH_CONFIRM_DURATION_MS);

        assert.strictEqual(tracker.recordMismatch(4321, undefined, 7896, true, 1_000_000), true);
        assert.strictEqual(tracker.recordMismatch(4321, undefined, 7896, true, 1_001_000), false);
    });

    test('parsePersistedEffectivePortState validates JSON payloads safely', () => {
        assert.strictEqual(parsePersistedEffectivePortState('not-json'), undefined);
        assert.strictEqual(parsePersistedEffectivePortState('{"basePort":7895}'), undefined);
        assert.strictEqual(
            parsePersistedEffectivePortState('{"basePort":7895,"port":70000,"updatedAt":1000}'),
            undefined
        );
        assert.deepStrictEqual(
            parsePersistedEffectivePortState('{"basePort":7895,"port":7898,"updatedAt":123456}'),
            { basePort: 7895, port: 7898, updatedAt: 123456 }
        );
    });

    test('selectNewestPersistedPortState returns newest valid state', () => {
        const older = { basePort: 7895, port: 7896, updatedAt: 1000 };
        const newer = { basePort: 7895, port: 7898, updatedAt: 2000 };
        assert.deepStrictEqual(selectNewestPersistedPortState(older, newer), newer);
        assert.deepStrictEqual(selectNewestPersistedPortState(newer, older), newer);
        assert.deepStrictEqual(selectNewestPersistedPortState(undefined, older), older);
        assert.strictEqual(selectNewestPersistedPortState(undefined, undefined), undefined);
    });
});
