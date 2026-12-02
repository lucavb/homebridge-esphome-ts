import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logging } from 'homebridge';
import { ok } from 'node:assert/strict';
import { concatWith, of } from 'rxjs';

import { discoverDevices } from './discovery.js';

const mockState = {
    options: undefined as unknown,
    initializeDeviceCallback: undefined as ((service: unknown) => void) | undefined,
    browser: { stopped: false },
    stop: vi.fn(),
    destroy: vi.fn(),
    findFailure: undefined as Error | undefined,
};

vi.mock('bonjour-hap', () => {
    class FakeBrowser {
        public stopped = false;
        public stop(): void {
            mockState.stop();
            this.stopped = true;
        }
    }

    class FakeBonjour {
        public find(options: unknown, initializeDeviceCallback: (service: unknown) => void): { stop: () => void } {
            if (mockState.findFailure !== undefined) {
                throw mockState.findFailure;
            }
            mockState.options = options;
            mockState.initializeDeviceCallback = initializeDeviceCallback;
            const browser = new FakeBrowser();
            mockState.browser = browser;
            return browser;
        }

        public destroy(): void {
            mockState.destroy();
        }
    }

    return { default: FakeBonjour };
});

const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
} as unknown as Logging;

const mdnsBaseRecord = {
    name: 'esp-device',
    fqdn: 'unnamed._esphomelib._tcp.local.',
    host: 'esp-device.local:0/0',
    referer: { address: '192.168.1.50', family: 'IPv4', port: 6053 },
    port: 6053,
    type: 'esphomelib',
    protocol: 'tcp',
    addresses: ['169.254.10.2', '192.168.1.50'],
    txt: {},
};

