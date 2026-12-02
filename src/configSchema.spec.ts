import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';

/**
 * The config UI masks a field only when the form layout says so; Homebridge's
 * secret-name regex does not recognise `encryptionKey`. Guard the schema shape so a
 * refactor cannot silently expose the key.
 */
const schema = JSON.parse(readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8')) as {
    schema: {
        properties: {
            devices: {
                items: {
                    properties: Record<string, { type?: string; default?: unknown }>;
                };
            };
        };
    };
    form: Array<{ items: Array<unknown> }>;
};

const deviceProperties = schema.schema.properties.devices.items.properties;
const deviceFormItems = (schema.form[0].items[0] as { items: Array<string | { key: string; type?: string }> }).items;

describe('config schema', () => {
    it('is a valid JSON Schema', () => {
        const ajv = new Ajv({ allErrors: true });
        expect(ajv.validateSchema(schema.schema), ajv.errorsText()).toBe(true);
    });

    it('accepts discovery-only configurations without devices', () => {
        const validate = new Ajv({ strict: false }).compile(schema.schema);
        expect(
            validate({ platform: 'esphome', discover: true, discoveryTimeout: 5000 }),
            validate.errors?.toString(),
        ).toBe(true);
    });

    it('accepts configured credentials, blacklist and both retry delays without changing them', () => {
        const validate = new Ajv({ strict: false }).compile(schema.schema);
        const config = {
            platform: 'esphome',
            discover: true,
            blacklist: ['Office Switch'],
            retryAfter: 90000.5,
            devices: [{ host: 'esp.local', password: 'legacy', encryptionKey: 'abc+/=', retryAfter: 120000 }],
        };
        const original = structuredClone(config);
        expect(validate(config), validate.errors?.toString()).toBe(true);
        expect(config).toEqual(original);
    });

    it('rejects wrong types for configured blacklist and retry delays', () => {
        const validate = new Ajv({ strict: false }).compile(schema.schema);
        expect(validate({ blacklist: [42] })).toBe(false);
        expect(validate({ retryAfter: 'soon' })).toBe(false);
        expect(validate({ devices: [{ host: 'esp.local', retryAfter: 'soon' }] })).toBe(false);
    });

    it('defines the platform name for the Homebridge checker', () => {
        expect(schema.schema.properties).toHaveProperty('name', expect.objectContaining({ type: 'string' }));
        expect(schema.form).toContain('name');
    });

    it('declares and renders the blacklist as an array of component names', () => {
        expect(schema.schema.properties).toHaveProperty(
            'blacklist',
            expect.objectContaining({ type: 'array', items: { type: 'string' } }),
        );
        expect(schema.form).toContainEqual({ key: 'blacklist', items: ['blacklist[]'] });
    });

    it('declares and renders global and per-device retry delays', () => {
        expect(schema.schema.properties).toHaveProperty('retryAfter', expect.objectContaining({ type: 'number' }));
        expect(deviceProperties.retryAfter).toMatchObject({ type: 'number' });
        expect(schema.form).toContain('retryAfter');
        expect(deviceFormItems).toContain('devices[].retryAfter');
    });

    it('declares and renders the discovery timeout', () => {
        expect(schema.schema.properties).toHaveProperty(
            'discoveryTimeout',
            expect.objectContaining({ type: 'integer' }),
        );
        expect(schema.form).toContain('discoveryTimeout');
    });

    it('declares the encryptionKey as an optional string without a default', () => {
        expect(deviceProperties.encryptionKey).toMatchObject({ type: 'string' });
        expect(deviceProperties.encryptionKey).not.toHaveProperty('default');
    });

    it('masks the legacy password in the config form', () => {
        expect(deviceFormItems).toContainEqual({ key: 'devices[].password', type: 'password' });
    });

    it('masks the encryptionKey in the config form', () => {
        expect(deviceFormItems).toContainEqual({ key: 'devices[].encryptionKey', type: 'password' });
    });

    it('declares and renders invertFanDirection as a boolean', () => {
        expect(deviceProperties.invertFanDirection).toMatchObject({ type: 'boolean' });
        expect(deviceFormItems).toContain('devices[].invertFanDirection');
    });
});
