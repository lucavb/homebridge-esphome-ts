import { describe, expect, it, vi } from 'vitest';
import { EspDevice, MessageTypes } from 'esphome-ts';
import type { Connection } from 'esphome-ts';
import type { Logging } from 'homebridge';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { PlatformAccessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { BehaviorSubject, Subject } from 'rxjs';
import { createAccessoryRegistry } from './accessoryRegistry.js';
import { startDeviceSession } from './deviceSession.js';

describe('discovery after a Homebridge accessory constructor failure', () => {
    it('binds a cached named switch following an unnamed switch that HAP rejects', async () => {
        const api = new HomebridgeAPI();
        const original = new api.platformAccessory('Hall switch', api.hap.uuid.generate('Hall switch'));
        original.context.host = 'fixture.local';
        original.addService(new api.hap.Service.Switch('Hall switch'));
        api.registerPlatformAccessories('fixture', 'fixture', [original]);
        const cached = PlatformAccessory.deserialize(PlatformAccessory.serialize(original));
        const register = vi.spyOn(api, 'registerPlatformAccessories');
        const unregister = vi.spyOn(api, 'unregisterPlatformAccessories');
        const log = Object.assign(vi.fn(), {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
        }) as unknown as Logging;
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
        const registry = createAccessoryRegistry({ api, log, blacklist: new Set(), debug: false });
        registry.restore(cached);
        const session = startDeviceSession(config, { log, createDevice: () => device });
        registry.bind(config, session);
        const send = (type: number, bytes: number[] = []) =>
            chunks$.next(Buffer.from([0, bytes.length, type, ...bytes]));
        const entity = (name: string, key: number) => {
            const text = Buffer.from(name);
            send(MessageTypes.ListEntitiesSwitchResponse, [21, key, 0, 0, 0, 26, text.length, ...text]);
        };
        try {
            connected$.next(true);
            send(MessageTypes.HelloResponse, [8, 1, 16, 10]);
            send(MessageTypes.ConnectResponse);
            send(MessageTypes.DeviceInfoResponse, [18, 4, ...Buffer.from('node')]);
            entity('', 42);
            entity('Hall switch', 43);
            send(MessageTypes.ListEntitiesDoneResponse);
            send(MessageTypes.SwitchStateResponse, [13, 43, 0, 0, 0, 16, 0]);

            const on = cached.getService(api.hap.Service.Switch)?.getCharacteristic(api.hap.Characteristic.On);
            if (!on) throw new Error('missing cached switch');
            await expect(on.handleSetRequest(true)).resolves.toBeUndefined();
            expect(writes.filter((b) => b[2] === MessageTypes.SwitchCommandRequest)).toEqual([
                Buffer.from([0, 7, MessageTypes.SwitchCommandRequest, 13, 43, 0, 0, 0, 16, 1]),
            ]);
            expect(register).not.toHaveBeenCalled();
            expect(unregister).not.toHaveBeenCalled();
            expect(log.error).toHaveBeenCalledWith(expect.stringContaining('fixture.local'), expect.any(Error));
        } finally {
            registry.stop();
            session.stop();
        }
    });

    it('registers a new named switch after a literal empty entity frame', async () => {
        const api = new HomebridgeAPI();
        const register = vi.spyOn(api, 'registerPlatformAccessories');
        const unregister = vi.spyOn(api, 'unregisterPlatformAccessories');
        const log = Object.assign(vi.fn(), {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
        }) as unknown as Logging;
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
        const registry = createAccessoryRegistry({ api, log, blacklist: new Set(), debug: false });
        const session = startDeviceSession(config, { log, createDevice: () => device });
        registry.bind(config, session);
        const send = (type: number, bytes: number[] = []) =>
            chunks$.next(Buffer.from([0, bytes.length, type, ...bytes]));
        try {
            connected$.next(true);
            send(MessageTypes.HelloResponse, [8, 1, 16, 10]);
            send(MessageTypes.ConnectResponse);
            send(MessageTypes.DeviceInfoResponse, [18, 4, ...Buffer.from('node')]);
            send(MessageTypes.ListEntitiesSwitchResponse);
            const name = Buffer.from('Hall switch');
            send(MessageTypes.ListEntitiesSwitchResponse, [21, 43, 0, 0, 0, 26, name.length, ...name]);
            send(MessageTypes.ListEntitiesDoneResponse);
            send(MessageTypes.SwitchStateResponse, [13, 43, 0, 0, 0, 16, 0]);
            expect(register).toHaveBeenCalledTimes(1);
            const fresh = register.mock.calls[0][2][0];
            expect(fresh.displayName).toBe('Hall switch');
            expect(fresh.context.host).toBe('fixture.local');
            const on = fresh.getService(api.hap.Service.Switch)?.getCharacteristic(api.hap.Characteristic.On);
            if (!on) throw new Error('missing fresh switch');
            await expect(on.handleSetRequest(true)).resolves.toBeUndefined();
            expect(writes.filter((b) => b[2] === MessageTypes.SwitchCommandRequest)).toEqual([
                Buffer.from([0, 7, MessageTypes.SwitchCommandRequest, 13, 43, 0, 0, 0, 16, 1]),
            ]);
            expect(unregister).not.toHaveBeenCalled();
            expect(log.error).toHaveBeenCalledWith(
                expect.stringContaining('Could not create accessory for component'),
                expect.any(Error),
            );
        } finally {
            registry.stop();
            session.stop();
        }
    });
});
