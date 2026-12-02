import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
    keywords: string[];
    homepage: string;
    bugs: { url: string };
};

describe('package metadata', () => {
    it('keeps the lockfile version in sync with the package', () => {
        const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
            version: string;
            packages: { '': { version: string } };
        };
        expect(lock.version).toBe(manifest.version);
        expect(lock.packages[''].version).toBe(manifest.version);
    });

    it('advertises Homebridge HAP support', () => {
        expect(manifest.keywords).toContain('supports-hap');
    });

    it('identifies the project homepage and issue tracker', () => {
        expect(manifest.homepage).toBe('https://github.com/lucavb/homebridge-esphome-ts');
        expect(manifest.bugs.url).toBe('https://github.com/lucavb/homebridge-esphome-ts/issues');
    });
});
