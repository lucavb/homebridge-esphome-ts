import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { of, Subject } from 'rxjs';
import { EspSocket } from 'esphome-ts';
import type { EspDevice } from 'esphome-ts';
import { ok } from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeReadDataToLogFile } from './debug.js';

interface Frame {
    readonly type: number;
    readonly payload: Uint8Array;
}

const makeDevice = (): EspDevice => {
    const socket = Object.create(EspSocket.prototype) as EspSocket;
    Object.defineProperty(socket, 'espData$', {
        value: of({ type: 1, payload: new Uint8Array([1, 2]) }),
    });
    return { socket } as unknown as EspDevice;
};

/** A device whose frame stream stays open, so the dump subscription can be torn down. */
const makeStreamingDevice = (): { device: EspDevice; frames: Subject<Frame> } => {
    const frames = new Subject<Frame>();
    const socket = Object.create(EspSocket.prototype) as EspSocket;
    Object.defineProperty(socket, 'espData$', {
        value: frames.asObservable(),
    });
    return { device: { socket } as unknown as EspDevice, frames };
};

const flush = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
};

const mockDumpHandle = () => {
    const appendFile = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined);
    const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    vi.spyOn(fs, 'open').mockResolvedValue({ appendFile, close } as unknown as FileHandle);
    return { appendFile, close };
};

let storagePath: string;
beforeEach(async () => {
    storagePath = await fs.mkdtemp(join(tmpdir(), 'esphome-test-'));
});

afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(storagePath, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('writeReadDataToLogFile on POSIX', () => {
    it('stores actual frames privately under the Homebridge storage path', async () => {
        const storagePath = await fs.mkdtemp(join(tmpdir(), 'esphome-test-'));
        try {
            const { device, frames } = makeStreamingDevice();
            const onWriteError = vi.fn();
            const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath, onWriteError);
            frames.next({ type: 1, payload: new Uint8Array([1, 2]) });
            frames.next({ type: 2, payload: new Uint8Array([3]) });
            await vi.waitFor(async () => {
                const names = await fs.readdir(join(storagePath, 'homebridge-esphome', 'debug'));
                expect(names).toHaveLength(1);
                const path = join(storagePath, 'homebridge-esphome', 'debug', names[0]);
                const frames = (await fs.readFile(path, 'utf8'))
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line));
                expect(frames).toEqual([
                    expect.objectContaining({ type: 1, payload: 'AQI=' }),
                    expect.objectContaining({ type: 2, payload: 'Aw==' }),
                ]);
                expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
                expect((await fs.stat(dirname(path))).mode & 0o777).toBe(0o700);
            });
            expect(onWriteError).not.toHaveBeenCalled();
            subscription?.unsubscribe();
        } finally {
            await fs.rm(storagePath, { recursive: true, force: true });
        }
    });
    it('refuses a symlinked dump directory instead of writing outside storage', async () => {
        const storagePath = await fs.mkdtemp(join(tmpdir(), 'esphome-test-'));
        const outside = await fs.mkdtemp(join(tmpdir(), 'esphome-outside-'));
        try {
            await fs.symlink(outside, join(storagePath, 'homebridge-esphome'));
            const onWriteError = vi.fn();
            const { device, frames } = makeStreamingDevice();
            const subscription = writeReadDataToLogFile('../../evil', device, storagePath, onWriteError);
            frames.next({ type: 1, payload: new Uint8Array([1]) });
            await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
            expect(await fs.readdir(outside)).toEqual([]);
            expect(subscription?.closed).toBe(true);
        } finally {
            await fs.rm(storagePath, { recursive: true, force: true });
            await fs.rm(outside, { recursive: true, force: true });
        }
    });

    it('keeps writing to the originally opened file if its path is replaced', async () => {
        const { device, frames } = makeStreamingDevice();
        const onWriteError = vi.fn();
        const subscription = writeReadDataToLogFile('esp.local', device, storagePath, onWriteError);
        const directory = join(storagePath, 'homebridge-esphome', 'debug');
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        let path = '';
        await vi.waitFor(async () => {
            const names = await fs.readdir(directory);
            expect(names).toHaveLength(1);
            path = join(directory, names[0]);
            expect(await fs.readFile(path, 'utf8')).toContain('AQ==');
        });
        const original = join(storagePath, 'original');
        await fs.rename(path, original);
        await fs.writeFile(path, 'replacement');
        frames.next({ type: 2, payload: new Uint8Array([2]) });
        await vi.waitFor(async () => expect(await fs.readFile(original, 'utf8')).toContain('Ag=='));
        expect(await fs.readFile(path, 'utf8')).toBe('replacement');
        expect(onWriteError).not.toHaveBeenCalled();
        subscription?.unsubscribe();
    });

    it('does not redirect writes when a dump is replaced by a symlink', async () => {
        const target = join(storagePath, 'target');
        await fs.writeFile(target, 'unchanged');
        const { device, frames } = makeStreamingDevice();
        const onWriteError = vi.fn();
        const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath, onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        const directory = join(storagePath, 'homebridge-esphome', 'debug');
        let path = '';
        await vi.waitFor(async () => {
            const names = await fs.readdir(directory);
            expect(names).toHaveLength(1);
            path = join(directory, names[0]);
            expect(await fs.readFile(path, 'utf8')).toContain('AQ==');
        });
        const original = join(storagePath, 'original');
        await fs.rename(path, original);
        await fs.symlink(target, path);
        frames.next({ type: 2, payload: new Uint8Array([2]) });
        await vi.waitFor(async () => expect(await fs.readFile(original, 'utf8')).toContain('Ag=='));
        expect(await fs.readFile(target, 'utf8')).toBe('unchanged');
        expect(onWriteError).not.toHaveBeenCalled();
        subscription?.unsubscribe();
    });

    it('refuses an existing non-private debug parent', async () => {
        const parent = join(storagePath, 'homebridge-esphome');
        await fs.mkdir(parent);
        await fs.chmod(parent, 0o755);
        const onWriteError = vi.fn();
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath, onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
        expect(await fs.readdir(parent)).toEqual([]);
        expect(subscription?.closed).toBe(true);
    });

    it('refuses a storage directory writable by other users', async () => {
        await fs.chmod(storagePath, 0o777);
        const onWriteError = vi.fn();
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath, onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
        expect(await fs.readdir(storagePath)).toEqual([]);
        expect(subscription?.closed).toBe(true);
    });

    it('rejects an empty storage path rather than writing into the working directory', async () => {
        const open = vi.spyOn(fs, 'open');
        const stat = await fs.stat(storagePath);
        vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
        vi.spyOn(fs, 'lstat').mockResolvedValue(stat);
        const onWriteError = vi.fn();
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp-one.local', device, '', onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
        expect(open).not.toHaveBeenCalled();
        expect(subscription?.closed).toBe(true);
    });

    it('writes decrypted frames with owner-only permissions', async () => {
        const open = vi.spyOn(fs, 'open');
        const subscription = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath);
        await vi.waitFor(() => expect(subscription?.closed).toBe(true));
        expect(open).toHaveBeenCalledWith(expect.stringContaining('esphome-log-'), expect.any(Number), 0o600);
    });
});

