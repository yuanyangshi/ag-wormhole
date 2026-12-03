import * as assert from 'assert';
import * as net from 'net';
import { TunnelWatchdog } from '../core/watchdog';
import { IngressRelay } from '../core/ingressRelay';
import { setMockRemoteEnvironment } from '../shared/environment';

suite('TunnelWatchdog Unit Tests', () => {
    test('getInstance returns singleton instance', () => {
        const instance1 = TunnelWatchdog.getInstance();
        const instance2 = TunnelWatchdog.getInstance();
        assert.strictEqual(instance1, instance2);
    });

    test('watchdog emits state change events and maintains metrics', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        let receivedUpdate = false;

        // Bind an ephemeral HTTP proxy server so the test never probes host default proxy ports (7890-7895)
        const sockets: net.Socket[] = [];
        const mockServer = net.createServer((sock) => {
            sockets.push(sock);
            sock.on('data', () => {
                sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });
        await new Promise<void>((res) => mockServer.listen(0, '127.0.0.1', () => res()));
        const ephemeralPort = (mockServer.address() as net.AddressInfo).port;

        const disposable = watchdog.onStateChange((metrics) => {
            receivedUpdate = true;
            assert.ok(metrics.lastChecked instanceof Date);
        });

        try {
            const metrics = await watchdog.probe({ localPort: ephemeralPort, remotePort: ephemeralPort });
            assert.ok(metrics !== undefined);
            assert.strictEqual(receivedUpdate, true);
        } finally {
            disposable.dispose();
            watchdog.resetState();
            for (const s of sockets) {
                s.destroy();
            }
            await new Promise<void>((res) => mockServer.close(() => res()));
        }
    });

    test('watchdog correctly toggles session muting', () => {
        const watchdog = TunnelWatchdog.getInstance();
        assert.strictEqual(watchdog.isMuted(), false);
        watchdog.muteSession();
        assert.strictEqual(watchdog.isMuted(), true);
        watchdog.unmuteSession();
        assert.strictEqual(watchdog.isMuted(), false);
    });

    test('watchdog classifies clean-EOF upstream as proxy-unstable and preserves IngressRelay across transient instability', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        const relay = IngressRelay.getInstance();
        const eofSockets: net.Socket[] = [];
        const eofServer = net.createServer((sock) => {
            eofSockets.push(sock);
            sock.resume();
            setTimeout(() => {
                if (!sock.destroyed) {
                    sock.end();
                }
            }, 15);
        });

        await new Promise<void>((res) => eofServer.listen(0, '127.0.0.1', () => res()));
        const eofPort = (eofServer.address() as net.AddressInfo).port;

        const tmpListen = net.createServer();
        await new Promise<void>((res) => tmpListen.listen(0, '127.0.0.1', () => res()));
        const listenPort = (tmpListen.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpListen.close(() => res()));

        try {
            const started = await relay.startRelay(listenPort, eofPort, [eofPort]);
            assert.strictEqual(started, true);

            setMockRemoteEnvironment(true);
            watchdog.resetState();

            const m1 = await watchdog.probe({ remotePort: listenPort });
            assert.strictEqual(m1.state, 'DEGRADED');
            assert.strictEqual(m1.failureKind, 'proxy-unstable');
            assert.strictEqual(relay.isRelaying(), true);

            const m2 = await watchdog.probe({ remotePort: listenPort });
            assert.strictEqual(m2.state, 'DEGRADED');
            assert.strictEqual(m2.failureKind, 'proxy-unstable');
            assert.strictEqual(m2.consecutiveFailures, 2);
            assert.strictEqual(relay.isRelaying(), true);
        } finally {
            watchdog.resetState();
            setMockRemoteEnvironment(undefined);
            await relay.stopRelay();
            for (const s of eofSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => eofServer.close(() => res()));
        }
    });

    test('watchdog probes unrelayed activeTunnelPort on healthy ticks without thrashing occupied primary port', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        const relay = IngressRelay.getInstance();
        let probeHits = 0;
        const proxySockets: net.Socket[] = [];
        const fallbackProxyServer = net.createServer((sock) => {
            proxySockets.push(sock);
            sock.on('data', () => {
                probeHits++;
                sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });

        await new Promise<void>((res) => fallbackProxyServer.listen(0, '127.0.0.1', () => res()));
        const fallbackPort = (fallbackProxyServer.address() as net.AddressInfo).port;

        const tmpListen = net.createServer();
        await new Promise<void>((res) => tmpListen.listen(0, '127.0.0.1', () => res()));
        const listenPort = (tmpListen.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpListen.close(() => res()));

        try {
            assert.strictEqual(await relay.startRelay(listenPort, fallbackPort, [fallbackPort]), true);
            setMockRemoteEnvironment(true);
            watchdog.resetState();

            const m1 = await watchdog.probe({ remotePort: listenPort });
            assert.strictEqual(m1.state, 'HEALTHY');
            assert.strictEqual(m1.activeTunnelPort, fallbackPort);

            // Stop relay to simulate unrelayed direct usage on the verified fallbackPort
            await relay.stopRelay();
            const hitsBeforeDirectProbe = probeHits;

            const m2 = await watchdog.probe({ remotePort: listenPort });
            assert.strictEqual(m2.state, 'HEALTHY');
            assert.strictEqual(m2.isRelaying, false);
            assert.strictEqual(m2.activeTunnelPort, fallbackPort);
            assert.ok(probeHits > hitsBeforeDirectProbe);

            // Simulate primaryHealCooldownUntil active and verify ticks 3..6 never re-probe dead primary listenPort
            (watchdog as unknown as { primaryHealCooldownUntil: number }).primaryHealCooldownUntil = Date.now() + 60000;
            for (let i = 0; i < 6; i++) {
                const tickMetrics = await watchdog.probe({ remotePort: listenPort });
                assert.strictEqual(tickMetrics.state, 'HEALTHY');
                assert.strictEqual(tickMetrics.activeTunnelPort, fallbackPort);
            }
        } finally {
            watchdog.resetState();
            setMockRemoteEnvironment(undefined);
            await relay.stopRelay();
            for (const s of proxySockets) {
                s.destroy();
            }
            await new Promise<void>((res) => fallbackProxyServer.close(() => res()));
        }
    });

    const findFreeContiguousPortBlock = async (blockSize: number): Promise<number> => {
        for (let attempt = 0; attempt < 50; attempt++) {
            const candidateBase = 45000 + Math.floor(Math.random() * 10000);
            const servers: net.Server[] = [];
            let allBound = true;
            for (let offset = 0; offset < blockSize; offset++) {
                const s = net.createServer();
                const bound = await new Promise<boolean>((resolve) => {
                    s.once('error', () => resolve(false));
                    s.listen(candidateBase + offset, '127.0.0.1', () => resolve(true));
                });
                if (!bound) {
                    allBound = false;
                    break;
                }
                servers.push(s);
            }
            await Promise.all(servers.map((s) => new Promise<void>((res) => s.close(() => res()))));
            if (allBound) {
                return candidateBase;
            }
        }
        throw new Error('Could not allocate free contiguous port block for test');
    };

    test('watchdog concurrently discovers healthy keeper fallback port without blocking on hung blackhole offsets', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        const relay = IngressRelay.getInstance();
        const basePort = await findFreeContiguousPortBlock(6);

        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
            sock.resume();
        });
        const keeperSockets: net.Socket[] = [];
        const keeperServer = net.createServer((sock) => {
            keeperSockets.push(sock);
            sock.on('data', () => {
                sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });

        await Promise.all([
            new Promise<void>((res) => blackholeServer.listen(basePort + 1, '127.0.0.1', () => res())),
            new Promise<void>((res) => keeperServer.listen(basePort + 3, '127.0.0.1', () => res()))
        ]);

        try {
            setMockRemoteEnvironment(true);
            watchdog.resetState();

            const t0 = Date.now();
            const metrics = await watchdog.probe({ remotePort: basePort, remoteHost: '127.0.0.1', proxyType: 'http' });
            const elapsedMs = Date.now() - t0;

            assert.strictEqual(metrics.state, 'HEALTHY');
            assert.strictEqual(metrics.isRelaying, true);
            assert.strictEqual(metrics.activeTunnelPort, basePort + 3);
            assert.ok(elapsedMs < 1500, `Expected fast concurrent failover to keeper port, took ${elapsedMs}ms`);
        } finally {
            watchdog.resetState();
            setMockRemoteEnvironment(undefined);
            await relay.stopRelay();
            for (const s of [...blackholeSockets, ...keeperSockets]) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => blackholeServer.close(() => res())),
                new Promise<void>((res) => keeperServer.close(() => res()))
            ]);
        }
    });

    test('watchdog uses graduated primaryHealCooldownUntil on repeated EADDRINUSE failures', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        const relay = IngressRelay.getInstance();
        const basePort = await findFreeContiguousPortBlock(6);

        const occupiedSockets: net.Socket[] = [];
        const occupiedPrimary = net.createServer((sock) => {
            occupiedSockets.push(sock);
            sock.on('data', () => {
                sock.write('NOT_A_PROXY\r\n');
                sock.end();
            });
        });
        const keeperSockets: net.Socket[] = [];
        const keeperServer = net.createServer((sock) => {
            keeperSockets.push(sock);
            sock.on('data', () => {
                sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });

        await Promise.all([
            new Promise<void>((res) => occupiedPrimary.listen(basePort, '127.0.0.1', () => res())),
            new Promise<void>((res) => keeperServer.listen(basePort + 3, '127.0.0.1', () => res()))
        ]);

        try {
            setMockRemoteEnvironment(true);
            watchdog.resetState();

            const m1 = await watchdog.probe({ remotePort: basePort, remoteHost: '127.0.0.1', proxyType: 'http' });
            assert.strictEqual(m1.state, 'HEALTHY');
            assert.strictEqual(m1.activeTunnelPort, basePort + 3);
            assert.strictEqual(m1.isRelaying, false);

            const firstCooldownRemaining =
                (watchdog as unknown as { primaryHealCooldownUntil: number }).primaryHealCooldownUntil - Date.now();
            assert.ok(
                firstCooldownRemaining > 0 && firstCooldownRemaining <= 10000,
                `Expected short ~5s first cooldown, got ${firstCooldownRemaining}ms`
            );

            // Simulate 5s cooldown expiration and verify second EADDRINUSE escalates to ~60s cooldown
            (watchdog as unknown as { primaryHealCooldownUntil: number }).primaryHealCooldownUntil = 1;
            const m2 = await watchdog.probe({ remotePort: basePort, remoteHost: '127.0.0.1', proxyType: 'http' });
            assert.strictEqual(m2.state, 'HEALTHY');
            assert.strictEqual(m2.activeTunnelPort, basePort + 3);

            const secondCooldownRemaining =
                (watchdog as unknown as { primaryHealCooldownUntil: number }).primaryHealCooldownUntil - Date.now();
            assert.ok(
                secondCooldownRemaining >= 30000,
                `Expected escalated ~60s second cooldown, got ${secondCooldownRemaining}ms`
            );
        } finally {
            watchdog.resetState();
            setMockRemoteEnvironment(undefined);
            await relay.stopRelay();
            for (const s of [...occupiedSockets, ...keeperSockets]) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => occupiedPrimary.close(() => res())),
                new Promise<void>((res) => keeperServer.close(() => res()))
            ]);
        }
    });

    test('watchdog stops stale IngressRelay when remotePort changes', async function (this: Mocha.Context) {
        this.timeout(10000);
        const watchdog = TunnelWatchdog.getInstance();
        const relay = IngressRelay.getInstance();
        const basePort = await findFreeContiguousPortBlock(6);
        const oldListenPort = basePort;
        const oldFallbackPort = basePort + 3;
        const newPort = basePort + 5;

        const newPortSockets: net.Socket[] = [];
        const newPortServer = net.createServer((sock) => {
            newPortSockets.push(sock);
            sock.on('data', () => {
                sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });
        await new Promise<void>((res) => newPortServer.listen(newPort, '127.0.0.1', () => res()));

        try {
            assert.strictEqual(await relay.startRelay(oldListenPort, oldFallbackPort, [oldFallbackPort]), true);
            assert.strictEqual(relay.isRelaying(), true);

            setMockRemoteEnvironment(true);
            watchdog.resetState();

            const metrics = await watchdog.probe({ remotePort: newPort, remoteHost: '127.0.0.1', proxyType: 'http' });
            assert.strictEqual(relay.isRelaying(), false, 'Stale relay bound to oldListenPort should be stopped');
            assert.strictEqual(metrics.state, 'HEALTHY');
            assert.strictEqual(metrics.isRelaying, false);
            assert.strictEqual(metrics.activeTunnelPort, newPort);
        } finally {
            watchdog.resetState();
            setMockRemoteEnvironment(undefined);
            await relay.stopRelay();
            for (const s of newPortSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => newPortServer.close(() => res()));
        }
    });

    test('adoptActiveRelay synchronizes healthy relay metrics and clears primary heal cooldown', () => {
        const watchdog = TunnelWatchdog.getInstance();
        try {
            watchdog.resetState();
            const internals = watchdog as unknown as {
                primaryHealCooldownUntil: number;
                consecutivePrimaryBindFailures: number;
                fastConfirmRetries: number;
                metrics: {
                    state: string;
                    isRelaying?: boolean;
                    activeTunnelPort?: number;
                    consecutiveFailures: number;
                    failureKind?: string;
                };
            };
            internals.primaryHealCooldownUntil = Date.now() + 60000;
            internals.consecutivePrimaryBindFailures = 3;
            internals.fastConfirmRetries = 2;
            internals.metrics.state = 'DEGRADED';
            internals.metrics.consecutiveFailures = 2;
            internals.metrics.failureKind = 'tunnel-dead';

            watchdog.adoptActiveRelay(17898);

            const m = watchdog.getMetrics();
            assert.strictEqual(m.state, 'HEALTHY');
            assert.strictEqual(m.isRelaying, true);
            assert.strictEqual(m.activeTunnelPort, 17898);
            assert.strictEqual(m.consecutiveFailures, 0);
            assert.strictEqual(m.failureKind, 'none');
            assert.strictEqual(internals.primaryHealCooldownUntil, 0);
            assert.strictEqual(internals.consecutivePrimaryBindFailures, 0);
            assert.strictEqual(internals.fastConfirmRetries, 0);
        } finally {
            watchdog.resetState();
        }
    });
});