describe('discoverDevices', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        mockState.stop.mockReset();
        mockState.destroy.mockReset();
        mockState.findFailure = undefined;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** Dispatches one mDNS "service up" event, failing loudly if the browser never registered its callback. */
    const emitDiscoveredService = (record: Record<string, unknown>): void => {
        ok(mockState.initializeDeviceCallback, 'expected the bonjour find callback to be registered');
        mockState.initializeDeviceCallback({
            ...mdnsBaseRecord,
            ...record,
        });
    };

    it('registers DNS-SD discovery for the esphomelib mDNS type', () => {
        discoverDevices(1_000, log).subscribe();
        expect(mockState.options).toEqual({ type: 'esphomelib' });
    });

    it('maps mDNS records to device configs and excludes link-local IPv4 and the default port', () => {
        const next = vi.fn();
        const complete = vi.fn();
        discoverDevices(1_000, log).subscribe({ next, complete });

        emitDiscoveredService({
            addresses: ['169.254.10.2', '192.168.1.50'],
            port: 6053,
        });

        expect(next).toHaveBeenCalledWith({ host: 'esp-device.local:0/0', port: undefined, address: '192.168.1.50' });
        expect(log.info).toHaveBeenCalledWith('HAP Device discovered', 'esp-device');
    });

    it('passes through non-default ports and prefers IPv6 addresses over excluded link-local IPv4', () => {
        const next = vi.fn();
        discoverDevices(1_000, log).subscribe({ next });

        emitDiscoveredService({
            addresses: ['169.254.10.2', 'fd00::dead:beef'],
            port: 5555,
        });

        expect(next).toHaveBeenCalledWith({ host: 'esp-device.local:0/0', port: 5555, address: 'fd00::dead:beef' });
    });

    it('yields no address when no acceptable address exists', () => {
        const next = vi.fn();
        discoverDevices(1_000, log).subscribe({ next });

        emitDiscoveredService({ addresses: ['169.254.10.2'] });

        expect(next).toHaveBeenCalledWith({ host: 'esp-device.local:0/0', port: undefined, address: undefined });
    });

    it('emits every discovered device', () => {
        const next = vi.fn();
        discoverDevices(1_000, log).subscribe({ next });

        emitDiscoveredService({ name: 'esp-one' });
        emitDiscoveredService({ name: 'esp-two' });

        expect(next).toHaveBeenCalledTimes(2);
    });

    it('destroys Bonjour when browser setup throws', () => {
        const failure = new Error('find failed');
        mockState.findFailure = failure;
        const error = vi.fn();

        discoverDevices(1_000, log).subscribe({ error });

        expect(error).toHaveBeenCalledWith(failure);
        expect(mockState.destroy).toHaveBeenCalledTimes(1);
    });

    it('preserves a browser setup failure when Bonjour destruction also fails', () => {
        const failure = new Error('find failed');
        const destroyFailure = new Error('destroy failed');
        mockState.findFailure = failure;
        mockState.destroy.mockImplementation(() => {
            throw destroyFailure;
        });
        const error = vi.fn();

        discoverDevices(1_000, log).subscribe({ error });

        expect(error).toHaveBeenCalledWith(failure);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('destroy'), destroyFailure);
    });

    it('preserves a timer setup failure while attempting both cleanup operations', () => {
        const failure = new Error('timer setup failed');
        const stopFailure = new Error('stop failed');
        const destroyFailure = new Error('destroy failed');
        mockState.stop.mockImplementation(() => {
            throw stopFailure;
        });
        mockState.destroy.mockImplementation(() => {
            throw destroyFailure;
        });
        vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
            throw failure;
        });
        const error = vi.fn();

        discoverDevices(1_000, log).subscribe({ error });

        expect(error).toHaveBeenCalledWith(failure);
        expect(mockState.stop).toHaveBeenCalledTimes(1);
        expect(mockState.destroy).toHaveBeenCalledTimes(1);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('stop'), stopFailure);
        expect(log.error).toHaveBeenCalledWith(expect.stringContaining('destroy'), destroyFailure);
    });

    it.each([
        ['timeout', 'stop'],
        ['timeout', 'destroy'],
        ['timeout', 'both'],
        ['unsubscribe', 'stop'],
        ['unsubscribe', 'destroy'],
        ['unsubscribe', 'both'],
    ] as const)('contains teardown failures on %s when %s fails', (trigger, failurePoint) => {
        const stopFailure = new Error('stop failed');
        const destroyFailure = new Error('destroy failed');
        if (failurePoint !== 'destroy') {
            mockState.stop.mockImplementation(() => {
                throw stopFailure;
            });
        }
        if (failurePoint !== 'stop') {
            mockState.destroy.mockImplementation(() => {
                throw destroyFailure;
            });
        }
        const next = vi.fn();
        const complete = vi.fn();
        const subscription = discoverDevices(1_000, log).subscribe({ next, complete });

        expect(() => {
            if (trigger === 'timeout') {
                vi.advanceTimersByTime(1_000);
            } else {
                subscription.unsubscribe();
            }
        }).not.toThrow();

        expect(mockState.stop).toHaveBeenCalledTimes(1);
        expect(mockState.destroy).toHaveBeenCalledTimes(1);
        if (failurePoint !== 'destroy') {
            expect(log.error).toHaveBeenCalledWith(expect.stringContaining('stop'), stopFailure);
        } else {
            expect(mockState.browser.stopped).toBe(true);
        }
        if (failurePoint !== 'stop') {
            expect(log.error).toHaveBeenCalledWith(expect.stringContaining('destroy'), destroyFailure);
        }
        expect(log.error).toHaveBeenCalledTimes(failurePoint === 'both' ? 2 : 1);
        expect(complete).toHaveBeenCalledTimes(trigger === 'timeout' ? 1 : 0);
        emitDiscoveredService({ name: 'late' });
        vi.advanceTimersByTime(1_000);
        expect(next).not.toHaveBeenCalled();
        expect(mockState.stop).toHaveBeenCalledTimes(1);
        expect(mockState.destroy).toHaveBeenCalledTimes(1);
    });

    it('continues to configured-device fallback after timeout teardown failures', () => {
        mockState.stop.mockImplementation(() => {
            throw new Error('stop failed');
        });
        mockState.destroy.mockImplementation(() => {
            throw new Error('destroy failed');
        });
        const next = vi.fn();
        const complete = vi.fn();
        discoverDevices(1_000, log)
            .pipe(concatWith(of({ host: 'configured.local' })))
            .subscribe({ next, complete });

        expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
        expect(next).toHaveBeenCalledWith({ host: 'configured.local' });
        expect(complete).toHaveBeenCalledTimes(1);
    });

    it('stops the browser after the timeout and completes the observable', () => {
        const next = vi.fn();
        const complete = vi.fn();
        discoverDevices(1_000, log).subscribe({ next, complete });

        expect(mockState.browser.stopped).toBe(false);
        vi.advanceTimersByTime(1_000);

        expect(mockState.browser.stopped).toBe(true);
        expect(complete).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
    });

    it('stops the browser and destroys the bonjour instance on early unsubscribe, dropping late events', () => {
        const next = vi.fn();
        const complete = vi.fn();
        const subscription = discoverDevices(1_000, log).subscribe({ next, complete });

        emitDiscoveredService({ name: 'esp-early' });
        subscription.unsubscribe();

        expect(mockState.browser.stopped).toBe(true);
        expect(mockState.destroy).toHaveBeenCalledTimes(1);

        emitDiscoveredService({ name: 'esp-late' });
        expect(next).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1_000);
        expect(next).toHaveBeenCalledTimes(1);
        expect(complete).not.toHaveBeenCalled();
    });
});
