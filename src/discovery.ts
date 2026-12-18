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
 * Bonjour instance. Late discovery events after teardown are dropped.
 */
export const discoverDevices = (timeout: number, log: Logging): Observable<DiscoveryResult> => {
    return new Observable<BonjourService>((subscriber) => {
        const bonjour = new Bonjour();
        const resources: {
            browser?: ReturnType<typeof bonjour.find>;
            timeoutHandle?: ReturnType<typeof setTimeout>;
        } = {};

        // Own the instance before find, which can throw or synchronously close the subscriber.
        subscriber.add(() => {
            clearTimeout(resources.timeoutHandle);
            try {
                resources.browser?.stop();
            } finally {
                bonjour.destroy();
            }
        });
        resources.browser = bonjour.find({ type: 'esphomelib' }, (service) => {
            subscriber.next(service);
        });
        if (subscriber.closed) {
            resources.browser.stop();
            return;
        }
        resources.timeoutHandle = setTimeout(() => subscriber.complete(), timeout);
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
