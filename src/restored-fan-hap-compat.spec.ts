import { describe, expect, it, vi } from 'vitest';
import { Subject } from 'rxjs';
import { FanComponent } from 'esphome-ts';
import type { FanStateEvent } from 'esphome-ts';
import type { Logging } from 'homebridge';
import type { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { HomebridgeAPI as Homebridge2API } from '../node_modules/homebridge/dist/api.js';
import { PlatformAccessory as Homebridge2Accessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { IdentifierCache as Homebridge2IdentifierCache } from '../node_modules/@homebridge/hap-nodejs/dist/lib/model/IdentifierCache.js';
import { createAccessoryRegistry } from './accessoryRegistry.js';
import { fanHelper } from './homebridgeAccessories/fan.js';
import { createFakeDeviceSession } from './testing/fakeDeviceSession.js';

const versions: [string, typeof Homebridge2API, typeof Homebridge2Accessory][] = [
    ['Homebridge 2.x', Homebridge2API, Homebridge2Accessory],
];

if (process.env.HAP1_COMPAT === '1') {
    // The legacy runtime is deliberately isolated: its HAP dependency does not
    // support Node 26 and its executable must not shadow the main Homebridge 2.
    const require = createRequire(import.meta.url);
    const { HomebridgeAPI } = require('../tests/homebridge-1/node_modules/homebridge/lib/api.js') as {
        HomebridgeAPI: typeof Homebridge2API;
    };
    const { PlatformAccessory } = require('../tests/homebridge-1/node_modules/homebridge/lib/platformAccessory.js') as {
        PlatformAccessory: typeof Homebridge2Accessory;
    };
    versions.push(['Homebridge 1.8.5', HomebridgeAPI, PlatformAccessory]);
}

describe.each(versions)('%s restored fan configuration', (_version, API, PlatformAccessory) => {
    it('releases fan subscriptions and handlers if a configuration listener throws', async () => {
        const api = new API();
        const accessory = new api.platformAccessory('Test Fan', api.hap.uuid.generate('Test Fan'));
        const service = accessory.addService(new api.hap.Service.Fanv2('Test Fan'));
        const speed = service.getCharacteristic(api.hap.Characteristic.RotationSpeed);
        const state = new Subject<FanStateEvent>();
        const fan = new FanComponent(
            {
                key: 42,
                name: 'Test Fan',
                objectId: 'test_fan',
                uniqueId: 'test-fan',
                supportsOscillation: false,
                supportsSpeed: true,
                supportsDirection: false,
                supportedSpeedCount: 3,
                supportedPresetModes: [],
            },
            state.asObservable(),
            { sendEspMessage: vi.fn() },
            { major: 1, minor: 6 },
        );
        const update = vi.spyOn(speed, 'updateValue');
        const setSpeed = vi.spyOn(fan, 'setSpeedLevel');
        service.once('service-configurationChange', () => {
            throw new Error('configuration listener failed');
        });
        const changed = vi.fn();
        service.on('service-configurationChange', changed);
        try {
            expect(() => fanHelper(fan, accessory, api)).toThrow('configuration listener failed');
            update.mockClear();
            state.next({ key: 42, state: true, speedLevel: 1 });
            expect(update).not.toHaveBeenCalled();
            await speed.handleSetRequest(100);
            expect(setSpeed).not.toHaveBeenCalled();
            const teardown = fanHelper(fan, accessory, api);
            expect(changed).toHaveBeenCalledTimes(1);
            teardown?.();
        } finally {
            fan.terminate();
            state.complete();
        }
    });

    it.each([
        ['direction', 1, 3, 100 / 3, 'after'],
        ['oscillation', 100 / 3, 12, 1, 'after'],
        ['direction', 1, 3, 100 / 3, 'before'],
        ['oscillation', 100 / 3, 12, 1, 'before'],
        ['direction', 100 / 3, 3, 100 / 3, 'after'],
        ['oscillation', 100 / 3, 3, 100 / 3, 'after'],
    ])(
        'debounces new %s with cached speed step %s -> %s levels (%s, added %s props)',
        (capability, oldStep, count, newStep, order) => {
            vi.useFakeTimers();
            const api = new API();
            const name = 'Mixed Test Fan';
            const logger = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
            const original = new api.platformAccessory(name, api.hap.uuid.generate(name));
            const originalService = original.addService(new api.hap.Service.Fanv2(name));
            originalService.getCharacteristic(api.hap.Characteristic.RotationSpeed).setProps({ minStep: oldStep });
            originalService.addCharacteristic(new api.hap.Characteristic.StatusActive());
            api.registerPlatformAccessories('fixture', 'fixture', [original]);
            const accessory = PlatformAccessory.deserialize(
                JSON.parse(JSON.stringify(PlatformAccessory.serialize(original))),
            );
            const service = accessory.getService(api.hap.Service.Fanv2);
            if (!service) throw new Error('missing restored Fanv2');
            const speed = service.getCharacteristic(api.hap.Characteristic.RotationSpeed);
            const extraClass =
                capability === 'direction'
                    ? api.hap.Characteristic.RotationDirection
                    : api.hap.Characteristic.SwingMode;
            expect(service.testCharacteristic(extraClass)).toBe(false);
            const oldServices = accessory.services.slice();
            const oldCharacteristics = service.characteristics.slice();
            const bridge = new api.hap.Bridge('Bridge', api.hap.uuid.generate('Bridge'));
            bridge.addBridgedAccessory(accessory._associatedHAPAccessory);
            const session = createFakeDeviceSession();
            const state = new Subject<FanStateEvent>();
            const fan = new FanComponent(
                {
                    key: 42,
                    name,
                    objectId: 'test_fan',
                    uniqueId: 'test-fan',
                    supportsOscillation: capability === 'oscillation',
                    supportsSpeed: true,
                    supportsDirection: capability === 'direction',
                    supportedSpeedCount: count,
                    supportedPresetModes: [],
                },
                state.asObservable(),
                { sendEspMessage: vi.fn() },
                { major: 1, minor: 6 },
            );
            const registry = createAccessoryRegistry({
                api,
                log: logger as unknown as Logging,
                blacklist: new Set(),
                debug: false,
            });
            try {
                registry.restore(accessory);
                registry.bind({ host: 'fixture', retryAfter: 1000, invertFanDirection: false }, session.session);
                vi.advanceTimersByTime(1100);

                // The real bridge debounce runs with an in-memory real identifier cache;
                // only persistence and the advertisement boundary are stubbed.
                const IdentifierCache =
                    _version === 'Homebridge 2.x'
                        ? Homebridge2IdentifierCache
                        : (
                              createRequire(import.meta.url)(
                                  '../tests/homebridge-1/node_modules/hap-nodejs/dist/lib/model/IdentifierCache.js',
                              ) as {
                                  IdentifierCache: typeof Homebridge2IdentifierCache;
                              }
                          ).IdentifierCache;
                const cache = new IdentifierCache('CC:22:3D:E3:CE:F3');
                vi.spyOn(cache, 'save').mockImplementation(() => {});
                const checkConfiguration = vi.fn((configuration: unknown) => Boolean(configuration));
                const updateAdvertisement = vi.fn();
                const internals = bridge as unknown as {
                    _identifierCache: typeof cache;
                    _accessoryInfo: { checkForCurrentConfigurationNumberIncrement: typeof checkConfiguration };
                    _advertiser: { updateAdvertisement: typeof updateAdvertisement };
                };
                internals._identifierCache = cache;
                internals._accessoryInfo = { checkForCurrentConfigurationNumberIncrement: checkConfiguration };
                internals._advertiser = { updateAdvertisement };

                const signals: number[] = [];
                service.on('service-configurationChange', () => signals.push(speed.props.minStep ?? 0));
                const notifications = vi.fn();
                (accessory._associatedHAPAccessory as EventEmitter).on('service-configurationChange', notifications);
                if (order === 'before') {
                    // Force the other real HAP addition to signal before setProps; the normal
                    // binding order adds it afterwards. Both must feed the same debounce.
                    const setProps = speed.setProps.bind(speed);
                    vi.spyOn(speed, 'setProps').mockImplementation((props) => {
                        service.getCharacteristic(extraClass);
                        return setProps(props);
                    });
                }
                session.emitComponents([fan]);

                expect(logger.error).not.toHaveBeenCalled();
                expect(speed.props.minStep).toBe(newStep);
                expect(accessory.services).toHaveLength(oldServices.length);
                oldServices.forEach((old, index) => expect(accessory.services[index]).toBe(old));
                expect(service.characteristics).toHaveLength(oldCharacteristics.length + 1);
                oldCharacteristics.forEach((old, index) => expect(service.characteristics[index]).toBe(old));
                expect(service.getCharacteristic(api.hap.Characteristic.RotationSpeed)).toBe(speed);
                const extra = service.getCharacteristic(extraClass);
                expect(
                    service.characteristics.filter((characteristic) => characteristic.UUID === extraClass.UUID),
                ).toEqual([extra]);
                // A changed step and an added characteristic signal separately;
                // the bridge coalesces them into a single configuration update.
                const expected =
                    order === 'before'
                        ? [oldStep, ...(_version === 'Homebridge 2.x' ? [newStep] : [])]
                        : Array(oldStep !== newStep ? 2 : 1).fill(newStep);
                expect(signals).toEqual(expected);
                expect(notifications).toHaveBeenCalledTimes(expected.length);
                expect(notifications).toHaveBeenCalledWith({ service });
                expect(checkConfiguration).not.toHaveBeenCalled();
                expect(updateAdvertisement).not.toHaveBeenCalled();
                vi.advanceTimersByTime(999);
                expect(checkConfiguration).not.toHaveBeenCalled();
                vi.advanceTimersByTime(1);
                expect(checkConfiguration).toHaveBeenCalledTimes(1);
                expect(updateAdvertisement).toHaveBeenCalledTimes(1);
                const representation = checkConfiguration.mock.calls[0][0] as {
                    services: { type: string; characteristics: { type: string; minStep?: number }[] }[];
                }[];
                const fanService = representation.flatMap((item) => item.services).find((item) => item.type === 'B7');
                expect(fanService).toBeDefined();
                expect(fanService?.characteristics.find((item) => item.type === '29')?.minStep).toBe(newStep);
                expect(
                    fanService?.characteristics.filter(
                        (item) => item.type === (capability === 'direction' ? '28' : 'B6'),
                    ),
                ).toHaveLength(1);
                vi.advanceTimersByTime(1100);
                expect(checkConfiguration).toHaveBeenCalledTimes(1);
                expect(updateAdvertisement).toHaveBeenCalledTimes(1);
                expect(signals).toEqual(expected);
                expect(notifications).toHaveBeenCalledTimes(expected.length);
                expect(service.getCharacteristic(extraClass)).toBe(extra);
            } finally {
                registry.stop();
                session.session.stop();
                fan.terminate();
                state.complete();
                vi.clearAllTimers();
                vi.useRealTimers();
            }
        },
    );

    it.each([
        [false, 1, 3, 100 / 3, true],
        [true, 1, 3, 100 / 3, true],
        [false, 100 / 3, 12, 1, true],
        [true, 100 / 3, 12, 1, true],
        [false, 100 / 3, 3, 100 / 3, false],
        [true, 100 / 3, 3, 100 / 3, false],
    ])(
        'refreshes only changed speed steps (hidden=%s, old=%s, count=%s)',
        (hidden, oldStep, count, newStep, changed) => {
            vi.useFakeTimers();
            const api = new API();
            const name = 'Test Fan';
            const logger = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
            const log = logger as unknown as Logging;
            const original = new api.platformAccessory(name, api.hap.uuid.generate(name));
            const originalService = original.addService(new api.hap.Service.Fanv2(name));
            originalService.getCharacteristic(api.hap.Characteristic.RotationSpeed).setProps({ minStep: oldStep });
            originalService.addCharacteristic(new api.hap.Characteristic.StatusActive());
            originalService.setHiddenService(hidden);
            api.registerPlatformAccessories('fixture', 'fixture', [original]);
            const accessory = PlatformAccessory.deserialize(
                JSON.parse(JSON.stringify(PlatformAccessory.serialize(original))),
            );
            const service = accessory.getService(api.hap.Service.Fanv2);
            if (!service) throw new Error('missing restored Fanv2');
            const speed = service.getCharacteristic(api.hap.Characteristic.RotationSpeed);
            const bridge = new api.hap.Bridge('Bridge', api.hap.uuid.generate('Bridge'));
            bridge.addBridgedAccessory(accessory._associatedHAPAccessory);
            const session = createFakeDeviceSession();
            const state = new Subject<FanStateEvent>();
            const fan = new FanComponent(
                {
                    key: 42,
                    name,
                    objectId: 'test_fan',
                    uniqueId: 'test-fan',
                    supportsOscillation: false,
                    supportsSpeed: true,
                    supportsDirection: false,
                    supportedSpeedCount: count,
                    supportedPresetModes: [],
                },
                state.asObservable(),
                { sendEspMessage: vi.fn() },
                { major: 1, minor: 6 },
            );
            const registry = createAccessoryRegistry({ api, log, blacklist: new Set(), debug: false });
            try {
                registry.restore(accessory);
                registry.bind({ host: 'fixture', retryAfter: 1000, invertFanDirection: false }, session.session);
                vi.advanceTimersByTime(1100);
                expect(speed.props.minStep).toBe(oldStep);
                expect(service.isHiddenService).toBe(hidden);
                const oldServices = accessory.services.slice();
                const oldCharacteristics = service.characteristics.slice();
                const notifications = vi.fn();
                (accessory._associatedHAPAccessory as EventEmitter).on('service-configurationChange', notifications);
                const before = vi.getTimerCount();
                session.emitComponents([fan]);
                expect(logger.error).not.toHaveBeenCalled();
                expect(speed.props.minStep).toBe(newStep);
                expect(service.isHiddenService).toBe(hidden);
                expect(accessory.services).toEqual(oldServices);
                expect(service.characteristics).toEqual(oldCharacteristics);
                if (changed) {
                    expect(notifications).toHaveBeenCalledTimes(1);
                    expect(notifications).toHaveBeenCalledWith({ service });
                } else {
                    expect(notifications).not.toHaveBeenCalled();
                }
                expect(vi.getTimerCount()).toBe(before + (changed ? 1 : 0));
            } finally {
                registry.stop();
                session.session.stop();
                fan.terminate();
                state.complete();
                vi.clearAllTimers();
                vi.useRealTimers();
            }
        },
    );
});
