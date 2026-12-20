import { describe, expect, it, vi } from 'vitest';
import { EspDevice, MessageTypes } from 'esphome-ts';
import type { Connection } from 'esphome-ts';
import type { Logging } from 'homebridge';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { PlatformAccessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { BehaviorSubject, Subject } from 'rxjs';
import { createAccessoryRegistry } from './accessoryRegistry.js';
import { startDeviceSession } from './deviceSession.js';

const logging = () =>
    Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as unknown as Logging;

function restoredSwitch(api: HomebridgeAPI) {
    const original = new api.platformAccessory('Hall switch', api.hap.uuid.generate('Hall switch'));
    original.context.host = 'fixture.local';
    original.addService(new api.hap.Service.Switch('Hall switch'));
    api.registerPlatformAccessories('fixture', 'fixture', [original]);
    return PlatformAccessory.deserialize(PlatformAccessory.serialize(original));
}

function deviceFixture() {
    const api = new HomebridgeAPI();
    const log = logging();
    const connected$ = new BehaviorSubject(false);
    const chunks$ = new Subject<Buffer>();
    const writes: Buffer[] = [];
    const connection: Connection = {
        connected$,
        chunks$,
        error$: new Subject<Error>(),
        open: () => {},
        terminate: () => connected$.next(false),
        isConnected: () => connected$.value,
        write: (data) => writes.push(Buffer.from(data)),
    };
    const device = new EspDevice('fixture.local', '', 6053, { connection });
    const config = { host: 'fixture.local', retryAfter: 90_000, invertFanDirection: false };
    const session = startDeviceSession(config, { log, createDevice: () => device });
    const registry = createAccessoryRegistry({ api, log, blacklist: new Set(), debug: false });
    const send = (type: number, data: number[] = []) => chunks$.next(Buffer.from([0, data.length, type, ...data]));
    const entity = (name: string, key: number) => {
        const text = Buffer.from(name);
        send(MessageTypes.ListEntitiesSwitchResponse, [21, key, 0, 0, 0, 26, text.length, ...text]);
    };
    const connect = () => {
        connected$.next(true);
        send(MessageTypes.HelloResponse, [8, 1, 16, 10]);
        send(MessageTypes.ConnectResponse);
        send(MessageTypes.DeviceInfoResponse);
    };
    return {
        api,
        log,
        device,
        registry,
        session,
        config,
        connected$,
        writes,
        send,
        entity,
        connect,
        stop: () => {
            registry.stop();
            session.stop();
        },
    };
}

// The fixtures below use the ESPHome protobuf field numbers from the native API. Keep
// frames small enough for the fixture's single-byte length/type framing.
const stringField = (tag: number, value: string): number[] => {
    const text = Buffer.from(value);
    return [tag, text.length, ...text];
};

function restoredSubtypeAccessory(api: HomebridgeAPI, name: string, kind: 'light' | 'fan', subtypes: string[]) {
    const original = new api.platformAccessory(name, api.hap.uuid.generate(name));
    original.context.host = 'fixture.local';
    original.addService(kind === 'light' ? new api.hap.Service.Lightbulb(name) : new api.hap.Service.Fanv2(name));
    for (const subtype of subtypes) {
        const label = subtype.replace(kind === 'light' ? ' Switch' : ' Fan Preset', '');
        original.addService(new api.hap.Service.Switch(`${name} - ${label}`, subtype));
    }
    api.registerPlatformAccessories('fixture', 'fixture', [original]);
    return PlatformAccessory.deserialize(PlatformAccessory.serialize(original));
}

function subtypeOn(api: HomebridgeAPI, accessory: PlatformAccessory, subtype: string) {
    const service = accessory.services.find(
        (candidate) => candidate.UUID === api.hap.Service.Switch.UUID && candidate.subtype === subtype,
    );
    if (!service) throw new Error(`missing restored switch ${subtype}`);
    return service.getCharacteristic(api.hap.Characteristic.On);
}

describe('restored switch before discovery', () => {
    it('rejects HAP writes rather than acknowledging a command that was never sent', async () => {
        const api = new HomebridgeAPI();
        const registry = createAccessoryRegistry({ api, log: logging(), blacklist: new Set(), debug: false });
        const accessory = restoredSwitch(api);
        try {
            registry.restore(accessory);
            const service = accessory.getService(api.hap.Service.Switch);
            if (!service) throw new Error('missing restored switch');
            const on = service.getCharacteristic(api.hap.Characteristic.On);
            await expect(on.handleSetRequest(true)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        } finally {
            registry.stop();
        }
    });

    it('guards subtype switches but does not change unrelated Lightbulb writes', async () => {
        const api = new HomebridgeAPI();
        const registry = createAccessoryRegistry({ api, log: logging(), blacklist: new Set(), debug: false });
        const original = new api.platformAccessory('Light', api.hap.uuid.generate('Light'));
        original.addService(new api.hap.Service.Lightbulb('Light'));
        original.addService(new api.hap.Service.Switch('Effect', 'effect'));
        api.registerPlatformAccessories('fixture', 'fixture', [original]);
        const accessory = PlatformAccessory.deserialize(PlatformAccessory.serialize(original));
        try {
            registry.restore(accessory);
            const effect = accessory.services.find((service) => service.subtype === 'effect');
            const light = accessory.getService(api.hap.Service.Lightbulb);
            if (!effect || !light) throw new Error('missing restored services');
            await expect(effect.getCharacteristic(api.hap.Characteristic.On).handleSetRequest(true)).rejects.toBe(
                api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
            );
            await expect(
                light.getCharacteristic(api.hap.Characteristic.On).handleSetRequest(true),
            ).resolves.toBeUndefined();
        } finally {
            registry.stop();
        }
    });

    it.each([
        {
            kind: 'light' as const,
            name: 'Desk light',
            suffix: ' Switch',
            first: 'rainbow',
            second: 'strobe',
            stale: 'retired',
            none: 'None',
            listType: MessageTypes.ListEntitiesLightResponse,
            stateType: MessageTypes.LightStateResponse,
            commandType: MessageTypes.LightCommandRequest,
            listTag: 90,
            stateTag: 74,
        },
        {
            kind: 'fan' as const,
            name: 'Desk fan',
            suffix: ' Fan Preset',
            first: 'auto',
            second: 'sleep',
            stale: 'retired',
            none: '',
            listType: MessageTypes.ListEntitiesFanResponse,
            stateType: MessageTypes.FanStateResponse,
            commandType: MessageTypes.FanCommandRequest,
            listTag: 98,
            stateTag: 58,
        },
    ])('rebinds restored $kind subtype switches but keeps an unadvertised subtype guarded', async (fixture) => {
        const f = deviceFixture();
        const { name, kind, first, second, stale, suffix, none } = fixture;
        const subtypes = [first, second, stale].map((label) => label + suffix);
        const accessory = restoredSubtypeAccessory(f.api, name, kind, subtypes);
        const [firstOn, secondOn, staleOn] = subtypes.map((subtype) => subtypeOn(f.api, accessory, subtype));
        const commands = () => f.writes.filter((frame) => frame[2] === fixture.commandType);
        const state = (selected: string) =>
            f.send(fixture.stateType, [13, 42, 0, 0, 0, 16, 1, ...stringField(fixture.stateTag, selected)]);
        const commandFrame = (selected: string) => {
            const payload =
                kind === 'light'
                    ? [
                          13,
                          42,
                          0,
                          0,
                          0,
                          16,
                          1,
                          24,
                          1,
                          120,
                          1,
                          144,
                          1,
                          1,
                          154,
                          1,
                          selected.length,
                          ...Buffer.from(selected),
                      ]
                    : [13, 42, 0, 0, 0, 96, 1, ...(selected ? stringField(106, selected) : [])];
            return Buffer.from([0, payload.length, fixture.commandType, ...payload]);
        };
        try {
            f.registry.restore(accessory);
            f.registry.bind(f.config, f.session);
            for (const on of [firstOn, secondOn, staleOn]) {
                await expect(on.handleSetRequest(true)).rejects.toBe(f.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            }
            expect(commands()).toEqual([]);

            f.connect();
            const advertised = kind === 'light' ? [none, first, second, first] : [first, second, first, none];
            f.send(fixture.listType, [
                21,
                42,
                0,
                0,
                0,
                ...stringField(26, name),
                ...advertised.flatMap((label) => stringField(fixture.listTag, label)),
            ]);
            f.send(MessageTypes.ListEntitiesDoneResponse);
            expect(f.log.error).not.toHaveBeenCalled();
            // Binding reuses the actual deserialized objects and does not duplicate services.
            for (const [index, on] of [firstOn, secondOn, staleOn].entries()) {
                expect(subtypeOn(f.api, accessory, subtypes[index])).toBe(on);
            }
            expect(accessory.services.filter((service) => service.UUID === f.api.hap.Service.Switch.UUID)).toHaveLength(
                3,
            );
            f.registry.restore(accessory); // A duplicate restore must not reinstall the guard on bound rows.

            await expect(staleOn.handleSetRequest(true)).rejects.toBe(
                f.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
            );
            await expect(staleOn.handleSetRequest(false)).rejects.toBe(
                f.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
            );
            expect(commands()).toEqual([]);
            await firstOn.handleSetRequest(true);
            expect(commands()).toEqual([commandFrame(first)]);
            state(first); // Device echo releases the light command queue and updates GETs silently.
            expect(await firstOn.handleGetRequest()).toBe(true);
            expect(await secondOn.handleGetRequest()).toBe(false);
            await secondOn.handleSetRequest(false); // An inactive row must not clear the selected row.
            expect(commands()).toEqual([commandFrame(first)]);
            await firstOn.handleSetRequest(false);
            expect(commands()).toEqual([commandFrame(first), commandFrame(none)]);
            state(none);
            await secondOn.handleSetRequest(true);
            expect(commands()).toEqual([commandFrame(first), commandFrame(none), commandFrame(second)]);
            state(second);
            expect(await secondOn.handleGetRequest()).toBe(true);
            expect(await firstOn.handleGetRequest()).toBe(false);
            expect(commands()).toHaveLength(3); // State echoes and sibling updates send nothing.
            await expect(staleOn.handleSetRequest(true)).rejects.toBe(
                f.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
            );
            expect(commands()).toHaveLength(3);
        } finally {
            f.stop();
        }
    });

    it('binds a restored switch after an earlier constructor failure and keeps it bound on reconnect', async () => {
        const f = deviceFixture();
        const accessory = restoredSwitch(f.api);
        try {
            f.registry.restore(accessory);
            f.registry.bind(f.config, f.session);
            f.connect();
            f.entity('', 1);
            f.entity('Hall switch', 2);
            f.send(MessageTypes.ListEntitiesDoneResponse);
            expect(f.log.error).toHaveBeenCalledWith(
                expect.stringContaining('Could not create accessory for component'),
                expect.any(Error),
            );
            const service = accessory.getService(f.api.hap.Service.Switch);
            if (!service) throw new Error('missing switch');
            const on = service.getCharacteristic(f.api.hap.Characteristic.On);
            f.send(MessageTypes.SwitchStateResponse, [13, 2, 0, 0, 0, 16, 0]);
            await expect(on.handleSetRequest(true)).resolves.toBeUndefined();
            f.connected$.next(false);
            f.connect();
            f.entity('Hall switch', 2);
            f.send(MessageTypes.ListEntitiesDoneResponse);
            f.send(MessageTypes.SwitchStateResponse, [13, 2, 0, 0, 0, 16, 0]);
            await expect(on.handleSetRequest(true)).resolves.toBeUndefined();
            expect(f.writes.filter((b) => b[2] === MessageTypes.SwitchCommandRequest)).toEqual([
                Buffer.from([0, 7, 33, 13, 2, 0, 0, 0, 16, 1]),
                Buffer.from([0, 7, 33, 13, 2, 0, 0, 0, 16, 1]),
            ]);
        } finally {
            f.stop();
        }
    });

    it('replaces the guard on successful binding and preserves the real setter through reconnect and duplicate restore', async () => {
        const f = deviceFixture();
        const accessory = restoredSwitch(f.api);
        try {
            f.registry.restore(accessory);
            f.registry.bind(f.config, f.session);
            f.connect();
            f.entity('Hall switch', 2);
            f.send(MessageTypes.ListEntitiesDoneResponse);
            const service = accessory.getService(f.api.hap.Service.Switch);
            if (!service) throw new Error('missing switch');
            const on = service.getCharacteristic(f.api.hap.Characteristic.On);
            f.send(MessageTypes.SwitchStateResponse, [13, 2, 0, 0, 0, 16, 1]);
            expect(await on.handleGetRequest()).toBe(true);
            f.registry.restore(accessory);
            let before = f.writes.length;
            await on.handleSetRequest(false);
            expect(f.writes.slice(before).filter((b) => b[2] === MessageTypes.SwitchCommandRequest)).toEqual([
                Buffer.from([0, 5, 33, 13, 2, 0, 0, 0]),
            ]);
            f.connected$.next(false);
            f.connect();
            f.entity('Hall switch', 2);
            f.send(MessageTypes.ListEntitiesDoneResponse);
            f.send(MessageTypes.SwitchStateResponse, [13, 2, 0, 0, 0, 16, 1]);
            expect(await on.handleGetRequest()).toBe(true);
            before = f.writes.length;
            await on.handleSetRequest(false);
            expect(f.writes.slice(before).filter((b) => b[2] === MessageTypes.SwitchCommandRequest)).toEqual([
                Buffer.from([0, 5, 33, 13, 2, 0, 0, 0]),
            ]);
        } finally {
            f.stop();
        }
    });
});