describe('writeReadDataToLogFile on native Windows', () => {
    it('disables raw dumps on native Windows without interrupting the device stream', async () => {
        const originalPlatform = process.platform;
        const { device, frames } = makeStreamingDevice();
        const onWriteError = vi.fn();
        const received = vi.fn();
        const deviceObserver = frames.subscribe(received);
        const mkdir = vi.spyOn(fs, 'mkdir');
        let subscription: ReturnType<typeof writeReadDataToLogFile>;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
            subscription = writeReadDataToLogFile('esp.local', device, storagePath, onWriteError);
            frames.next({ type: 1, payload: new Uint8Array([1]) });
        } finally {
            Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        }
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
        expect(String(onWriteError.mock.calls[0][0])).toMatch(/Windows/i);
        expect(mkdir).not.toHaveBeenCalled();
        expect(subscription?.closed).toBe(true);
        frames.next({ type: 2, payload: new Uint8Array([2]) });
        expect(received).toHaveBeenCalledTimes(2);
        deviceObserver.unsubscribe();
        expect(await fs.readdir(storagePath)).toEqual([]);
    });
});

describe.skipIf(process.platform === 'win32')('writeReadDataToLogFile filenames and teardown on POSIX', () => {
    it('uses a portable filename for IPv6 hosts', async () => {
        writeReadDataToLogFile('fe80::1%eth0', makeDevice(), storagePath);
        const directory = join(storagePath, 'homebridge-esphome', 'debug');
        await vi.waitFor(async () => {
            const names = await fs.readdir(directory);
            expect(names).toHaveLength(1);
            expect(names[0]).not.toContain(':');
        });
    });

    it('keeps a hostile host inside the generated filename', async () => {
        const open = vi.spyOn(fs, 'open');
        const subscription = writeReadDataToLogFile('../../evil', makeDevice(), storagePath);
        await vi.waitFor(() => expect(subscription?.closed).toBe(true));

        const [fileName] = open.mock.calls[0] ?? [];
        expect(fileName).toContain('esphome-log-');
        expect(dirname(fileName as string)).toBe(join(storagePath, 'homebridge-esphome', 'debug'));
        expect(fileName).not.toContain('../');
        expect(fileName).not.toContain('/evil');
    });

    it('uses a fresh unpredictable filename for every dump', async () => {
        const open = vi.spyOn(fs, 'open');

        const first = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath);
        const second = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath);
        await vi.waitFor(() => {
            expect(first?.closed).toBe(true);
            expect(second?.closed).toBe(true);
        });

        const names = open.mock.calls.map(([fileName]) => String(fileName));
        expect(new Set(names).size).toBe(2);
        for (const name of names) {
            expect(name).toMatch(/esphome-log-\d+-[0-9a-f]{8}-/);
        }
    });

    it('returns undefined when the device exposes no socket to tap', () => {
        expect(writeReadDataToLogFile('esp-one.local', {} as EspDevice, storagePath)).toBeUndefined();
    });

    it('contains a failed write even without an error reporter', async () => {
        mockDumpHandle().appendFile.mockRejectedValue(new Error('EACCES: permission denied'));

        const subscription = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath);
        await vi.waitFor(() => expect(subscription?.closed).toBe(true));
    });

    it('does not let a throwing error reporter escape', async () => {
        mockDumpHandle().appendFile.mockRejectedValue(new Error('ENOSPC: no space left on device'));
        const onWriteError = vi.fn(() => {
            throw new Error('logger exploded');
        });

        const subscription = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath, onWriteError);
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));

        expect(onWriteError).toHaveBeenCalledTimes(1);
        expect(subscription?.closed).toBe(true);
    });

    it('stops after the first failed write and reports it once', async () => {
        const { appendFile } = mockDumpHandle();
        appendFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
        const onWriteError = vi.fn();
        const { device, frames } = makeStreamingDevice();

        const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath, onWriteError);
        ok(subscription);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        frames.next({ type: 1, payload: new Uint8Array([2]) });
        await vi.waitFor(() => expect(appendFile).toHaveBeenCalledTimes(2));
        expect(onWriteError).toHaveBeenCalledTimes(1);
        expect(subscription.closed).toBe(true);

        frames.next({ type: 1, payload: new Uint8Array([3]) });
        await flush();
        expect(appendFile).toHaveBeenCalledTimes(2);
    });

    it('contains a failed write instead of letting it escape as an unhandled error', async () => {
        mockDumpHandle().appendFile.mockRejectedValue(new Error('ENOSPC: no space left on device'));
        const onWriteError = vi.fn();

        const subscription = writeReadDataToLogFile('esp-one.local', makeDevice(), storagePath, onWriteError);
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));

        // The dump is best-effort: report once, end the chain, and never reach the process
        // handler that would restart the bridge.
        expect(onWriteError).toHaveBeenCalledTimes(1);
        expect(subscription?.closed).toBe(true);
    });

    it('reports an in-flight write failure after unsubscribe and closes the handle', async () => {
        const { appendFile, close } = mockDumpHandle();
        let rejectWrite: (reason: Error) => void = () => undefined;
        appendFile.mockImplementation(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectWrite = reject;
                }),
        );
        const onWriteError = vi.fn();
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp.local', device, storagePath, onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(appendFile).toHaveBeenCalledTimes(1));
        subscription?.unsubscribe();
        expect(close).not.toHaveBeenCalled();
        rejectWrite(new Error('late write failure'));
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(onWriteError).toHaveBeenCalledTimes(1);
        expect(String(onWriteError.mock.calls[0][0])).toContain('late write failure');
    });

    it('closes an in-flight open after unsubscribe without writing frames', async () => {
        const appendFile = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined);
        const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
        let finishOpen: (handle: FileHandle) => void = () => undefined;
        const open = vi.spyOn(fs, 'open').mockImplementation(
            () =>
                new Promise<FileHandle>((resolve) => {
                    finishOpen = resolve;
                }),
        );
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp.local', device, storagePath);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
        subscription?.unsubscribe();
        finishOpen({ appendFile, close } as unknown as FileHandle);
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(appendFile).not.toHaveBeenCalled();
    });

    it('closes the handle when the frame stream completes', async () => {
        const { appendFile, close } = mockDumpHandle();
        const subscription = writeReadDataToLogFile('esp.local', makeDevice(), storagePath);
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(appendFile).toHaveBeenCalledTimes(1);
        expect(subscription?.closed).toBe(true);
    });

    it('contains a close failure even when the reporter throws', async () => {
        const { appendFile, close } = mockDumpHandle();
        close.mockRejectedValue(new Error('close failed'));
        const onWriteError = vi.fn<(error: unknown) => void>(() => {
            throw new Error('reporter failed');
        });
        const { device, frames } = makeStreamingDevice();
        const subscription = writeReadDataToLogFile('esp.local', device, storagePath, onWriteError);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(appendFile).toHaveBeenCalledTimes(1));
        subscription?.unsubscribe();
        await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(1));
        expect(String(onWriteError.mock.calls[0][0])).toContain('close failed');
    });

    it('returns the subscription that owns the dump, so the caller can stop it', async () => {
        const { appendFile, close } = mockDumpHandle();
        const { device, frames } = makeStreamingDevice();

        const subscription = writeReadDataToLogFile('esp-one.local', device, storagePath);
        ok(subscription);
        frames.next({ type: 1, payload: new Uint8Array([1]) });
        await vi.waitFor(() => expect(appendFile).toHaveBeenCalledTimes(1));

        subscription.unsubscribe();
        frames.next({ type: 1, payload: new Uint8Array([2]) });
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(appendFile).toHaveBeenCalledTimes(1);
    });
});
