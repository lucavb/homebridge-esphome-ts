import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { EMPTY, of, Subject, throwError } from 'rxjs';
import { EspDevice, EspSocket } from 'esphome-ts';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { EsphomePlatform } from './platform.js';
import type { AccessoryRegistry, AccessoryRegistryDeps } from './accessoryRegistry.js';
import { startDeviceSession } from './deviceSession.js';
import type { DeviceSession, DeviceSessionDeps, DeviceTransportConfig } from './deviceSession.js';
import { createFakeEspDevice } from './testing/fakeEspDevice.js';
import { createFakeDeviceSession } from './testing/fakeDeviceSession.js';
import type { FakeDeviceSession } from './testing/fakeDeviceSession.js';
import { FakePlatformAccessory } from './testing/hapFakes.js';

type StartSession = (config: DeviceTransportConfig, deps: DeviceSessionDeps) => DeviceSession;
type CreateRegistry = (deps: AccessoryRegistryDeps) => AccessoryRegistry;

/** mDNS discovery is mocked so the config/discovery merge can be exercised without a socket. */
const discovery = vi.hoisted(() => ({
    discoverDevices: vi.fn(),
}));

vi.mock('./discovery.js', () => ({ discoverDevices: discovery.discoverDevices }));

const createFakeLogging = () => {
    const base = vi.fn();
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const debug = vi.fn();
    const log = Object.assign(base, { info, warn, error, debug }) as unknown as Logging;
    return { log, base, info, warn, error, debug };
};

const createFakeApi = () => {
    const callbacks = new Map<string, Array<(...args: unknown[]) => void>>();
    const on = vi.fn((event: string, callback: (...args: unknown[]) => void) => {
        callbacks.set(event, [...(callbacks.get(event) ?? []), callback]);
    });
    const storagePath = vi.fn(() => '/homebridge/storage');
    const api = { on, user: { storagePath } } as unknown as API;
    const didFinishLaunching = () => callbacks.get('didFinishLaunching')?.forEach((callback) => callback());
    const shutdown = () => callbacks.get('shutdown')?.forEach((callback) => callback());
    return { api, on, storagePath, didFinishLaunching, shutdown };
};

interface FakeRegistry extends AccessoryRegistry {
    readonly restore: Mock;
    readonly bind: Mock;
    readonly stop: Mock;
}

const createFakeRegistry = (): FakeRegistry => ({ restore: vi.fn(), bind: vi.fn(), stop: vi.fn() });

interface SessionCall {
    readonly config: DeviceTransportConfig;
    readonly deps: DeviceSessionDeps;
}

interface PlatformSetupOptions {
    devices?: unknown[];
    blacklist?: unknown;
    debug?: boolean;
    discover?: boolean;
    discoveryTimeout?: number;
    retryAfter?: number;
}

const createPlatform = (options: PlatformSetupOptions = {}) => {
    const logging = createFakeLogging();
    const apiSpies = createFakeApi();
    const sessions: FakeDeviceSession[] = [];
    const calls: SessionCall[] = [];
    const startSession = vi.fn((config: DeviceTransportConfig, deps: DeviceSessionDeps): DeviceSession => {
        const fake = createFakeDeviceSession();
        sessions.push(fake);
        calls.push({ config, deps });
        return fake.session;
    });
    const registry = createFakeRegistry();
    let registryDeps: AccessoryRegistryDeps | undefined;
    const createRegistry = vi.fn((deps: AccessoryRegistryDeps): AccessoryRegistry => {
        registryDeps = deps;
        return registry;
    });
    const config = {
        blacklist: [],
        ...options,
    } as unknown as PlatformConfig;
    const platform = new EsphomePlatform(
        logging.log,
        config,
        apiSpies.api,
        startSession as unknown as StartSession,
        createRegistry as unknown as CreateRegistry,
    );
    return {
        platform,
        config,
        startSession,
        calls,
        sessions,
        registry,
        createRegistry,
        registryDeps: () => registryDeps,
        ...logging,
        ...apiSpies,
    };
};

beforeEach(() => {
    discovery.discoverDevices.mockReset();
});

