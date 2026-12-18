import { afterEach, describe, expect, it, vi } from 'vitest';
import type Bonjour from 'bonjour-hap';
import type { Bonjour as BonjourInstance, BonjourFindOptions, BonjourService, Browser } from 'bonjour-hap';
import type { Logging } from 'homebridge';
import dgram from 'node:dgram';
import type { EventEmitter } from 'node:events';
import { take } from 'rxjs';
import { discoverDevices } from './discovery.js';

// Private bonjour-hap internals, verified against 3.11.1 (package.json allows
// ^3.11.0) — re-verify these reach-ins when upgrading.
type InternalBrowser = Browser & { _onresponse: ((...args: unknown[]) => void) | null };
type InternalBonjour = BonjourInstance & {
    _browsers: Set<InternalBrowser>;
    _server: { mdns: EventEmitter & { destroy: (cb?: () => void) => void; query: () => void } };
};

const state = vi.hoisted(() => ({
    instances: [] as (BonjourInstance & { _destroyed?: boolean })[],
    findError: undefined as Error | undefined,
    emitSynchronously: false,
    browsers: [] as Browser[],
    closed: [] as Promise<void>[],
    queryHook: undefined as ((instance: InternalBonjour) => void) | undefined,
}));

// Use the actual Bonjour implementation and UDP socket. Inject only what
// bonjour-hap cannot produce in-process: a throwing find(), a throwing initial
// query (real send failures surface asynchronously, if at all), and one
// synchronous service delivery inside find() — real 'up' events always arrive
// on a later tick, so that delivery exercises the observable's
// synchronous-closure contract.
vi.mock('bonjour-hap', async (importOriginal) => {
    const actual = await importOriginal<{ default: typeof Bonjour }>();
    return {
        default: class extends actual.default {
            constructor() {
                super();
                state.instances.push(this);
                // Observe the real multicast-dns socket's close callback, without replacing it.
                const mdns = (this as unknown as InternalBonjour)._server.mdns;
                if (state.queryHook) {
                    vi.spyOn(mdns, 'query').mockImplementation(() =>
                        state.queryHook?.(this as unknown as InternalBonjour),
                    );
                }
                const destroy = mdns.destroy.bind(mdns);
                state.closed.push(
                    new Promise<void>((resolve) => {
                        vi.spyOn(mdns, 'destroy').mockImplementation((callback) =>
                            destroy(() => {
                                callback?.();
                                resolve();
                            }),
                        );
                    }),
                );
                const find = this.find.bind(this) as (
                    options: BonjourFindOptions,
                    callback: (s: BonjourService) => void,
                ) => Browser;
                vi.spyOn(this as BonjourInstance, 'find').mockImplementation(((
                    options: BonjourFindOptions,
                    callback: (s: BonjourService) => void,
                ) => {
                    if (state.findError) throw state.findError;
                    const browser = find(options, callback);
                    state.browsers.push(browser);
                    if (state.emitSynchronously) {
                        state.emitSynchronously = false;
                        callback({
                            name: 'test',
                            fqdn: 'test._esphomelib._tcp.local',
                            type: 'esphomelib',
                            subtypes: [],
                            protocol: 'tcp',
                            host: 'test.local',
                            port: 6053,
                            addresses: [],
                            referer: { address: '127.0.0.1', family: 'IPv4', port: 5353, size: 0 },
                        });
                    }
                    return browser;
                }) as BonjourInstance['find']);
            }
        },
    };
});

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logging;

afterEach(() => {
    vi.clearAllMocks();
    for (const instance of state.instances) {
        if (!instance._destroyed) instance.destroy();
    }
    state.instances.length = 0;
    state.browsers.length = 0;
    state.closed.length = 0;
    state.findError = undefined;
    state.emitSynchronously = false;
    state.queryHook = undefined;
});

