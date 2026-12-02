import type { EspDevice, ReadData } from 'esphome-ts';
import { isRecord } from './typeguards.js';
import { EspSocket } from 'esphome-ts';
import { concatMap, map } from 'rxjs';
import { constants, promises as fs } from 'fs';
import type { FileHandle } from 'node:fs/promises';
import type { Observable, Subscription } from 'rxjs';
import { from } from 'rxjs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'path';

/**
 * Mirror every frame the device sends into a JSON-lines dump under Homebridge storage.
 *
 * Best-effort by contract: a failed append ends the dump for
 * that device instead of escaping as an unhandled RxJS error, which Homebridge's process
 * handler turns into a bridge restart. The returned subscription is the teardown handle and
 * belongs to the caller (CODING_STANDARDS: every subscription has an owner); `onWriteError`
 * reports the one failure so the caller can tell the user why dumps stopped.
 *
 * @returns The dump subscription, or `undefined` when the device exposes no socket to tap.
 */
export const writeReadDataToLogFile = (
    host: string,
    device: EspDevice,
    storagePath: string,
    onWriteError?: (error: unknown) => void,
): Subscription | undefined => {
    const espDevice: unknown = device;
    if (isRecord(espDevice) && espDevice.socket instanceof EspSocket) {
        const socket: EspSocket = espDevice.socket;
        const rawHost: unknown = host;
        const safeHost =
            typeof rawHost === 'string' ? rawHost.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) : 'unknown';
        const fileName = `esphome-log-${Date.now()}-${randomBytes(4).toString('hex')}-${safeHost}.json`;
        const parent = join(storagePath, 'homebridge-esphome');
        const directory = join(parent, 'debug');
        const ensurePrivateDirectory = async (path: string): Promise<void> => {
            try {
                await fs.mkdir(path, { mode: 0o700 });
            } catch (error) {
                if (!isRecord(error) || error.code !== 'EEXIST') {
                    throw error;
                }
            }
            const stat = await fs.lstat(path);
            if (
                !stat.isDirectory() ||
                (stat.mode & 0o077) !== 0 ||
                (typeof process.getuid === 'function' && stat.uid !== process.getuid())
            ) {
                throw new Error(`Debug directory is not private: ${path}`);
            }
        };
        let handle: FileHandle | undefined;
        let pending: Promise<void> | undefined;
        let stopped = false;
        let reported = false;
        const report = (error: unknown): void => {
            if (reported) return;
            reported = true;
            try {
                onWriteError?.(error);
            } catch {
                // A failing reporter must not defeat error containment.
            }
        };
        const append = async (data: Record<string, string | number>): Promise<void> => {
            if (!handle) {
                if (process.platform === 'win32') {
                    throw new Error('Raw debug dumps are disabled on Windows because private ACLs cannot be assured');
                }
                if (!isAbsolute(storagePath)) {
                    throw new Error('Homebridge storage path must be absolute');
                }
                // This checks the configured directory, not its ancestors or ACLs; callers
                // must place storage on a trusted path and filesystem.
                const storage = await fs.stat(storagePath);
                if (
                    !storage.isDirectory() ||
                    (storage.mode & 0o022) !== 0 ||
                    (typeof process.getuid === 'function' && storage.uid !== 0 && storage.uid !== process.getuid())
                ) {
                    throw new Error(`Homebridge storage directory is not secure: ${storagePath}`);
                }
                await ensurePrivateDirectory(parent);
                await ensurePrivateDirectory(directory);
                if (stopped) return;
                handle = await fs.open(
                    join(directory, fileName),
                    constants.O_WRONLY |
                        constants.O_APPEND |
                        constants.O_NOFOLLOW |
                        constants.O_CREAT |
                        constants.O_EXCL,
                    0o600,
                );
            }
            if (!stopped) await handle.appendFile(`${JSON.stringify(data)}\n`);
        };
        const subscription = socket.espData$
            .pipe(
                map((data: ReadData): Record<string, string | number> => ({
                    type: data.type,
                    payload: Buffer.from(data.payload).toString('base64'),
                    time: Date.now(),
                })),
                concatMap((data: Record<string, string | number>): Observable<void> => {
                    pending = append(data);
                    return from(pending);
                }),
            )
            .subscribe({ error: report });
        subscription.add(() => {
            stopped = true;
            // In-flight opening/writing cannot be cancelled. Close only after it settles;
            // teardown cannot return a rejecting promise to RxJS.
            void (pending ?? Promise.resolve())
                .catch(report)
                .then(async () => handle?.close())
                .catch(report);
        });
        return subscription;
    }
    return undefined;
};