describe('EsphomePlatform', () => {
    it('logs "starting esphome" and registers the lifecycle callbacks via api.on', () => {
        const { base, on } = createPlatform();

        expect(base).toHaveBeenCalledWith('starting esphome');
        expect(on).toHaveBeenCalledWith('didFinishLaunching', expect.anything());
        expect(on).toHaveBeenCalledWith('shutdown', expect.anything());
    });

    it('logs an error and empties the devices array when neither devices nor discovery are configured', () => {
        const { config, error } = createPlatform();

        expect(error).toHaveBeenCalledWith(expect.stringContaining('did not specify a devices array'));
        expect((config as { devices?: unknown[] }).devices).toEqual([]);
    });

    it('warns and ignores a non-array blacklist', () => {
        const { warn, registryDeps } = createPlatform({ blacklist: 42 });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"blacklist" configuration must be an array'));
        expect(registryDeps()?.blacklist.size).toBe(0);
    });

    it('passes only the string entries of the blacklist to the registry', () => {
        const { registryDeps } = createPlatform({ blacklist: ['office-light', 42, 'office-fan'] });

        const deps = registryDeps();
        expect(deps?.blacklist.has('office-light')).toBe(true);
        expect(deps?.blacklist.has('office-fan')).toBe(true);
        expect(deps?.blacklist.size).toBe(2);
    });

    it('constructs the registry with the api, log, blacklist, and debug flag', () => {
        const { log, api, registryDeps } = createPlatform({ debug: true });

        const deps = registryDeps();
        expect(deps?.api).toBe(api);
        expect(deps?.log).toBe(log);
        expect(deps?.debug).toBe(true);
    });

    it('starts one session per resolved Device, passing the transport config and log', () => {
        const { didFinishLaunching, calls, startSession } = createPlatform({
            devices: [
                { host: 'esp-one.local', password: 'secret', port: 6053, encryptionKey: 'key', retryAfter: 2000 },
            ],
        });

        didFinishLaunching();

        expect(startSession).toHaveBeenCalledTimes(1);
        expect(calls[0]?.config).toMatchObject({
            host: 'esp-one.local',
            password: 'secret',
            port: 6053,
            encryptionKey: 'key',
            retryAfter: 2000,
            invertFanDirection: false,
        });
        expect(calls[0]?.deps.log).toBeDefined();
    });

    it('passes a debug writer only when debug is enabled', () => {
        const withDebug = createPlatform({ devices: [{ host: 'esp-one.local' }], debug: true });
        withDebug.didFinishLaunching();
        expect(typeof withDebug.calls[0]?.deps.writeDebugDump).toBe('function');

        const withoutDebug = createPlatform({ devices: [{ host: 'esp-one.local' }] });
        withoutDebug.didFinishLaunching();
        expect(withoutDebug.calls[0]?.deps.writeDebugDump).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('passes Homebridge storage to the debug writer', async () => {
        const path = await fs.mkdtemp(join(tmpdir(), 'esphome-platform-test-'));
        try {
            const platform = createPlatform({ devices: [{ host: 'esp-one.local' }], debug: true });
            platform.storagePath.mockReturnValue(path);
            platform.didFinishLaunching();
            const frames = new Subject<{ type: number; payload: Uint8Array }>();
            const socket = Object.create(EspSocket.prototype) as EspSocket;
            Object.defineProperty(socket, 'espData$', { value: frames.asObservable() });
            const device = Object.create(EspDevice.prototype) as EspDevice;
            Object.defineProperty(device, 'socket', { value: socket });
            const onError = vi.fn();
            const subscription = platform.calls[0]?.deps.writeDebugDump?.('esp-one.local', device, onError);
            frames.next({ type: 1, payload: new Uint8Array([1]) });
            await vi.waitFor(async () => {
                expect(await fs.readdir(join(path, 'homebridge-esphome', 'debug'))).toHaveLength(1);
            });
            expect(platform.storagePath).toHaveBeenCalled();
            expect(onError).not.toHaveBeenCalled();
            subscription?.unsubscribe();
            platform.shutdown();
        } finally {
            await fs.rm(path, { recursive: true, force: true });
        }
    });

    it('merges a discovered Device with its configured entry and uses the resolved address', () => {
        discovery.discoverDevices.mockReturnValue(of({ host: 'esp-one.local', address: '10.0.0.5' }));
        const { didFinishLaunching, calls } = createPlatform({
            discover: true,
            devices: [{ host: 'esp-one.local', encryptionKey: 'key' }],
        });

        didFinishLaunching();

        expect(calls[0]?.config).toMatchObject({ host: '10.0.0.5', encryptionKey: 'key' });
        expect(discovery.discoverDevices).toHaveBeenCalledWith(5_000, expect.anything());
    });

    it('binds a discovered Device that has no configured entry', () => {
        discovery.discoverDevices.mockReturnValue(of({ host: 'esp-one.local', address: '10.0.0.9' }));
        const { didFinishLaunching, calls } = createPlatform({ discover: true, devices: [] });

        didFinishLaunching();

        expect(calls[0]?.config).toMatchObject({
            host: '10.0.0.9',
            retryAfter: 90000,
            invertFanDirection: false,
        });
    });

    it('binds a configured Device that discovery did not find', () => {
        discovery.discoverDevices.mockReturnValue(EMPTY);
        const { didFinishLaunching, calls } = createPlatform({
            discover: true,
            devices: [{ host: 'conf.local', port: 7000 }],
        });

        didFinishLaunching();

        expect(calls[0]?.config).toMatchObject({ host: 'conf.local', port: 7000 });
    });

    it('logs a discovery stream failure without an unhandled RxJS error', async () => {
        const failure = new Error('discovery failed');
        discovery.discoverDevices.mockReturnValue(throwError(() => failure));
        const { didFinishLaunching, error, shutdown } = createPlatform({ discover: true, devices: [] });

        didFinishLaunching();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(error).toHaveBeenCalledWith(expect.stringContaining('discover'), failure);
        shutdown();
    });

    it.each(['stream', 'constructor'] as const)(
        'runs remaining configured devices after a discovery %s failure',
        (failurePoint) => {
            const failure = new Error('discovery failed');
            const source = new Subject<{ host: string; address: string }>();
            if (failurePoint === 'constructor') {
                discovery.discoverDevices.mockImplementation(() => {
                    throw failure;
                });
            } else {
                discovery.discoverDevices.mockReturnValue(source);
            }
            const platform = createPlatform({
                discover: true,
                devices: [{ host: 'found.local' }, { host: 'remaining.local' }],
            });

            platform.didFinishLaunching();
            if (failurePoint === 'stream') {
                source.next({ host: 'found.local', address: '10.0.0.5' });
                source.error(failure);
            }

            expect(platform.calls.map(({ config }) => config.host)).toEqual(
                failurePoint === 'stream' ? ['10.0.0.5', 'remaining.local'] : ['found.local', 'remaining.local'],
            );
            expect(platform.error).toHaveBeenCalledWith(expect.stringContaining('discover'), failure);
            platform.shutdown();
        },
    );

    it('logs session setup failures without an unhandled RxJS error', async () => {
        const failure = new Error('session setup failed');
        const platform = createPlatform({ devices: [{ host: 'esp-one.local' }] });
        platform.startSession.mockImplementation(() => {
            throw failure;
        });

        platform.didFinishLaunching();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(platform.error).toHaveBeenCalledWith(expect.stringContaining('configure'), failure);
        platform.shutdown();
    });

    it.each(['start', 'bind'] as const)(
        'isolates a %s failure and continues processing discovered and configured devices',
        (failurePoint) => {
            const source = new Subject<{ host: string; address: string }>();
            discovery.discoverDevices.mockReturnValue(source);
            const platform = createPlatform({ discover: true, devices: [{ host: 'configured.local' }] });
            const failure = new Error(`${failurePoint} failed`);
            const failedSession = createFakeDeviceSession();
            const failedStop = vi.spyOn(failedSession.session, 'stop');
            if (failurePoint === 'start') {
                platform.startSession.mockImplementationOnce(() => {
                    throw failure;
                });
            } else {
                platform.startSession.mockImplementationOnce(() => {
                    platform.sessions.push(failedSession);
                    return failedSession.session;
                });
                platform.registry.bind.mockImplementationOnce(() => {
                    throw failure;
                });
            }

            platform.didFinishLaunching();
            source.next({ host: 'one.local', address: 'one.local' });
            expect(source.observed).toBe(true);
            if (failurePoint === 'bind') {
                expect(platform.sessions[0]?.stopCount()).toBe(1);
            }
            source.next({ host: 'two.local', address: 'two.local' });
            source.complete();

            expect(platform.startSession.mock.calls.map(([config]) => config.host)).toEqual([
                'one.local',
                'two.local',
                'configured.local',
            ]);
            expect(platform.error).toHaveBeenCalledWith(expect.stringContaining('configure'), failure);
            expect(platform.registry.bind).toHaveBeenCalledTimes(failurePoint === 'start' ? 2 : 3);
            platform.shutdown();
            expect(platform.sessions.every((session) => session.stopCount() === 1)).toBe(true);
            expect(failedStop).toHaveBeenCalledTimes(failurePoint === 'bind' ? 1 : 0);
        },
    );

    it('continues configured intake after a real session fails partway through setup', () => {
        const platform = createPlatform({ devices: [{ host: 'one.local' }, { host: 'two.local' }] });
        const failedDevice = createFakeEspDevice();
        const healthyDevice = createFakeEspDevice();
        const failure = new Error('retry setup failed');
        vi.spyOn(failedDevice, 'provideRetryObservable').mockImplementation(() => {
            throw failure;
        });
        platform.startSession.mockImplementation((config, deps) =>
            startDeviceSession(config, {
                ...deps,
                createDevice: () => (config.host === 'one.local' ? failedDevice : healthyDevice),
            }),
        );

        platform.didFinishLaunching();

        expect(platform.startSession.mock.calls.map(([config]) => config.host)).toEqual(['one.local', 'two.local']);
        expect(failedDevice.terminateCount).toBe(1);
        expect(failedDevice.error$.observed).toBe(false);
        expect(platform.registry.bind).toHaveBeenCalledTimes(1);
        expect(platform.error).toHaveBeenCalledWith(expect.stringContaining('one.local'), failure);
        platform.shutdown();
        expect(failedDevice.terminateCount).toBe(1);
        expect(healthyDevice.terminateCount).toBe(1);
    });

    it('starts Discovery with the configured timeout', () => {
        discovery.discoverDevices.mockReturnValue(EMPTY);
        createPlatform({ discover: true, discoveryTimeout: 1234 }).didFinishLaunching();

        expect(discovery.discoverDevices).toHaveBeenCalledWith(1234, expect.anything());
    });

    it('hands the resolved Device config and its session to the registry', () => {
        const { didFinishLaunching, registry, sessions, calls } = createPlatform({
            devices: [{ host: 'esp-one.local' }],
        });

        didFinishLaunching();

        expect(registry.bind).toHaveBeenCalledTimes(1);
        expect(registry.bind.mock.calls[0]?.[0]).toMatchObject({ host: 'esp-one.local' });
        expect(registry.bind.mock.calls[0]?.[1]).toBe(sessions[0]?.session);
        expect(calls).toHaveLength(1);
    });

    it('delegates cached Accessories to the registry', () => {
        const { platform, registry } = createPlatform();
        const cached = new FakePlatformAccessory('cached-component', 'uuid-cached-component');

        platform.configureAccessory(cached as unknown as PlatformAccessory);

        expect(registry.restore).toHaveBeenCalledWith(cached);
    });

    it('stops every session and the registry on shutdown', () => {
        const { didFinishLaunching, sessions, registry, shutdown } = createPlatform({
            devices: [{ host: 'esp-one.local' }, { host: 'esp-two.local' }],
        });
        didFinishLaunching();

        shutdown();

        expect(sessions[0]?.stopCount()).toBe(1);
        expect(sessions[1]?.stopCount()).toBe(1);
        expect(registry.stop).toHaveBeenCalledTimes(1);
    });
});