describe('discovery Bonjour resources', () => {
    it('does not allocate Bonjour without a subscription', () => {
        discoverDevices(5_000, log);
        expect(state.instances).toHaveLength(0);
    });

    it('destroys an allocated Bonjour if find throws and forwards the error', async () => {
        const failure = new Error('find failed');
        const error = vi.fn();
        state.findError = failure;
        discoverDevices(5_000, log).subscribe({ error });
        expect(error).toHaveBeenCalledWith(failure);
        expect(state.instances).toHaveLength(1);
        expect(state.instances[0]._destroyed).toBe(true);
        await state.closed[0];
    });

    it('cleans the registered browser and socket when its initial query throws', async () => {
        const failure = new Error('initial query failed');
        const error = vi.fn();
        const capture: {
            instance?: InternalBonjour;
            browser?: InternalBrowser;
            handler?: InternalBrowser['_onresponse'];
            registered?: number;
            listenerAttached?: boolean;
            socketClosed?: Promise<void>;
        } = {};
        const createSocket = dgram.createSocket;
        const socketSpy = vi.spyOn(dgram, 'createSocket').mockImplementation(((...args: unknown[]) => {
            const socket = Reflect.apply(createSocket, dgram, args) as dgram.Socket;
            capture.socketClosed = new Promise<void>((resolve) => socket.once('close', resolve));
            return socket;
        }) as typeof dgram.createSocket);
        state.queryHook = (instance) => {
            capture.instance = instance;
            capture.registered = instance._browsers.size;
            capture.browser = [...instance._browsers][0];
            capture.handler = capture.browser?._onresponse;
            capture.listenerAttached =
                !!capture.handler && instance._server.mdns.listeners('response').includes(capture.handler);
            throw failure;
        };

        // Bound both waits on this close: the assertion above and the
        // finally-destroy fallback below — a leaked socket must not hang the
        // suite for the full test timeout.
        const waitForClose = async (closed: Promise<void>) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    closed,
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error('UDP socket did not close')), 1_000);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        };

        try {
            const subscription = discoverDevices(5_000, log).subscribe({ error });
            expect(subscription.closed).toBe(true);
            expect(error).toHaveBeenCalledExactlyOnceWith(failure);
            expect(capture.registered).toBe(1);
            expect(capture.listenerAttached).toBe(true);
            expect(capture.browser).toBeDefined();
            expect(capture.handler).toBeTypeOf('function');
            expect(capture.instance?._browsers.size).toBe(0);
            expect(capture.browser?._onresponse).toBeNull();
            expect(capture.instance?._server.mdns.listeners('response')).not.toContain(capture.handler);
            expect(capture.socketClosed).toBeDefined();
            if (!capture.socketClosed) throw new Error('Bonjour did not create a UDP socket');
            await waitForClose(capture.socketClosed);
        } finally {
            socketSpy.mockRestore();
            for (const instance of state.instances) {
                if (!instance._destroyed) instance.destroy();
            }
            if (capture.socketClosed) await waitForClose(capture.socketClosed);
        }
    }, 4_000);

    it('owns separate real Bonjour instances for each subscription', async () => {
        const discovery = discoverDevices(5_000, log);
        const first = discovery.subscribe();
        const second = discovery.subscribe();
        try {
            expect(state.instances).toHaveLength(2);
            first.unsubscribe();
            expect(state.instances[0]._destroyed).toBe(true);
            expect(state.instances[1]._destroyed).not.toBe(true);
            expect(state.browsers).toHaveLength(2);
        } finally {
            first.unsubscribe();
            second.unsubscribe();
        }
        expect(state.instances[1]._destroyed).toBe(true);
        await Promise.all(state.closed);
    });

    it('tears down and completes at the timeout', async () => {
        const complete = vi.fn();
        await new Promise<void>((resolve) => {
            discoverDevices(20, log).subscribe({
                complete: () => {
                    complete();
                    resolve();
                },
            });
        });
        expect(complete).toHaveBeenCalledOnce();
        expect(state.instances[0]._destroyed).toBe(true);
        await state.closed[0];
    }, 2_000);

    it('handles a nested subscription and synchronous cancellation during find', async () => {
        const discovery = discoverDevices(5_000, log);
        state.emitSynchronously = true;
        let nested: ReturnType<typeof discovery.subscribe> | undefined;
        const first = discovery.pipe(take(1)).subscribe(() => {
            nested = discovery.subscribe();
        });
        try {
            expect(first.closed).toBe(true);
            expect(state.instances).toHaveLength(2);
            expect(state.instances[0]._destroyed).toBe(true);
            expect(state.instances[1]._destroyed).not.toBe(true);
            expect(nested?.closed).toBe(false);
        } finally {
            nested?.unsubscribe();
        }
        expect(state.instances[1]._destroyed).toBe(true);
        await Promise.all(state.closed);
    });

    it('destroys Bonjour when browser stop throws during unsubscribe', async () => {
        const subscription = discoverDevices(5_000, log).subscribe();
        const browser = state.browsers[0];
        // Once, not persistent: destroy() re-stops registered browsers, and a
        // persistently throwing stop would abort destroy before the socket
        // closes — the out-of-scope failure this commit defers.
        vi.spyOn(browser, 'stop').mockImplementationOnce(() => {
            throw new Error('stop failed');
        });
        expect(() => subscription.unsubscribe()).toThrow('stop failed');
        expect(state.instances[0]._destroyed).toBe(true);
        await state.closed[0];
    });
});
