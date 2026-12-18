import type { BonjourService } from 'bonjour-hap';
import Bonjour from 'bonjour-hap';
import type { Logging } from 'homebridge';
import { isIPv4, isIPv6 } from 'node:net';
import { Observable } from 'rxjs';
import { map } from 'rxjs';

const DEFAULT_PORT = 6053;

export interface DiscoveryResult {
    host: string;
    port?: number;
    address?: string;
}

/**
 * Discovers esphome devices via mDNS.
 *
 * Teardown contract: unsubscribing from the returned Observable cancels the
 * discovery timeout, stops the mDNS browser, and destroys the underlying
 * Bonjour instance. The same release runs on completion, on error, and when
 * browser setup fails mid-subscribe. Late discovery events after teardown are
 * dropped.
 */
export const discoverDevices = (timeout: number, log: Logging): Observable<DiscoveryResult> => {
    return new Observable<BonjourService>((subscriber) => {
        const bonjour = new Bonjour();
        try {
            const browser = bonjour.find({ type: 'esphomelib' }, (service) => {
                subscriber.next(service);
            });
            const timeoutHandle = setTimeout(() => subscriber.complete(), timeout);
            // Runs on unsubscribe, completion, and error; adding it to an
            // already-closed subscriber — closed synchronously during find —
            // runs it immediately, so the timer never dangles.
            return () => {
                clearTimeout(timeoutHandle);
                try {
                    browser.stop();
                } finally {
                    bonjour.destroy();
                }
            };
        } catch (error) {
            // find() can throw after the browser registered itself: destroying
            // the instance stops registered browsers and closes the socket
            // before the error reaches the subscriber.
            bonjour.destroy();
            throw error;
        }
    }).pipe(
        map((findResult: BonjourService) => {
            log.info('HAP Device discovered', findResult.name);
            const address = findResult.addresses.find((addr) => {
                return (isIPv4(addr) && addr.substring(0, 7) !== '169.254') || isIPv6(addr);
            });
            const port = findResult.port && findResult.port !== DEFAULT_PORT ? findResult.port : undefined;
            return {
                host: findResult.host,
                port,
                address,
            };
        }),
    );
};
