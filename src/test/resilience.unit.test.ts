import * as assert from 'assert';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { TunnelManager } from '../core/tunnelManager';
import { Provisioner } from '../core/provisioner';
import { IngressRelay } from '../core/ingressRelay';
import { TrafficCollector } from '../telemetry/trafficCollector';
import { escapeHtml } from '../shared/html';

suite('Resilience & Stability Unit Tests', function (this: Mocha.Suite) {
    this.timeout(10000);
    test('Provisioner.reclaimPort rejects invalid port ranges safely', async () => {
        const negativePort = await Provisioner.reclaimPort(-1);
        assert.strictEqual(negativePort.success, false);
        assert.strictEqual(negativePort.pidsKilled.length, 0);

        const zeroPort = await Provisioner.reclaimPort(0);
        assert.strictEqual(zeroPort.success, false);

        const overflowPort = await Provisioner.reclaimPort(70000);
        assert.strictEqual(overflowPort.success, false);
    });

    test('Provisioner.reclaimPortRange executes safely across port block', async () => {
        const result = await Provisioner.reclaimPortRange(64000, 3);
        assert.strictEqual(result.success, true);
        assert.ok(Array.isArray(result.pidsKilled));
    });

    test('Provisioner.getProtectedPids protects active process and parent hierarchy', async () => {
        const protectedSet = await Provisioner.getProtectedPids(7890);
        assert.strictEqual(protectedSet.has(1), true);
        assert.strictEqual(protectedSet.has(process.pid), true);
        assert.strictEqual(protectedSet.has(process.ppid), true);
    });

    test('Provisioner.purgeStaleCaches runs safely without throwing', async () => {
        const res = await Provisioner.purgeStaleCaches();
        assert.ok(typeof res.success === 'boolean');
        assert.ok(typeof res.message === 'string');
    });

    test('TunnelManager.purgeLocalCache runs safely without throwing', async () => {
        await TunnelManager.purgeLocalCache();
    });

    test('TunnelManager.checkProxyL7 correctly validates mock HTTP proxy', async () => {
        // Spin up temporary mock HTTP proxy listener
        const server = net.createServer((socket) => {
            socket.on('data', () => {
                socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address() as net.AddressInfo;
        const port = address.port;

        try {
            const result = await TunnelManager.checkProxyL7('127.0.0.1', port, 'http', 1500);
            assert.strictEqual(result.ok, true);
            assert.ok(result.message.includes('HTTP proxy'));
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test('TunnelManager.checkProxyL7 correctly validates mock SOCKS5 proxy', async () => {
        // Spin up temporary mock SOCKS5 proxy listener
        const server = net.createServer((socket) => {
            socket.on('data', (data) => {
                if (data[0] === 0x05) {
                    // Send SOCKS5 greeting response: VER=5, METHOD=0 (No Auth)
                    socket.write(Buffer.from([0x05, 0x00]));
                }
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address() as net.AddressInfo;
        const port = address.port;

        try {
            const result = await TunnelManager.checkProxyL7('127.0.0.1', port, 'socks5', 1500);
            assert.strictEqual(result.ok, true);
            assert.ok(result.message.includes('SOCKS5 proxy'));
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test('TunnelManager.checkProxyL7 adapts automatically when configured protocol mismatches', async () => {
        // Spin up temporary mock SOCKS5 proxy listener
        const server = net.createServer((socket) => {
            socket.on('data', (data) => {
                if (data[0] === 0x05) {
                    socket.write(Buffer.from([0x05, 0x00]));
                }
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address() as net.AddressInfo;
        const port = address.port;

        try {
            // Probing with 'http' against a SOCKS5 server should adapt and succeed
            const result = await TunnelManager.checkProxyL7('127.0.0.1', port, 'http', 1500);
            assert.strictEqual(result.ok, true);
            assert.ok(result.message.includes('SOCKS5'));
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test('TunnelManager.checkProxyL7 rejects non-responsive ports safely', async () => {
        // Connect to a closed port
        const result = await TunnelManager.checkProxyL7('127.0.0.1', 65432, 'http', 500);
        assert.strictEqual(result.ok, false);
    });

    test('TrafficCollector maintains accurate monotonic metrics', () => {
        const collector = new TrafficCollector();
        const initial = collector.getStats();
        assert.strictEqual(initial.activeConnections, 0);
        assert.strictEqual(initial.totalConnectionsSeen, 0);
        assert.strictEqual(initial.peakConnections, 0);
    });

    test('IngressRelay seamlessly bridges traffic between ports during failover', async () => {
        // 1. Target server (simulating the active fallback SSH tunnel)
        let receivedEcho = false;
        const targetServer = net.createServer((socket) => {
            socket.on('data', (d) => {
                if (d.toString() === 'PING_WORMHOLE') {
                    receivedEcho = true;
                    socket.write('PONG_WORMHOLE');
                }
            });
        });
        await new Promise<void>((res) => targetServer.listen(0, '127.0.0.1', () => res()));
        const targetPort = (targetServer.address() as net.AddressInfo).port;

        // 2. Start relay on a dynamic listen port
        const relay = IngressRelay.getInstance();
        const listenServer = net.createServer();
        await new Promise<void>((res) => listenServer.listen(0, '127.0.0.1', () => res()));
        const listenPort = (listenServer.address() as net.AddressInfo).port;
        await new Promise<void>((res) => listenServer.close(() => res()));

        const relayStarted = await relay.startRelay(listenPort, targetPort);
        assert.strictEqual(relayStarted, true);
        assert.strictEqual(relay.isRelaying(), true);

        // 3. Client connects to listenPort and receives echo from targetPort
        const client = new net.Socket();
        const responseData = await new Promise<string>((resolve, reject) => {
            client.connect(listenPort, '127.0.0.1', () => {
                client.write('PING_WORMHOLE');
            });
            client.on('data', (chunk) => {
                client.destroy();
                resolve(chunk.toString());
            });
            client.on('error', (err) => reject(err));
        });

        assert.strictEqual(receivedEcho, true);
        assert.strictEqual(responseData, 'PONG_WORMHOLE');

        // 4. Test yieldPort
        await relay.startRelay(listenPort, targetPort);
        assert.strictEqual(relay.isRelaying(), true);
        await relay.yieldPort(50);
        assert.strictEqual(relay.isRelaying(), false);

        // 5. Cleanup relay
        await relay.stopRelay();
        assert.strictEqual(relay.isRelaying(), false);
        await new Promise<void>((res) => targetServer.close(() => res()));
    });

    test('IngressRelay buffers connection and successfully recovers when upstream target is delayed', async () => {
        const relay = IngressRelay.getInstance();
        const dummyServer = net.createServer();
        await new Promise<void>((res) => dummyServer.listen(0, '127.0.0.1', () => res()));
        const listenPort = (dummyServer.address() as net.AddressInfo).port;
        await new Promise<void>((res) => dummyServer.close(() => res()));

        const targetDummy = net.createServer();
        await new Promise<void>((res) => targetDummy.listen(0, '127.0.0.1', () => res()));
        const targetPort = (targetDummy.address() as net.AddressInfo).port;
        await new Promise<void>((res) => targetDummy.close(() => res()));

        // Start relay before target is actually listening
        await relay.startRelay(listenPort, targetPort);

        // Bring target up after 180ms delay
        setTimeout(() => {
            const upstream = net.createServer((sock) => {
                sock.on('data', (d) => sock.write(`ECHO_${d.toString()}`));
            });
            upstream.listen(targetPort, '127.0.0.1');
            setTimeout(() => {
                upstream.close();
            }, 1000);
        }, 180);

        // Client connects immediately; retry buffer holds connection until upstream is ready
        const client = new net.Socket();
        const responseData = await new Promise<string>((resolve, reject) => {
            client.connect(listenPort, '127.0.0.1', () => {
                client.write('BUFFER_TEST');
            });
            client.on('data', (chunk) => {
                client.destroy();
                resolve(chunk.toString());
            });
            client.on('error', (err) => reject(err));
        });

        assert.strictEqual(responseData, 'ECHO_BUFFER_TEST');
        await relay.stopRelay();
    });

    test('IngressRelay dynamically hunts across candidate fallback ports when primary target is down', async () => {
        const relay = IngressRelay.getInstance();

        // Allocate 3 dynamic ephemeral ports: listenPort, deadCandidatePort, liveCandidatePort
        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const deadPort = await getFreePort();

        // Start a live upstream server on livePort
        const liveServer = net.createServer((sock) => {
            sock.on('data', (d) => sock.write(`HUNT_OK_${d.toString()}`));
        });
        await new Promise<void>((res) => liveServer.listen(0, '127.0.0.1', () => res()));
        const livePort = (liveServer.address() as net.AddressInfo).port;

        try {
            // Start relay pointing to deadPort as primary target, but with [deadPort, livePort] in candidates
            const started = await relay.startRelay(listenPort, deadPort, [deadPort, livePort]);
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseData = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write('PAYLOAD');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString());
                });
                client.on('error', (err) => reject(err));
            });

            assert.strictEqual(responseData, 'HUNT_OK_PAYLOAD');
            // Verify IngressRelay automatically locked onto the live candidate port
            assert.strictEqual(relay.getRelayInfo().targetPort, livePort);
        } finally {
            await relay.stopRelay();
            await new Promise<void>((res) => liveServer.close(() => res()));
        }
    });

    test('IngressRelay bypasses zombie candidate that immediately closes after TCP connect and fails over to live candidate', async () => {
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();

        // Zombie server: accepts TCP connection and immediately closes (simulating dead sshd RemoteForward)
        const zombieServer = net.createServer((sock) => {
            sock.destroy();
        });
        await new Promise<void>((res) => zombieServer.listen(0, '127.0.0.1', () => res()));
        const zombiePort = (zombieServer.address() as net.AddressInfo).port;

        // Live server: responds properly
        const liveServer = net.createServer((sock) => {
            sock.on('data', (d) => sock.write(`ZOMBIE_BYPASSED_${d.toString()}`));
        });
        await new Promise<void>((res) => liveServer.listen(0, '127.0.0.1', () => res()));
        const livePort = (liveServer.address() as net.AddressInfo).port;

        try {
            const started = await relay.startRelay(listenPort, zombiePort, [zombiePort, livePort]);
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseData = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write('OAUTH_TOKEN_REQ');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString());
                });
                client.on('error', (err) => reject(err));
            });

            assert.strictEqual(responseData, 'ZOMBIE_BYPASSED_OAUTH_TOKEN_REQ');
            assert.strictEqual(relay.getRelayInfo().targetPort, livePort);
        } finally {
            await relay.stopRelay();
            await new Promise<void>((res) => zombieServer.close(() => res()));
            await new Promise<void>((res) => liveServer.close(() => res()));
        }
    });

    test('IngressRelay replays buffered initial payload when half-open blackhole zombie swallows request without responding', async () => {
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();

        // Delayed-close zombie: accepts TCP, reads the request, waits 60ms (WAN RTT), and closes without replying
        const delayedZombieSockets: net.Socket[] = [];
        const delayedZombieServer = net.createServer((sock) => {
            delayedZombieSockets.push(sock);
            sock.on('data', () => {
                setTimeout(() => sock.destroy(), 60);
            });
        });
        await new Promise<void>((res) => delayedZombieServer.listen(0, '127.0.0.1', () => res()));
        const delayedZombiePort = (delayedZombieServer.address() as net.AddressInfo).port;

        // Silent blackhole zombie: accepts TCP, reads the request, and hangs silently forever
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
            sock.on('data', () => {
                // Intentionally never respond and never close (half-open dead sshd blackhole)
            });
        });
        await new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res()));
        const blackholePort = (blackholeServer.address() as net.AddressInfo).port;

        // Live server: responds properly
        const liveServer = net.createServer((sock) => {
            sock.on('data', (d) => sock.write(`REPLAY_OK_${d.toString()}`));
        });
        await new Promise<void>((res) => liveServer.listen(0, '127.0.0.1', () => res()));
        const livePort = (liveServer.address() as net.AddressInfo).port;

        try {
            const started = await relay.startRelay(
                listenPort,
                delayedZombiePort,
                [delayedZombiePort, blackholePort, livePort]
            );
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseData = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write('OAUTH_REPLAY_PAYLOAD');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString());
                });
                client.on('error', (err) => reject(err));
            });

            assert.strictEqual(responseData, 'REPLAY_OK_OAUTH_REPLAY_PAYLOAD');
            assert.strictEqual(relay.getRelayInfo().targetPort, livePort);
        } finally {
            await relay.stopRelay();
            for (const s of [...delayedZombieSockets, ...blackholeSockets]) {
                s.destroy();
            }
            await new Promise<void>((res) => delayedZombieServer.close(() => res()));
            await new Promise<void>((res) => blackholeServer.close(() => res()));
            await new Promise<void>((res) => liveServer.close(() => res()));
        }
    });

    test('IngressRelay standby guard reserves fallback port and releases cleanly', async () => {
        const relay = IngressRelay.getInstance();
        const s = net.createServer();
        await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
        const guardPort = (s.address() as net.AddressInfo).port;
        await new Promise<void>((res) => s.close(() => res()));

        const guarded = await relay.ensureStandbyGuard(guardPort);
        assert.strictEqual(guarded, true);

        const isBoundWhileGuarded = await TunnelManager.checkPortAvailable('127.0.0.1', guardPort, 300);
        assert.strictEqual(isBoundWhileGuarded, true);

        await relay.releaseStandbyGuard();
        const isBoundAfterRelease = await TunnelManager.checkPortAvailable('127.0.0.1', guardPort, 300);
        assert.strictEqual(isBoundAfterRelease, false);
    });

    test('TunnelManager.parseSshCommandDestination accurately extracts interactive and keeper SSH targets', () => {
        const remoteSshCmd = 'ssh -v -T -D 54102 remote-host "bash -s"';
        const parsed1 = TunnelManager.parseSshCommandDestination(remoteSshCmd);
        assert.deepStrictEqual(parsed1, { host: 'remote-host', isKeeper: false });

        const winPathCmd = '"C:\\Windows\\System32\\OpenSSH\\ssh.exe" -N -T -o BatchMode=yes -o ClearAllForwardings=yes -o SendEnv=AG_WORMHOLE_KEEPER -R 7890:127.0.0.1:7890 -R 7893:127.0.0.1:7890 user@remote-gpu.internal';
        const parsed2 = TunnelManager.parseSshCommandDestination(winPathCmd);
        assert.deepStrictEqual(parsed2, { host: 'user@remote-gpu.internal', isKeeper: true });

        const invalidCmd = 'node --inspect=127.0.0.1:9229 extensionHostProcess.js';
        assert.strictEqual(TunnelManager.parseSshCommandDestination(invalidCmd), null);

        const gitCmd1 = 'ssh.exe git@github.com "git-upload-pack \'example/repo.git\'"';
        assert.strictEqual(TunnelManager.parseSshCommandDestination(gitCmd1), null);

        const gitCmd2 = 'ssh user@internal-git.local git-receive-pack /srv/git/repo.git';
        assert.strictEqual(TunnelManager.parseSshCommandDestination(gitCmd2), null);
    });

    test('TunnelManager.sanitizeKeeperSshConfig strips wormhole include, multiplexing, and conflicting forwarding directives', () => {
        const rawConfig = [
            'Include config.wormhole',
            'Match host remote-host,remote-host-alt exec "cmd.exe /c ping -n 1 -w 200 192.0.2.10 >nul 2>&1"',
            '    HostName 192.0.2.10',
            '',
            'Host remote-host remote-host-alt',
            '    HostName 192.0.2.20',
            '    User remote-host',
            '    ControlMaster auto',
            '    ControlPath ~/.ssh/cm-%r@%h:%p',
            '    ControlPersist 10m',
            '    LocalForward 8080 127.0.0.1:8080',
            '    DynamicForward 1080',
            '    ExitOnForwardFailure no',
            '    RemoteForward 7890 127.0.0.1:7890'
        ].join('\n');

        const sanitized = TunnelManager.sanitizeKeeperSshConfig(rawConfig);
        assert.strictEqual(sanitized.includes('config.wormhole'), false);
        assert.strictEqual(sanitized.includes('RemoteForward'), false);
        assert.strictEqual(sanitized.includes('LocalForward'), false);
        assert.strictEqual(sanitized.includes('DynamicForward'), false);
        assert.strictEqual(sanitized.includes('ControlMaster'), false);
        assert.strictEqual(sanitized.includes('ControlPath'), false);
        assert.strictEqual(sanitized.includes('ControlPersist'), false);
        assert.strictEqual(sanitized.includes('ExitOnForwardFailure'), false);
        assert.strictEqual(sanitized.includes('HostName 192.0.2.10'), true);
        assert.strictEqual(sanitized.includes('HostName 192.0.2.20'), true);
        assert.strictEqual(sanitized.includes('User remote-host'), true);
    });

    test('TunnelManager.stopKeepersIfIdle executes safely without throwing', async () => {
        await assert.doesNotReject(async () => {
            await TunnelManager.stopKeepersIfIdle();
        });
    });

    test('Provisioner.findSupersedingSshdPid identifies newer persistent Remote-SSH sessions while ignoring transient bash -c commands', () => {
        // 1. Candidate (startTicks=1000) should NOT be superseded by a newer transient one-off CLI command (`bash -c ...`)
        const transientOnly = [
            { pid: 3001, startTicks: 2000, childArgs: 'bash -c ps -ef | grep sshd' }
        ];
        assert.strictEqual(Provisioner.findSupersedingSshdPid(1000, transientOnly), null);

        // 2. Candidate (startTicks=1000) SHOULD be superseded by a newer persistent Remote-SSH session (`bash -s`)
        const withPersistent = [
            { pid: 3001, startTicks: 1500, childArgs: 'bash -c ls -la' },
            { pid: 3002, startTicks: 1800, childArgs: 'bash -s' }
        ];
        assert.strictEqual(Provisioner.findSupersedingSshdPid(1000, withPersistent), 3002);

        // 3. Active newest session (startTicks=2500) should NOT be superseded by older persistent sessions
        assert.strictEqual(Provisioner.findSupersedingSshdPid(2500, withPersistent), null);
    });

    test('parseStuckSendQueueBytes sums Send-Q of ESTAB rows only', () => {
        const out = [
            'State  Recv-Q Send-Q Local Address:Port Peer Address:Port',
            'ESTAB  0      138644 192.0.2.10:22 198.51.100.5:50001',
            'ESTAB  0      0      192.0.2.10:22 198.51.100.5:50002',
            'ESTAB  0      100    192.0.2.10:22 198.51.100.5:50003',
            'LISTEN 0      4096   0.0.0.0:22 0.0.0.0:*'
        ].join('\n');
        assert.strictEqual(Provisioner.parseStuckSendQueueBytes(out), 138744);
        assert.strictEqual(Provisioner.parseStuckSendQueueBytes(''), 0);
    });

    test('Provisioner.isPortHealthyL7 and reclaimPort skip healthy L7 proxy listeners', async () => {
        const server = net.createServer((socket) => {
            socket.on('data', () => {
                socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
            });
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const port = (server.address() as net.AddressInfo).port;

        try {
            const healthy = await Provisioner.isPortHealthyL7(port, 800);
            assert.strictEqual(healthy, true);

            const reclaimRes = await Provisioner.reclaimPort(port, port);
            assert.strictEqual(reclaimRes.success, true);
            assert.strictEqual(reclaimRes.pidsKilled.length, 0);
            assert.ok(reclaimRes.message.includes('healthy at L7'));
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    test('Provisioner.isPortHealthyL7 returns false for zombie TCP listeners that do not speak HTTP/SOCKS5', async () => {
        const zombieServer = net.createServer((socket) => {
            socket.destroy();
        });

        await new Promise<void>((resolve) => zombieServer.listen(0, '127.0.0.1', () => resolve()));
        const port = (zombieServer.address() as net.AddressInfo).port;

        try {
            const healthy = await Provisioner.isPortHealthyL7(port, 400);
            assert.strictEqual(healthy, false);
        } finally {
            await new Promise<void>((resolve) => zombieServer.close(() => resolve()));
        }
    });

    test('IngressRelay preserves slow HTTP CONNECT requests (>400ms dial) when upstream candidate passes L7 probe', async () => {
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();

        // Simulate a real HTTP proxy: responds immediately to local L7 HEAD probe,
        // but takes 450ms (> firstResponseTimeoutMs) to dial an external CONNECT destination.
        const proxySockets: net.Socket[] = [];
        const slowConnectProxy = net.createServer((sock) => {
            proxySockets.push(sock);
            sock.on('data', (d) => {
                const req = d.toString('utf8');
                if (req.startsWith('HEAD / HTTP/1.1')) {
                    sock.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
                    sock.end();
                } else if (req.startsWith('CONNECT ')) {
                    setTimeout(() => {
                        if (!sock.destroyed) {
                            sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                        }
                    }, 450);
                }
            });
        });
        await new Promise<void>((res) => slowConnectProxy.listen(0, '127.0.0.1', () => res()));
        const proxyPort = (slowConnectProxy.address() as net.AddressInfo).port;

        try {
            const started = await relay.startRelay(listenPort, proxyPort, [proxyPort]);
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseData = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write('CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString('utf8'));
                });
                client.on('error', (err) => reject(err));
            });

            assert.ok(responseData.includes('200 Connection Established'));
        } finally {
            await relay.stopRelay();
            for (const s of proxySockets) {
                s.destroy();
            }
            await new Promise<void>((res) => slowConnectProxy.close(() => res()));
        }
    });

    test('Provisioner.getListeningSocketInodes handles safe execution across platforms', async () => {
        // Safe cross-platform invocation should return a Set without throwing
        const inodes = await Provisioner.getListeningSocketInodes(7890);
        assert.ok(inodes instanceof Set);
    });

    test('TunnelManager.quoteWindowsCommandArg safely quotes paths with spaces and special characters', () => {
        assert.strictEqual(TunnelManager.quoteWindowsCommandArg('ssh.exe'), 'ssh.exe');
        assert.strictEqual(TunnelManager.quoteWindowsCommandArg(''), '""');
        assert.strictEqual(
            TunnelManager.quoteWindowsCommandArg('C:\\Users\\example user\\.ssh\\config.wormhole.keeper'),
            '"C:\\Users\\example user\\.ssh\\config.wormhole.keeper"'
        );
        assert.strictEqual(
            TunnelManager.quoteWindowsCommandArg('val"ue'),
            '"val\\"ue"'
        );
    });

    test('Provisioner.getProtectedPids handles keeper port equal to target port safely', async () => {
        const protectedSet = await Provisioner.getProtectedPids(7893, 7890);
        assert.strictEqual(protectedSet.has(1), true);
        assert.strictEqual(protectedSet.has(process.pid), true);
    });

    test('TunnelManager.parseSshCommandDestination handles ssh:// URI targets safely', () => {
        const parsed = TunnelManager.parseSshCommandDestination('ssh.exe -T -D 54321 ssh://example-user@remote-host:2222 bash');
        assert.deepStrictEqual(parsed, { host: 'example-user@remote-host', isKeeper: false });
    });

    test('Provisioner.findSafeOrphanPids protects active agy --hub and live mgraftcp-fakedns processes', () => {
        const activePs = [
            '100 1 /home/example-user/.antigravity-server/bin/abc/node /home/example-user/.antigravity-server/bin/abc/out/server-main.js',
            '200 1 /home/example-user/.gemini/bin/agy --hub',
            '300 1 /home/example-user/.antigravity-server/extensions/ag-wormhole/resources/bin/mgraftcp-fakedns-linux-amd64 --http_proxy 127.0.0.1:7890 language_server_linux_x64.bak',
            '301 300 /home/example-user/.antigravity-server/extensions/antigravity/bin/language_server_linux_x64.bak',
            '400 1 /home/example-user/.antigravity-server/extensions/ag-wormhole/resources/bin/mgraftcp-fakedns-linux-amd64 --http_proxy 127.0.0.1:7890 stale.bak',
            '500 1 notify-send --wait --app-name=Antigravity Done'
        ].join('\n');

        const safeWhileActive = Provisioner.findSafeOrphanPids(activePs, 999, 301);
        assert.deepStrictEqual(safeWhileActive, [400, 500]);

        const idlePs = [
            '200 1 /home/example-user/.gemini/bin/agy --hub',
            '500 1 notify-send --wait --app-name=Antigravity Done'
        ].join('\n');
        const safeWhenIdle = Provisioner.findSafeOrphanPids(idlePs, 999);
        assert.deepStrictEqual(safeWhenIdle, [200, 500]);
    });

    test('IngressRelay preserves >750ms HTTP CONNECT and pure SOCKS5 handshakes', async () => {
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        // 1. Slow HTTP CONNECT (> 800ms firstResponseTimeoutMs and > 700ms old timeout)
        const httpListenPort = await getFreePort();
        const httpSockets: net.Socket[] = [];
        const slowHttpProxy = net.createServer((sock) => {
            httpSockets.push(sock);
            sock.on('data', (d) => {
                const req = d.toString('utf8');
                if (req.startsWith('HEAD /')) {
                    sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
                } else if (req.startsWith('CONNECT ')) {
                    setTimeout(() => {
                        if (!sock.destroyed) {
                            sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                        }
                    }, 900);
                }
            });
        });
        await new Promise<void>((res) => slowHttpProxy.listen(0, '127.0.0.1', () => res()));
        const httpProxyPort = (slowHttpProxy.address() as net.AddressInfo).port;

        try {
            const started = await relay.startRelay(httpListenPort, httpProxyPort, [httpProxyPort]);
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseData = await new Promise<string>((resolve, reject) => {
                client.connect(httpListenPort, '127.0.0.1', () => {
                    client.write('CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString('utf8'));
                });
                client.on('error', (err) => reject(err));
            });
            assert.ok(responseData.includes('200 Connection Established'));
        } finally {
            await relay.stopRelay();
            for (const s of httpSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => slowHttpProxy.close(() => res()));
        }

        // 2. Pure SOCKS5 upstream (rejects HTTP probes) with 850ms handshake delay
        const socksListenPort = await getFreePort();
        const socksSockets: net.Socket[] = [];
        const slowSocksProxy = net.createServer((sock) => {
            socksSockets.push(sock);
            sock.on('data', (d) => {
                if (d.toString('utf8').startsWith('HEAD /')) {
                    sock.destroy();
                    return;
                }
                if (d.length === 3 && d[0] === 0x05 && d[1] === 0x01 && d[2] === 0x00) {
                    sock.write(Buffer.from([0x05, 0x00]));
                    return;
                }
                if (d.length >= 4 && d[0] === 0x05) {
                    setTimeout(() => {
                        if (!sock.destroyed) {
                            sock.write(Buffer.from([0x05, 0x00, 0x4f, 0x4b]));
                        }
                    }, 850);
                }
            });
        });
        await new Promise<void>((res) => slowSocksProxy.listen(0, '127.0.0.1', () => res()));
        const socksProxyPort = (slowSocksProxy.address() as net.AddressInfo).port;

        try {
            const started = await relay.startRelay(socksListenPort, socksProxyPort, [socksProxyPort]);
            assert.strictEqual(started, true);

            const client = new net.Socket();
            const responseBuf = await new Promise<Buffer>((resolve, reject) => {
                client.connect(socksListenPort, '127.0.0.1', () => {
                    client.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk);
                });
                client.on('error', (err) => reject(err));
            });
            assert.deepStrictEqual(responseBuf, Buffer.from([0x05, 0x00, 0x4f, 0x4b]));
        } finally {
            await relay.stopRelay();
            for (const s of socksSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => slowSocksProxy.close(() => res()));
        }
    });

    test('Provisioner.parseLanguageServerFromPs verifies mgraftcp ancestor tracing accurately', () => {
        const psWithMgraftcp = [
            '150 100 /home/example-user/.antigravity-server/extensions/ag-wormhole/resources/bin/mgraftcp-fakedns-linux-amd64 --http_proxy 127.0.0.1:7890 language_server_linux_x64.bak',
            '151 150 /home/example-user/.antigravity-server/extensions/antigravity/bin/language_server_linux_x64.bak --persistent_mode'
        ].join('\n');
        const traced = Provisioner.parseLanguageServerFromPs(psWithMgraftcp, 999);
        assert.strictEqual(traced.hasMgraftcpProcess, true);
        assert.strictEqual(traced.legacyCandidate?.pid, 151);
        assert.strictEqual(traced.legacyCandidate?.isTracedByMgraftcp, true);

        const psDirectFallback = [
            '201 100 /home/example-user/.antigravity-server/extensions/antigravity/bin/language_server_linux_x64.bak --persistent_mode'
        ].join('\n');
        const direct = Provisioner.parseLanguageServerFromPs(psDirectFallback, 999);
        assert.strictEqual(direct.hasMgraftcpProcess, false);
        assert.strictEqual(direct.legacyCandidate?.pid, 201);
        assert.strictEqual(direct.legacyCandidate?.isTracedByMgraftcp, false);
    });

    test('Provisioner.isKeeperSshSessionAlive preserves live keeper on clean EOF and rejects blackhole or closed ports', async () => {
        // 1. Live sshd returning SSH2_MSG_CHANNEL_OPEN_FAILURE (clean TCP FIN within 50ms)
        const eofSockets: net.Socket[] = [];
        const eofServer = net.createServer((sock) => {
            eofSockets.push(sock);
            sock.resume();
            setTimeout(() => {
                if (!sock.destroyed) {
                    sock.end();
                }
            }, 20);
        });
        await new Promise<void>((res) => eofServer.listen(0, '127.0.0.1', () => res()));
        const eofPort = (eofServer.address() as net.AddressInfo).port;

        // 2. Dead network zombie sshd hanging silently (blackhole)
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
        });
        await new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res()));
        const blackholePort = (blackholeServer.address() as net.AddressInfo).port;

        // 3. Closed port
        const tmpServer = net.createServer();
        await new Promise<void>((res) => tmpServer.listen(0, '127.0.0.1', () => res()));
        const closedPort = (tmpServer.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpServer.close(() => res()));

        try {
            assert.strictEqual(await Provisioner.isKeeperSshSessionAlive(eofPort, 300), true);
            assert.strictEqual(await Provisioner.isKeeperSshSessionAlive(blackholePort, 200), false);
            assert.strictEqual(await Provisioner.isKeeperSshSessionAlive(closedPort, 200), false);
        } finally {
            for (const s of [...eofSockets, ...blackholeSockets]) {
                s.destroy();
            }
            await new Promise<void>((res) => eofServer.close(() => res()));
            await new Promise<void>((res) => blackholeServer.close(() => res()));
        }
    });

    test('scripts/setup-proxy.sh retains pure LF line endings and WRAPPER_SCHEMA="4"', () => {
        const scriptPath = path.resolve(__dirname, '..', '..', 'scripts', 'setup-proxy.sh');
        const buf = fs.readFileSync(scriptPath);
        assert.strictEqual(buf.includes(0x0d), false, 'setup-proxy.sh must not contain CR bytes (CRLF)');
        const text = buf.toString('utf8');
        assert.strictEqual(text.includes('WRAPPER_SCHEMA="4"'), true);
        assert.strictEqual(text.includes('ssh_alive_port'), true);
        assert.strictEqual(text.includes('_SSH_ALIVE_PORT'), true);
    });

    test('Provisioner.probeSshTunnelPort classifies healthy, ssh-alive-proxy-down, and dead ports and reclaimPort skips clean-EOF', async () => {
        const httpServer = net.createServer((sock) => {
            sock.on('data', () => sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
        });
        const socksServer = net.createServer((sock) => {
            sock.on('data', (d) => {
                if (d.toString('utf8').startsWith('HEAD /')) {
                    sock.destroy();
                    return;
                }
                if (d.length >= 2 && d[0] === 0x05) {
                    sock.write(Buffer.from([0x05, 0x00]));
                }
            });
        });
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
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
        });

        await Promise.all([
            new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => socksServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => eofServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res()))
        ]);

        const tmpClosed = net.createServer();
        await new Promise<void>((res) => tmpClosed.listen(0, '127.0.0.1', () => res()));
        const closedPort = (tmpClosed.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpClosed.close(() => res()));

        const httpPort = (httpServer.address() as net.AddressInfo).port;
        const socksPort = (socksServer.address() as net.AddressInfo).port;
        const eofPort = (eofServer.address() as net.AddressInfo).port;
        const blackholePort = (blackholeServer.address() as net.AddressInfo).port;

        try {
            assert.strictEqual(await Provisioner.probeSshTunnelPort(httpPort, 500), 'healthy');
            assert.strictEqual(await Provisioner.probeSshTunnelPort(socksPort, 500), 'healthy');
            assert.strictEqual(await Provisioner.probeSshTunnelPort(eofPort, 500), 'ssh-alive-proxy-down');
            assert.strictEqual(await Provisioner.probeSshTunnelPort(blackholePort, 200), 'dead');
            assert.strictEqual(await Provisioner.probeSshTunnelPort(closedPort, 200), 'dead');

            const reclaimRes = await Provisioner.reclaimPort(eofPort, eofPort);
            assert.strictEqual(reclaimRes.success, true);
            assert.strictEqual(reclaimRes.pidsKilled.length, 0);
            assert.ok(reclaimRes.message.includes('active SSH tunnel'));
        } finally {
            for (const s of [...eofSockets, ...blackholeSockets]) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => httpServer.close(() => res())),
                new Promise<void>((res) => socksServer.close(() => res())),
                new Promise<void>((res) => eofServer.close(() => res())),
                new Promise<void>((res) => blackholeServer.close(() => res()))
            ]);
        }
    });

    test('TunnelManager.checkProxyL7 returns structured reason codes for ok, eof, econnrefused, and timeout', async () => {
        const httpServer = net.createServer((sock) => {
            sock.on('data', () => sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
        });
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
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
        });

        await Promise.all([
            new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => eofServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res()))
        ]);

        const tmpClosed = net.createServer();
        await new Promise<void>((res) => tmpClosed.listen(0, '127.0.0.1', () => res()));
        const closedPort = (tmpClosed.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpClosed.close(() => res()));

        try {
            const okRes = await TunnelManager.checkProxyL7('127.0.0.1', (httpServer.address() as net.AddressInfo).port, 'http', 800);
            assert.strictEqual(okRes.ok, true);
            assert.strictEqual(okRes.reason, 'ok');

            const eofRes = await TunnelManager.checkProxyL7('127.0.0.1', (eofServer.address() as net.AddressInfo).port, 'http', 500);
            assert.strictEqual(eofRes.ok, false);
            assert.strictEqual(eofRes.reason, 'eof');

            const refusedRes = await TunnelManager.checkProxyL7('127.0.0.1', closedPort, 'http', 500);
            assert.strictEqual(refusedRes.ok, false);
            assert.strictEqual(refusedRes.reason, 'econnrefused');

            const timeoutRes = await TunnelManager.checkProxyL7('127.0.0.1', (blackholeServer.address() as net.AddressInfo).port, 'http', 200);
            assert.strictEqual(timeoutRes.ok, false);
            assert.strictEqual(timeoutRes.reason, 'timeout');
        } finally {
            for (const s of [...eofSockets, ...blackholeSockets]) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => httpServer.close(() => res())),
                new Promise<void>((res) => eofServer.close(() => res())),
                new Promise<void>((res) => blackholeServer.close(() => res()))
            ]);
        }
    });

    test('IngressRelay tolerates 1350ms CONNECT with 500ms L7 probe jitter and absorbs 1.5s proxy restart', async () => {
        const relay = IngressRelay.getInstance();
        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        // Part A: 1350ms CONNECT dial + 500ms L7 probe jitter
        const listenPortA = await getFreePort();
        const jitterSockets: net.Socket[] = [];
        const jitterProxy = net.createServer((sock) => {
            jitterSockets.push(sock);
            sock.on('data', (d) => {
                const req = d.toString('utf8');
                if (req.startsWith('HEAD /')) {
                    setTimeout(() => {
                        if (!sock.destroyed) {
                            sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
                        }
                    }, 500);
                } else if (req.startsWith('CONNECT ')) {
                    setTimeout(() => {
                        if (!sock.destroyed) {
                            sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                        }
                    }, 1350);
                }
            });
        });
        await new Promise<void>((res) => jitterProxy.listen(0, '127.0.0.1', () => res()));
        const jitterPort = (jitterProxy.address() as net.AddressInfo).port;

        try {
            assert.strictEqual(await relay.startRelay(listenPortA, jitterPort, [jitterPort]), true);
            const client = new net.Socket();
            const resp = await new Promise<string>((resolve, reject) => {
                client.connect(listenPortA, '127.0.0.1', () => {
                    client.write('CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString('utf8'));
                });
                client.on('error', reject);
            });
            assert.ok(resp.includes('200 Connection Established'));
        } finally {
            await relay.stopRelay();
            for (const s of jitterSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => jitterProxy.close(() => res()));
        }

        // Part B: 1.5s local proxy restart (clean EOF during restart window -> recovery)
        const listenPortB = await getFreePort();
        let proxyRestarted = false;
        const restartTimer = setTimeout(() => {
            proxyRestarted = true;
        }, 1500);
        const restartSockets: net.Socket[] = [];
        const restartServer = net.createServer((sock) => {
            restartSockets.push(sock);
            sock.on('data', (d) => {
                if (!proxyRestarted) {
                    sock.end();
                } else {
                    sock.write(`RESTART_RECOVERY_OK_${d.toString('utf8')}`);
                }
            });
        });
        await new Promise<void>((res) => restartServer.listen(0, '127.0.0.1', () => res()));
        const restartPort = (restartServer.address() as net.AddressInfo).port;

        try {
            assert.strictEqual(await relay.startRelay(listenPortB, restartPort, [restartPort]), true);
            const client = new net.Socket();
            const resp = await new Promise<string>((resolve, reject) => {
                client.connect(listenPortB, '127.0.0.1', () => {
                    client.write('HELLO_AFTER_RESTART');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString('utf8'));
                });
                client.on('error', reject);
            });
            assert.strictEqual(resp, 'RESTART_RECOVERY_OK_HELLO_AFTER_RESTART');
        } finally {
            clearTimeout(restartTimer);
            await relay.stopRelay();
            for (const s of restartSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => restartServer.close(() => res()));
        }
    });

    test('IngressRelay verifies L7 on idle zero-byte pre-warmed connections and bypasses blackhole ports', async () => {
        const relay = IngressRelay.getInstance();
        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeSockets.push(sock);
        });
        const liveSockets: net.Socket[] = [];
        const liveServer = net.createServer((sock) => {
            liveSockets.push(sock);
            sock.on('data', (d) => {
                const text = d.toString('utf8');
                if (text.startsWith('HEAD /')) {
                    sock.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
                } else {
                    sock.write(`PREWARM_OK_${text}`);
                }
            });
        });

        await Promise.all([
            new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => liveServer.listen(0, '127.0.0.1', () => res()))
        ]);
        const blackholePort = (blackholeServer.address() as net.AddressInfo).port;
        const livePort = (liveServer.address() as net.AddressInfo).port;

        try {
            assert.strictEqual(await relay.startRelay(listenPort, blackholePort, [blackholePort, livePort]), true);
            const client = new net.Socket();
            const resp = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    // Hold connection idle (0 bytes sent) past firstResponseTimeoutMs + L7 probe
                    const waitTimer = setInterval(() => {
                        if (relay.getRelayInfo().targetPort === livePort) {
                            clearInterval(waitTimer);
                            client.write('PING');
                        }
                    }, 50);
                    setTimeout(() => clearInterval(waitTimer), 5000);
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString('utf8'));
                });
                client.on('error', reject);
            });
            assert.strictEqual(resp, 'PREWARM_OK_PING');
            assert.strictEqual(relay.getRelayInfo().targetPort, livePort);
        } finally {
            await relay.stopRelay();
            for (const s of [...blackholeSockets, ...liveSockets]) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => blackholeServer.close(() => res())),
                new Promise<void>((res) => liveServer.close(() => res()))
            ]);
        }
    });

    test('IngressRelay aborts cleanly instead of replaying truncated payload when upload exceeds maxPreBufferBytes', async () => {
        const relay = IngressRelay.getInstance();
        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const failSockets: net.Socket[] = [];
        const delayedFailServer = net.createServer((sock) => {
            failSockets.push(sock);
            sock.on('data', () => {
                setTimeout(() => {
                    if (!sock.destroyed) {
                        sock.destroy();
                    }
                }, 80);
            });
        });

        let liveConnectionsCount = 0;
        const liveServer = net.createServer((sock) => {
            liveConnectionsCount++;
            sock.destroy();
        });

        await Promise.all([
            new Promise<void>((res) => delayedFailServer.listen(0, '127.0.0.1', () => res())),
            new Promise<void>((res) => liveServer.listen(0, '127.0.0.1', () => res()))
        ]);
        const failPort = (delayedFailServer.address() as net.AddressInfo).port;
        const livePort = (liveServer.address() as net.AddressInfo).port;

        try {
            assert.strictEqual(await relay.startRelay(listenPort, failPort, [failPort, livePort]), true);
            const client = new net.Socket();
            await new Promise<void>((resolve) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write(Buffer.alloc(300 * 1024, 0x41));
                });
                client.on('close', () => resolve());
                client.on('error', () => resolve());
            });
            assert.strictEqual(liveConnectionsCount, 0);
        } finally {
            await relay.stopRelay();
            for (const s of failSockets) {
                s.destroy();
            }
            await Promise.all([
                new Promise<void>((res) => delayedFailServer.close(() => res())),
                new Promise<void>((res) => liveServer.close(() => res()))
            ]);
        }
    });

    test('TunnelManager.hasKeeperForwardSpecChanged detects local or remote port drift accurately', () => {
        assert.deepStrictEqual(
            TunnelManager.hasKeeperForwardSpecChanged('', 7890, 7890),
            { changed: false, nextSpec: '7890->7890' }
        );
        assert.deepStrictEqual(
            TunnelManager.hasKeeperForwardSpecChanged('7890->7890', 7890, 7890),
            { changed: false, nextSpec: '7890->7890' }
        );
        assert.deepStrictEqual(
            TunnelManager.hasKeeperForwardSpecChanged('7890->7890', 7897, 7890),
            { changed: true, nextSpec: '7897->7890' }
        );
        assert.deepStrictEqual(
            TunnelManager.hasKeeperForwardSpecChanged('7890->7890', 7890, 17890),
            { changed: true, nextSpec: '7890->17890' }
        );
    });

    test('escapeHtml safely neutralizes HTML and attribute injection vectors', () => {
        assert.strictEqual(
            escapeHtml('<script>alert("x") & \'y\'</script>'),
            '&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;'
        );
    });

    test('TunnelManager.parseSshConfigGOutput canonicalizes multiple SSH aliases for the same physical host', () => {
        const sshG1 = 'user example-user\nhostname 192.0.2.10\nport 2222\n';
        const sshG2 = 'User EXAMPLE-USER\nHostName 192.0.2.10\nPort 2222\n';
        assert.strictEqual(
            TunnelManager.parseSshConfigGOutput(sshG1, 'remote-host'),
            'example-user@192.0.2.10:2222'
        );
        assert.strictEqual(
            TunnelManager.parseSshConfigGOutput(sshG2, 'remote-host-lan'),
            'example-user@192.0.2.10:2222'
        );
        assert.strictEqual(
            TunnelManager.parseSshConfigGOutput('', 'FallbackAlias'),
            'fallbackalias'
        );
    });

    test('TunnelManager.discoverLocalProxyPort respects socks5 proxyType', async () => {
        const socksSockets: net.Socket[] = [];
        const socksServer = net.createServer((sock) => {
            socksSockets.push(sock);
            sock.once('data', (buf) => {
                if (buf[0] === 0x05) {
                    sock.write(Buffer.from([0x05, 0x00]));
                } else {
                    sock.destroy();
                }
            });
        });
        await new Promise<void>((res) => socksServer.listen(0, '127.0.0.1', () => res()));
        const socksPort = (socksServer.address() as net.AddressInfo).port;

        // Bind a closed/unreachable preferred port so discovery scans candidatePorts
        const tmp = net.createServer();
        await new Promise<void>((res) => tmp.listen(0, '127.0.0.1', () => res()));
        const deadPort = (tmp.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmp.close(() => res()));

        try {
            const discovered = await TunnelManager.discoverLocalProxyPort(deadPort, 'socks5', [socksPort]);
            assert.strictEqual(discovered, socksPort);
        } finally {
            for (const s of socksSockets) {
                s.destroy();
            }
            await new Promise<void>((res) => socksServer.close(() => res()));
        }
    });

    test('IngressRelay cools down blackhole candidate so subsequent requests bypass it immediately', async function (this: Mocha.Context) {
        this.timeout(10000);
        const relay = IngressRelay.getInstance();
        let blackholeHits = 0;
        const blackholeSockets: net.Socket[] = [];
        const blackholeServer = net.createServer((sock) => {
            blackholeHits++;
            blackholeSockets.push(sock);
            sock.resume();
            // Half-open blackhole: never sends any data back
        });

        const healthySockets: net.Socket[] = [];
        const healthyServer = net.createServer((sock) => {
            healthySockets.push(sock);
            sock.on('data', () => {
                sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            });
        });

        await new Promise<void>((res) => blackholeServer.listen(0, '127.0.0.1', () => res()));
        await new Promise<void>((res) => healthyServer.listen(0, '127.0.0.1', () => res()));
        const blackholePort = (blackholeServer.address() as net.AddressInfo).port;
        const healthyPort = (healthyServer.address() as net.AddressInfo).port;

        const tmpListen = net.createServer();
        await new Promise<void>((res) => tmpListen.listen(0, '127.0.0.1', () => res()));
        const listenPort = (tmpListen.address() as net.AddressInfo).port;
        await new Promise<void>((res) => tmpListen.close(() => res()));

        const sendConnect = () => new Promise<string>((resolve, reject) => {
            const client = net.connect(listenPort, '127.0.0.1', () => {
                client.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
            });
            client.setTimeout(5000);
            client.once('data', (d) => {
                client.destroy();
                resolve(d.toString());
            });
            client.once('error', reject);
            client.once('timeout', () => {
                client.destroy();
                reject(new Error('timeout'));
            });
        });

        try {
            assert.strictEqual(await relay.startRelay(listenPort, blackholePort, [blackholePort, healthyPort]), true);

            // First request hits blackholePort, fails over to healthyPort, and places blackholePort on cooldown
            const res1 = await sendConnect();
            assert.ok(res1.includes('200 Connection Established'));
            const hitsAfterFirst = blackholeHits;
            assert.ok(hitsAfterFirst >= 1);

            // Force targetPort back to blackholePort to simulate a stale preference; cooldown should still push healthyPort first
            relay.updateTargetPort(blackholePort);
            const t0 = Date.now();
            const res2 = await sendConnect();
            const elapsedMs = Date.now() - t0;
            assert.ok(res2.includes('200 Connection Established'));
            assert.strictEqual(blackholeHits, hitsAfterFirst, 'Cooled-down blackhole port should not be hit again');
            assert.ok(elapsedMs < 800, `Expected fast bypass via healthy port, took ${elapsedMs}ms`);
        } finally {
            await relay.stopRelay();
            for (const s of [...blackholeSockets, ...healthySockets]) {
                s.destroy();
            }
            await new Promise<void>((res) => blackholeServer.close(() => res()));
            await new Promise<void>((res) => healthyServer.close(() => res()));
        }
    });

    test('TunnelManager.parseKeeperForwardSpec and isKeeperSpecMatching validate keeper port bindings', () => {
        const matchingCmd = 'ssh.exe -F C:\\Users\\example-user\\.ssh\\config.wormhole.keeper -N -T -R 7898:127.0.0.1:7895 remote-host';
        const attachedCmd = 'ssh -N -T -R7898:localhost:7895 remote-host';
        const boundAddrCmd = 'ssh -N -T -R 127.0.0.1:7898:127.0.0.1:7895 remote-host';
        const staleCmd = 'ssh.exe -F C:\\Users\\example-user\\.ssh\\config.wormhole.keeper -N -T -R 7893:127.0.0.1:7895 remote-host';
        const wrongLocalCmd = 'ssh.exe -N -T -R 7898:127.0.0.1:7890 remote-host';

        assert.deepStrictEqual(TunnelManager.parseKeeperForwardSpec(matchingCmd), { remotePort: 7898, localPort: 7895 });
        assert.deepStrictEqual(TunnelManager.parseKeeperForwardSpec(attachedCmd), { remotePort: 7898, localPort: 7895 });
        assert.deepStrictEqual(TunnelManager.parseKeeperForwardSpec(boundAddrCmd), { remotePort: 7898, localPort: 7895 });

        assert.strictEqual(
            TunnelManager.isKeeperSpecMatching(TunnelManager.parseKeeperForwardSpec(matchingCmd) ?? undefined, 7895, 7895),
            true
        );
        assert.strictEqual(
            TunnelManager.isKeeperSpecMatching(TunnelManager.parseKeeperForwardSpec(staleCmd) ?? undefined, 7895, 7895),
            false
        );
        assert.strictEqual(
            TunnelManager.isKeeperSpecMatching(TunnelManager.parseKeeperForwardSpec(wrongLocalCmd) ?? undefined, 7895, 7895),
            false
        );

        const parsedKeeper = TunnelManager.parseSshCommandDestination(
            'ssh.exe -F C:\\Users\\example-user\\.ssh\\config.wormhole.keeper -N -T -R 7898:127.0.0.1:7895 remote-host'
        );
        assert.deepStrictEqual(parsedKeeper, { host: 'remote-host', isKeeper: true });
    });

    test('IngressRelay absorbs transient EADDRINUSE during peer teardown and binds once port is released', async function (this: Mocha.Context) {
        this.timeout(10000);
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const peerOccupier = net.createServer((sock) => sock.destroy());
        await new Promise<void>((res) => peerOccupier.listen(listenPort, '127.0.0.1', () => res()));

        const targetServer = net.createServer((sock) => {
            sock.on('data', (d) => sock.write(`HANDOVER_OK_${d.toString()}`));
        });
        await new Promise<void>((res) => targetServer.listen(0, '127.0.0.1', () => res()));
        const targetPort = (targetServer.address() as net.AddressInfo).port;

        // Release listenPort after ~180ms to simulate closing peer IDE releasing socket
        const releaseTimer = setTimeout(() => {
            peerOccupier.close();
        }, 180);

        try {
            const started = await relay.startRelay(listenPort, targetPort, [targetPort]);
            assert.strictEqual(started, true);
            assert.strictEqual(relay.isRelaying(), true);

            const client = new net.Socket();
            const response = await new Promise<string>((resolve, reject) => {
                client.connect(listenPort, '127.0.0.1', () => {
                    client.write('PING');
                });
                client.on('data', (chunk) => {
                    client.destroy();
                    resolve(chunk.toString());
                });
                client.on('error', reject);
            });
            assert.strictEqual(response, 'HANDOVER_OK_PING');
        } finally {
            clearTimeout(releaseTimer);
            await relay.stopRelay();
            await new Promise<void>((res) => peerOccupier.close(() => res()));
            await new Promise<void>((res) => targetServer.close(() => res()));
        }
    });

    test('IngressRelay absorbs ~650ms EADDRINUSE reload handoff window and binds once port is released', async function (this: Mocha.Context) {
        this.timeout(10000);
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const peerOccupier = net.createServer((sock) => sock.destroy());
        await new Promise<void>((res) => peerOccupier.listen(listenPort, '127.0.0.1', () => res()));

        const targetPort = await getFreePort();

        // Release listenPort after ~650ms (exceeding the old 450ms retry budget and 500ms stopRelayInternal timeout)
        const releaseTimer = setTimeout(() => {
            peerOccupier.close();
        }, 650);

        try {
            const started = await relay.startRelay(listenPort, targetPort, [targetPort]);
            assert.strictEqual(started, true);
            assert.strictEqual(relay.isRelaying(), true);
        } finally {
            clearTimeout(releaseTimer);
            await relay.stopRelay();
            await new Promise<void>((res) => peerOccupier.close(() => res()));
        }
    });

    test('IngressRelay.stopRelay resolves promptly with open idle client sockets and allows restart', async function (this: Mocha.Context) {
        this.timeout(10000);
        const relay = IngressRelay.getInstance();

        const getFreePort = async (): Promise<number> => {
            const s = net.createServer();
            await new Promise<void>((res) => s.listen(0, '127.0.0.1', () => res()));
            const p = (s.address() as net.AddressInfo).port;
            await new Promise<void>((res) => s.close(() => res()));
            return p;
        };

        const listenPort = await getFreePort();
        const targetPort = await getFreePort();
        const idleClient = new net.Socket();

        try {
            assert.strictEqual(await relay.startRelay(listenPort, targetPort, [targetPort]), true);
            await new Promise<void>((resolve, reject) => {
                idleClient.connect(listenPort, '127.0.0.1', () => resolve());
                idleClient.once('error', reject);
            });

            const t0 = Date.now();
            await relay.stopRelay();
            const elapsedMs = Date.now() - t0;
            assert.ok(elapsedMs < 1000, `stopRelay should not deadlock on open client sockets, took ${elapsedMs}ms`);
            assert.strictEqual(relay.isRelaying(), false);

            // Verify transitionChain is unblocked and subsequent startRelay succeeds
            assert.strictEqual(await relay.startRelay(listenPort, targetPort, [targetPort]), true);
            assert.strictEqual(relay.isRelaying(), true);
        } finally {
            idleClient.destroy();
            await relay.stopRelay();
        }
    });

    test('TunnelManager.parseSshCommandDestination ignores ProxyJump ssh -W transport commands', () => {
        assert.strictEqual(
            TunnelManager.parseSshCommandDestination('ssh -W [remote-host]:22 bastion-host'),
            null
        );
        assert.strictEqual(
            TunnelManager.parseSshCommandDestination('ssh.exe -Wremote-host:22 bastion-host'),
            null
        );
    });

    test('Provisioner.formatProxyEnvContent uses socks5h:// for SOCKS5 and http:// for HTTP', () => {
        const socksEnv = Provisioner.formatProxyEnvContent('127.0.0.1', 7895, 'socks5');
        assert.strictEqual(socksEnv.includes('export http_proxy="socks5h://127.0.0.1:7895"'), true);
        assert.strictEqual(socksEnv.includes('export https_proxy="socks5h://127.0.0.1:7895"'), true);
        assert.strictEqual(socksEnv.includes('export all_proxy="socks5h://127.0.0.1:7895"'), true);
        assert.strictEqual(socksEnv.includes('http://'), false);

        const httpEnv = Provisioner.formatProxyEnvContent('127.0.0.1', 7895, 'http');
        assert.strictEqual(httpEnv.includes('export http_proxy="http://127.0.0.1:7895"'), true);
        assert.strictEqual(httpEnv.includes('export all_proxy="http://127.0.0.1:7895"'), true);
    });

    test('TunnelManager.writeKeeperSshConfig writes sanitized config atomically and avoids redundant rewrites', () => {
        const os = require('os');
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wormhole-keeper-cfg-'));
        try {
            const mainCfgPath = path.join(tempDir, 'config');
            fs.writeFileSync(
                mainCfgPath,
                [
                    'Include config.wormhole',
                    'Host remote-host',
                    '    HostName 192.0.2.10',
                    '    User example-user',
                    '    RemoteForward 7895 127.0.0.1:7895',
                    '    ControlMaster auto'
                ].join('\n'),
                'utf-8'
            );

            const keeperPath1 = TunnelManager.writeKeeperSshConfig(mainCfgPath, tempDir);
            assert.ok(keeperPath1 && fs.existsSync(keeperPath1));
            const content = fs.readFileSync(keeperPath1, 'utf-8');
            assert.strictEqual(content.includes('config.wormhole'), false);
            assert.strictEqual(content.includes('RemoteForward'), false);
            assert.strictEqual(content.includes('ControlMaster'), false);
            assert.strictEqual(content.includes('HostName 192.0.2.10'), true);

            const mtime1 = fs.statSync(keeperPath1).mtimeMs;
            const keeperPath2 = TunnelManager.writeKeeperSshConfig(mainCfgPath, tempDir);
            assert.strictEqual(keeperPath2, keeperPath1);
            assert.strictEqual(fs.statSync(keeperPath1).mtimeMs, mtime1, 'Unchanged config should not be rewritten');

            const leftovers = fs.readdirSync(tempDir).filter((f) => f.endsWith('.tmp'));
            assert.strictEqual(leftovers.length, 0);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

