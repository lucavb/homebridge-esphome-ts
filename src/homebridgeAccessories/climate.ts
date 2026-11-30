import type { API, CharacteristicValue, PlatformAccessory } from 'homebridge';
import {
    ClimateComponent,
    ClimateAction,
    ClimateFanMode,
    ClimateMode,
    ClimateSwingMode,
    TemperatureUnit,
} from 'esphome-ts';
import type { BaseComponent, ClimateStateEvent } from 'esphome-ts';

import { bindComponent } from './componentBinding.js';
import type { ComponentBinding } from './componentBinding.js';

/**
 * Mapping conventions follow Home Assistant's HomeKit Thermostat bridge
 * (homeassistant/components/homekit/type_thermostats.py, climate_base.py,
 * climate_util.py):
 *
 * - ESPHome ClimateMode → HAP target state: OFF→OFF, HEAT→HEAT, COOL→COOL,
 *   HEAT_COOL (the legacy auto wire value 1) and AUTO (the newer value 6)→AUTO,
 *   FAN_ONLY/DRY→COOL — HA maps DRY and FAN_ONLY onto the COOL slot so a
 *   dry-only device still gets a usable mode control.
 * - ESPHome ClimateAction → HAP current state: OFF/IDLE→OFF, HEATING and
 *   DEFROSTING→HEAT, COOLING/DRYING/FAN→COOL (HA's HC_HASS_TO_HOMEKIT_ACTION).
 * - HAP temperatures are Celsius: a device reporting °F (or the protocol's °K)
 *   has every value converted, and TemperatureDisplayUnits follows the device
 *   unit (HAP has no Kelvin, so Kelvin devices read back as °C).
 * - The advertised visual temperature range becomes the characteristic's
 *   minValue/maxValue, clamped to ≥0 (negative bounds crash the Home app),
 *   rounded inward to the 0.1 step, keeping the HAP default step of 0.1 for
 *   unit-conversion precision (HA sets no minStep either).
 * - Two-point devices get Cooling/HeatingThresholdTemperature; a bare
 *   TargetTemperature write routes to the bound the current mode works with
 *   (HA's heat→low, cool→high routing); threshold writes send both bounds in
 *   one command because firmware validates low ≤ high only on a joint arrival.
 * - Fan modes map onto a linked Fanv2 service, built only when there is
 *   something to control — an ordered speed slider, an auto toggle the device
 *   can also leave, or a swing with an off position (HA's fan_chars gate plus
 *   that one condition; the AC protocol platforms hardcode CLIMATE_SWING_OFF
 *   into their supported sets — coolix, whirlpool, hitachi_ac344, tuya — and
 *   the config-driven thermostat core platform adds it only when configured,
 *   while the framework itself seeds nothing, so a custom component
 *   advertising swing without OFF simply gets no SwingMode characteristic,
 *   mirroring HA's has_swing_off_mode gate;
 *   type_thermostats.py builds no fan service for a plain on/off fan
 *   either): the ordered speeds [LOW, MIDDLE, MEDIUM, HIGH] become
 *   RotationSpeed steps (HA's ORDERED_FAN_SPEEDS), FAN_AUTO becomes
 *   TargetFanState, the Active toggle commands FAN_OFF/the on-mode, and swing
 *   becomes the binary SwingMode characteristic. CurrentFanState comes from
 *   the climate action (HA's HC_HASS_TO_HOMEKIT_FAN_STATE).
 * - Presets and custom fan/preset names have no HomeKit representation in
 *   HA's bridge either; they stay unexposed (commandable from ESPHome/HA side).
 *
 * Value characteristics whose device value can be legitimately absent (no
 * measurement yet) carry a live GET that throws (mapped to
 * SERVICE_COMMUNICATION_FAILURE) before the first report, like sensor.ts; the
 * matching project returns undefined so a missing_state frame never overwrites
 * the last real reading. Mode-like characteristics read the corresponding HAP
 * default (OFF / INACTIVE / MANUAL) while no state is known. Two-point AUTO/OFF
 * targets serve a bounded rest value, and the fan slider starts at 100 (HA's
 * initial value) and keeps the last position in non-speed modes. A value
 * that stays legitimately absent forever (a dead temperature sensor, a
 * two-point device whose thresholds were never initialized) keeps that GET
 * failing for the accessory's lifetime — iOS then renders the tile as
 * "No Response" while writes still work; that is the honest surface, the
 * sensor.ts convention.
 */

const isFahrenheit = (unit: TemperatureUnit): boolean => unit === TemperatureUnit.TEMPERATURE_UNIT_FAHRENHEIT;

const toCelsius = (value: number, unit: TemperatureUnit): number => {
    if (isFahrenheit(unit)) {
        return ((value - 32) * 5) / 9;
    }
    if (unit === TemperatureUnit.TEMPERATURE_UNIT_KELVIN) {
        return value - 273.15;
    }
    return value;
};

const fromCelsius = (celsius: number, unit: TemperatureUnit): number => {
    if (isFahrenheit(unit)) {
        return (celsius * 9) / 5 + 32;
    }
    if (unit === TemperatureUnit.TEMPERATURE_UNIT_KELVIN) {
        return celsius + 273.15;
    }
    return celsius;
};

/** How long a commanded mode/pair stays authoritative without a device echo. */
const COMMAND_CONFIRM_TIMEOUT_MS = 2_000;

/** HA's ordered fan speeds (climate_util.py ORDERED_FAN_SPEEDS), in HomeKit slider order. */
const ORDERED_FAN_SPEEDS = [
    ClimateFanMode.CLIMATE_FAN_LOW,
    ClimateFanMode.CLIMATE_FAN_MIDDLE,
    ClimateFanMode.CLIMATE_FAN_MEDIUM,
    ClimateFanMode.CLIMATE_FAN_HIGH,
];

/**
 * The ClimateMode values this mapping understands. The proto decoder
 * pushes raw int32s into supportedModes and the getter passes them
 * through unfiltered, so a future firmware enum value would otherwise
 * park on the COOL slot through modeToHomeKit's default branch — where
 * every COOL write then throws because homeKitToMode finds no backing
 * mode. Unknown advertised values drop out of validValues instead, like
 * HA's HomeKit bridge drops unknown hvac_modes from its list.
 */
const KNOWN_CLIMATE_MODES = new Set<ClimateMode>([
    ClimateMode.CLIMATE_MODE_OFF,
    ClimateMode.CLIMATE_MODE_HEAT,
    ClimateMode.CLIMATE_MODE_COOL,
    ClimateMode.CLIMATE_MODE_HEAT_COOL,
    ClimateMode.CLIMATE_MODE_AUTO,
    ClimateMode.CLIMATE_MODE_DRY,
    ClimateMode.CLIMATE_MODE_FAN_ONLY,
]);

/**
 * HA's percentage_to_ordered_list_item: a percentage picks the
 * ceil(percentage·n/100)-th item, clamped into the list.
 */
const fanSpeedForPercentage = (speeds: ClimateFanMode[], percentage: number): ClimateFanMode => {
    const index = Math.min(speeds.length, Math.max(1, Math.ceil((percentage * speeds.length) / 100)));
    return speeds[index - 1];
};

/**
 * Inverse of {@link fanSpeedForPercentage}: the item's 1-based index becomes
 * floor(index·100/n) (HA's ordered_list_item_to_percentage is floor division).
 */
const percentageForFanSpeed = (speeds: ClimateFanMode[], fanMode: ClimateFanMode): number =>
    Math.floor(((speeds.indexOf(fanMode) + 1) * 100) / speeds.length);

export const climateHelper = (
    component: BaseComponent,
    accessory: PlatformAccessory,
    api: API,
): (() => void) | undefined => {
    if (!(component instanceof ClimateComponent)) {
        return undefined;
    }
    const { Characteristic: CharacteristicClass, Service } = api.hap;
    const { TemperatureDisplayUnits, TargetHeatingCoolingState, CurrentHeatingCoolingState } = CharacteristicClass;

    const unit = component.temperatureUnit;
    /** Device-unit value → HAP Celsius; undefined passes through. */
    const toHap = (value: number | undefined): number | undefined =>
        value === undefined ? undefined : toCelsius(value, unit);
    /** HAP Celsius → device unit. */
    const toDevice = (celsius: number): number => fromCelsius(celsius, unit);
    /** A live accessor that must have reported before a GET can answer. */
    const reported = <T>(value: T | undefined, label: string): T => {
        if (value === undefined) {
            throw new Error(`${label} not reported yet`);
        }
        return value;
    };

    /** ESPHome mode → HAP target state (HA's HC_HASS_TO_HOMEKIT preference order). */
    const modeToHomeKit = (mode: ClimateMode): number => {
        if (mode === ClimateMode.CLIMATE_MODE_OFF) {
            return TargetHeatingCoolingState.OFF;
        }
        if (mode === ClimateMode.CLIMATE_MODE_HEAT) {
            return TargetHeatingCoolingState.HEAT;
        }
        if (mode === ClimateMode.CLIMATE_MODE_HEAT_COOL || mode === ClimateMode.CLIMATE_MODE_AUTO) {
            return TargetHeatingCoolingState.AUTO;
        }
        // COOL, DRY and FAN_ONLY all drive the COOL slot (HA's mapping).
        return TargetHeatingCoolingState.COOL;
    };

    /**
     * HAP target state → ESPHome mode. The COOL slot drives a COOL device, else
     * DRY, else FAN_ONLY — HA maps all three onto the COOL slot, and where HA
     * must pick between DRY and FAN_ONLY its reverse dict keeps whichever the
     * comprehension visited last (FAN_ONLY); this plugin deliberately prefers
     * DRY as the mode closer to actual cooling. AUTO prefers the legacy
     * HEAT_COOL wire value like HA prefers HVACMode HEAT_COOL over AUTO.
     * Undefined when the HAP value maps to nothing the device advertises.
     *
     * Divergence from HA, documented: HA also accepts a target mode the device
     * does not support (`allow_invalid_client_values`) and re-routes Siri's
     * unconditional AUTO writes to HEAT or COOL by target-vs-current temperature
     * (type_thermostats.py HC_HEAT_COOL_PREFER_*). hap-nodejs has no
     * allow-invalid-values escape — the validValues props reject such a write
     * before this handler runs — so a Siri "cool to…" on a heat/cool-only
     * device fails with a write error instead of being silently re-routed.
     */
    const homeKitToMode = (value: number): ClimateMode | undefined => {
        const supported = component.supportedModes;
        const firstSupported = (...candidates: ClimateMode[]): ClimateMode | undefined =>
            candidates.find((candidate) => supported.includes(candidate));
        switch (value) {
            case TargetHeatingCoolingState.OFF:
                // OFF is only accepted when advertised: esphome-ts sends it,
                // but firmware that removed OFF from its supported set
                // warn-and-drops it, so hap would otherwise store a mode the
                // device never applied. The read still offers OFF when the
                // device reports it (validValues always includes it).
                return supported.includes(ClimateMode.CLIMATE_MODE_OFF) ? ClimateMode.CLIMATE_MODE_OFF : undefined;
            case TargetHeatingCoolingState.HEAT:
                return firstSupported(ClimateMode.CLIMATE_MODE_HEAT);
            case TargetHeatingCoolingState.COOL:
                return firstSupported(
                    ClimateMode.CLIMATE_MODE_COOL,
                    ClimateMode.CLIMATE_MODE_DRY,
                    ClimateMode.CLIMATE_MODE_FAN_ONLY,
                );
            case TargetHeatingCoolingState.AUTO:
                return firstSupported(ClimateMode.CLIMATE_MODE_HEAT_COOL, ClimateMode.CLIMATE_MODE_AUTO);
        }
        return undefined;
    };

    /**
     * HAP values HomeKit may target: the advertised modes plus OFF. OFF is
     * always offered so a device that reports OFF while omitting it from
     * supportedModes stays representable — otherwise hap's validValues would
     * rewrite the GET to the first advertised mode. The write handler still
     * rejects OFF when the device does not advertise it, because esphome-ts
     * would send it and firmware that removed OFF warn-and-drops it.
     */
    const validTargetValues = (): number[] | undefined => {
        const supported = component.supportedModes;
        if (supported.length === 0) {
            return undefined; // nothing advertised: keep the HAP class defaults
        }
        // Filter before mapping: an advertised value this mapping does not
        // know must not occupy a HAP slot its write handler cannot back.
        const known = supported.filter((mode) => KNOWN_CLIMATE_MODES.has(mode));
        return [...new Set([TargetHeatingCoolingState.OFF, ...known.map(modeToHomeKit)])].sort((a, b) => a - b);
    };
    const validValues = validTargetValues();

    /**
     * The mode HomeKit last commanded, ahead of the device echo. Siri and
     * automations batch a mode change and a setpoint into one HAP request, so
     * the two-point setpoint routing must follow the commanded mode, not the
     * stale echo — the same echo-lag class cover.ts solves with its
     * commandedTarget. Only a mode-field change re-syncs this through the
     * state push (a mode echo always differs in the mode field, so
     * esphome-ts's shallow-dedup never drops it); an unrelated push — a
     * current-temperature tick still carrying the pre-command mode — can
     * neither confirm nor refute the command and keeps it, the same intent
     * cover.ts applies to its commandedTarget while the cover reports moving
     * (cover.ts reconciles on any reported idle state; here only a
     * mode-field change or the confirm deadline ends the bridge). A refused
     * write produces no mode echo, and the confirm deadline ends the bridge
     * instead.
     */
    let commandedMode: ClimateMode | undefined;
    /** The last mode a state push reported, to tell a mode change from an unrelated push. */
    let lastReportedMode: ClimateMode | undefined;
    let modeDeadline: ReturnType<typeof setTimeout> | undefined;
    /** Freshest mode knowledge: the commanded mode before the echo, the echo after it. */
    const routingMode = (): ClimateMode | undefined => commandedMode ?? component.mode;

    /** ESPHome action → HAP current state (HA's HC_HASS_TO_HOMEKIT_ACTION). */
    const actionToHomeKit = (action: ClimateAction | undefined): number => {
        if (action === ClimateAction.CLIMATE_ACTION_HEATING || action === ClimateAction.CLIMATE_ACTION_DEFROSTING) {
            return CurrentHeatingCoolingState.HEAT;
        }
        if (
            action === ClimateAction.CLIMATE_ACTION_COOLING ||
            action === ClimateAction.CLIMATE_ACTION_DRYING ||
            action === ClimateAction.CLIMATE_ACTION_FAN
        ) {
            return CurrentHeatingCoolingState.COOL;
        }
        // OFF, IDLE and no valid state yet.
        return CurrentHeatingCoolingState.OFF;
    };

    /**
     * The advertised visual range as HAP props, HA-style (climate_util.py
     * get_temperature_range_from_state): converted to Celsius, order-corrected,
     * rounded inward to the 0.1 step so the advertised bounds stay exactly
     * representable on the slider's step grid and a slider write lands within
     * the visual range — HA's convention; the firmware itself validates only
     * NaN, feature mismatches and low > high, never the visual range — and
     * min clamped to ≥0 (the Home app cannot render negative bounds). The
     * rounding runs on the decoded float32 value like
     * HA's does, so a bound whose float32 noise crosses a 0.1 boundary can
     * round a full step inward (an advertised 20.2 may become 20.3) — bounded
     * range loss only, never an out-of-range write. Undefined when the
     * advertised range is degenerate — proto-default 0..0 from firmware that
     * sends none, or an all-negative range the ≥0 clamp collapses — keeping
     * the HAP class defaults instead (a HomeKit slider cannot reach
     * below-zero setpoints either way).
     */
    const temperatureRangeProps = (): { minValue: number; maxValue: number } | undefined => {
        const min = toCelsius(component.visualMinTemperature, unit);
        const max = toCelsius(component.visualMaxTemperature, unit);
        const [low, high] = min <= max ? [min, max] : [max, min];
        let roundedMin = Math.ceil(low * 10) / 10;
        let roundedMax = Math.floor(high * 10) / 10;
        if (roundedMin > roundedMax) {
            roundedMin = low;
            roundedMax = high;
        }
        roundedMin = Math.max(roundedMin, 0);
        if (roundedMax <= roundedMin) {
            return undefined;
        }
        return { minValue: roundedMin, maxValue: roundedMax };
    };
    /** Converted, order-corrected visual range before the 0.1 inward rounding. */
    const temperatureBounds = (): { min: number; max: number } | undefined => {
        const min = toCelsius(component.visualMinTemperature, unit);
        const max = toCelsius(component.visualMaxTemperature, unit);
        const [low, high] = min <= max ? [min, max] : [max, min];
        const clampedMin = Math.max(low, 0);
        return high > clampedMin ? { min: clampedMin, max: high } : undefined;
    };
    const bounds = temperatureBounds();
    const rangeProps = temperatureRangeProps();

    /** The single bound the HAP slot works with, or undefined for AUTO/OFF. */
    const targetBoundForSlot = (slot: number): number | undefined => {
        if (slot === TargetHeatingCoolingState.HEAT) {
            return toHap(component.targetTemperatureLow);
        }
        if (slot === TargetHeatingCoolingState.COOL) {
            return toHap(component.targetTemperatureHigh);
        }
        return undefined;
    };

    /**
     * The single-setpoint view of the target, HA-style (type_thermostats.py
     * async_update_state): two-point devices serve the low bound while heating
     * and the high bound while cooling; in heat/cool mode HomeKit renders the
     * threshold pair instead, so no single target exists.
     */
    const liveTarget = (): number | undefined => {
        if (component.supportsTwoPointTargetTemperature) {
            const mode = component.mode;
            if (mode === undefined) {
                return undefined;
            }
            // Route by the HAP slot, not the raw ESPHome mode: DRY and FAN_ONLY
            // share the COOL slot, so they serve the high bound like COOL.
            return targetBoundForSlot(modeToHomeKit(mode));
        }
        return toHap(component.targetTemperature);
    };

    /**
     * GET view of the single target. A write routes by the commanded mode, so
     * the read must too (a batched mode+setpoint write is visible to a GET
     * before the mode echo). The HEAT/COOL slot bound is served as the device
     * reports it, even outside the advertised range — that is the device's
     * real target, and real hap clamps the served GET into the slider range
     * (logging a characteristicWarning per clamp, so a device whose target
     * sits outside its own advertised range produces recurring log lines —
     * accepted as the price of serving the true value).
     * In AUTO/OFF a two-point device has no single setpoint (HomeKit uses the
     * threshold pair), but a GET needs a bounded rest value: serve the high
     * bound (or the low one) only when it is inside the advertised range, and
     * when the advertised range is degenerate (no usable bounds) still reject
     * the proto-default 0 — a zero rest value is not a usable answer. The
     * unrounded conversion bounds are used so a °F/°K bound is not rejected
     * by the slider's inward rounding.
     */
    const liveTargetForRead = (): number | undefined => {
        if (!component.supportsTwoPointTargetTemperature) {
            return liveTarget();
        }
        const mode = routingMode();
        if (mode === undefined) {
            return undefined;
        }
        const bound = targetBoundForSlot(modeToHomeKit(mode));
        if (bound !== undefined) {
            return bound;
        }
        for (const candidate of [
            targetBoundForSlot(TargetHeatingCoolingState.COOL),
            targetBoundForSlot(TargetHeatingCoolingState.HEAT),
        ]) {
            if (candidate === undefined) {
                continue;
            }
            if (bounds === undefined ? candidate !== 0 : candidate >= bounds.min && candidate <= bounds.max) {
                return candidate;
            }
        }
        return undefined;
    };

    /**
     * Same-tick coalescing for two-point writes: HomeKit may put both
     * thresholds in one request; hap invokes the handlers in array order
     * without awaiting them, so their synchronous prefixes run one by one.
     * Keep the pending pair in device units, then send one joint command on
     * a microtask so neither side is filled from the pre-write echo. The
     * firmware only validates low ≤ high on a joint arrival, so this is also
     * the only safe way to move one bound without inverting the range.
     */
    let pendingLow: number | undefined;
    let pendingHigh: number | undefined;
    let pendingRangeFlush: Promise<void> | undefined;
    // The last pair sent, retained until a device echo arrives: a second
    // request before the echo must use it as the unchanged side, not the stale
    // pre-command state (the same class as commandedMode).
    let commandedLow: number | undefined;
    let commandedHigh: number | undefined;
    let preCommandLow: number | undefined;
    let preCommandHigh: number | undefined;
    let rangeDeadline: ReturnType<typeof setTimeout> | undefined;
    let rangeCommandMode: ClimateMode | undefined;

    const pendingLowDevice = (): number | undefined => pendingLow ?? commandedLow ?? component.targetTemperatureLow;
    const pendingHighDevice = (): number | undefined => pendingHigh ?? commandedHigh ?? component.targetTemperatureHigh;

    const clearRangeDeadline = (): void => {
        if (rangeDeadline !== undefined) {
            clearTimeout(rangeDeadline);
            rangeDeadline = undefined;
        }
    };

    const clearModeDeadline = (): void => {
        if (modeDeadline !== undefined) {
            clearTimeout(modeDeadline);
            modeDeadline = undefined;
        }
    };

    /**
     * Ends the mode bridge — the clearRangeEpoch counterpart, so both end
     * sites share one source; clearing an already-fired deadline handle is
     * a no-op, which makes the timeout callback and the state push
     * equivalent callers.
     */
    const clearModeEpoch = (): void => {
        commandedMode = undefined;
        clearModeDeadline();
    };

    const clearRangeEpoch = (): void => {
        commandedLow = undefined;
        commandedHigh = undefined;
        preCommandLow = undefined;
        preCommandHigh = undefined;
        rangeCommandMode = undefined;
        clearRangeDeadline();
    };

    /**
     * A matching echo confirms the pair; a pair different from both the command
     * and the pre-command echo is the device's answer; a stale pre-command pair
     * keeps the command until the deadline, so a second gesture still builds
     * on what HomeKit asked for. The mode side of the epoch never ends here on
     * a mere mismatch: between the flush and the mode echo every push still
     * carries the pre-command mode, and that mismatch is the pending mode
     * command, not a mode change — the batched-write window this machinery
     * exists for. Clearing on it would let a second gesture fill the unchanged
     * side from the stale pre-command pair and silently re-command the first
     * gesture's bound away. A genuine mode-field change ends the epoch in the
     * mode row's project instead.
     * The echo-match disjunct documents the confirmation case — removing it
     * is behavior-preserving, because a matching pair differs from the
     * pre-command pair unless the command was a no-op, and then the commanded
     * and live fills agree either way. Real echoes are float32-decoded, so a
     * commanded double off the float32 grid (20.3, °F halves) matches only
     * through the stale-or-changed disjunct — the same outcome, which is why
     * the spec harness pinning it with raw doubles loses nothing.
     * One interleaving stays ambiguous: ESPHome echoes carry no command id,
     * so while a second gesture's pair command is still outstanding the
     * first gesture's echo matches neither the newer command nor the newer
     * pre-command pair, ends the newer epoch through the changed-pair side,
     * and a later write fills from the live pair — the values the device
     * actually reports. Inherent to the protocol's echo model, bounded by
     * the 2 s deadline.
     */
    const reconcileRange = (state: ClimateStateEvent): void => {
        if (state.missingState || commandedLow === undefined || commandedHigh === undefined) {
            return;
        }
        const low = component.targetTemperatureLow;
        const high = component.targetTemperatureHigh;
        const matches = low === commandedLow && high === commandedHigh;
        const stale = low === preCommandLow && high === preCommandHigh;
        if (matches || !stale) {
            clearRangeEpoch();
        }
    };

    const flushRange = (): Promise<void> => {
        if (pendingRangeFlush === undefined) {
            pendingRangeFlush = Promise.resolve().then(() => {
                const low = pendingLow;
                const high = pendingHigh;
                pendingLow = undefined;
                pendingHigh = undefined;
                pendingRangeFlush = undefined;
                if (low !== undefined && high !== undefined) {
                    preCommandLow = component.targetTemperatureLow;
                    preCommandHigh = component.targetTemperatureHigh;
                    // Capture the mode the write routed by, not the raw
                    // reported mode: a batched mode+setpoint request flushes
                    // the range before the mode echo, so the epoch must
                    // survive the accessory's own mode echo.
                    rangeCommandMode = routingMode();
                    commandedLow = low;
                    commandedHigh = high;
                    clearRangeDeadline();
                    rangeDeadline = setTimeout(clearRangeEpoch, COMMAND_CONFIRM_TIMEOUT_MS);
                    rangeDeadline.unref?.();
                    // Armed before the send, like the mode epoch: the transport
                    // reports failures on the rxjs error channel, never
                    // synchronously here, so a failed send cannot strand a live
                    // epoch in production.
                    component.setTargetTemperatureRange(low, high);
                }
            });
        }
        return pendingRangeFlush;
    };

    const applyRange = (value: CharacteristicValue, moved: 'low' | 'high'): void | Promise<void> => {
        if (typeof value !== 'number') {
            return;
        }
        const movedDevice = toDevice(value);
        if (moved === 'low') {
            const high = pendingHighDevice();
            pendingLow = movedDevice;
            pendingHigh = high === undefined || high < movedDevice ? movedDevice : high;
        } else {
            const low = pendingLowDevice();
            pendingLow = low === undefined || low > movedDevice ? movedDevice : low;
            pendingHigh = movedDevice;
        }
        return flushRange();
    };

    const bindings: ComponentBinding[] = [
        {
            service: Service.Thermostat,
            name: component.name,
            characteristic: TargetHeatingCoolingState,
            props: validValues === undefined ? undefined : { validValues },
            read: () => {
                const mode = routingMode();
                if (mode !== undefined) {
                    const target = modeToHomeKit(mode);
                    // Mirror the push guard: a firmware mode outside the
                    // advertised set stays unrepresentable rather than
                    // serving a value the push path refuses.
                    if (validValues === undefined || validValues.includes(target)) {
                        return target;
                    }
                }
                // No valid/representable state: serve OFF — it is always in
                // validValues and is hap's own getDefaultValue for the list.
                return TargetHeatingCoolingState.OFF;
            },
            apply: (value) => {
                if (typeof value !== 'number') {
                    return;
                }
                const mode = homeKitToMode(value);
                if (mode === undefined) {
                    // hap accepted the write (OFF is always in validValues),
                    // but the device cannot apply it. Throw so hap keeps the
                    // previous value instead of storing an uncommanded mode.
                    throw new Error('target mode is not supported by the device');
                }
                commandedMode = mode;
                clearModeDeadline();
                // No mode echo within the confirm window — firmware that
                // warn-and-drops a command publishes no mode change — so
                // the reported mode is the freshest knowledge again.
                modeDeadline = setTimeout(clearModeEpoch, COMMAND_CONFIRM_TIMEOUT_MS);
                modeDeadline.unref?.();
                // Armed before the send, like the range epoch: the transport
                // reports failures on the rxjs error channel, never
                // synchronously here, so a failed send cannot strand a live
                // bridge in production.
                component.setMode(mode);
            },
            // The mode getter suppresses missing_state frames and collapses
            // values outside the known enum range to undefined, so the push
            // side below needs no flag check (unlike the rows whose getters
            // would map undefined onto a concrete OFF/INACTIVE claim). The
            // change detection instead observes the raw frame value: a
            // mode-field change to a value the library cannot name still
            // moved the device's mode context, and HA's handling agrees —
            // its esphome integration maps an unknown reported mode to no
            // hvac_mode and its setpoint routing then drops, rather than
            // keeping a stale command context alive.
            project: (state: ClimateStateEvent) => {
                const observedMode = state.missingState ? undefined : state.mode;
                if (observedMode !== undefined && observedMode !== lastReportedMode) {
                    // The mode field changed: our command echoed or a
                    // foreign client moved the device — the report is
                    // fresher than any outstanding command either way, so
                    // the bridge ends. A push that did not change the mode
                    // can neither confirm nor refute a command and keeps it.
                    clearModeEpoch();
                    // A mode-field change to a mode other than the one a
                    // range command was issued under also ends that range
                    // epoch: the device's mode context moved on, so the
                    // commanded pair must no longer prime a later write.
                    // Pre-echo pushes never reach here — they carry the
                    // unchanged pre-command mode — which is why the epoch
                    // survives them; the mode echo of the epoch's own
                    // batched command equals rangeCommandMode and leaves
                    // the pair to reconcileRange's echo-match.
                    if (rangeCommandMode !== undefined && observedMode !== rangeCommandMode) {
                        clearRangeEpoch();
                    }
                    lastReportedMode = observedMode;
                }
                const mode = component.mode;
                if (mode === undefined) {
                    return undefined;
                }
                // HA pushes the slot-shared value for modes that share a HAP
                // slot (a COOL+DRY device in DRY shows COOL —
                // type_thermostats.py pushes the mapped slot whenever it has
                // any backing mode). A mode mapping onto no advertised slot at
                // all (firmware reporting outside its own list) is not pushed:
                // it would land outside the characteristic's validValues —
                // HA's "Cannot map hvac target mode" case. Like the read, the
                // pushed value follows the commanded mode until the echo, so
                // an unrelated push cannot visually revert the tile to the
                // stale device mode.
                const target = modeToHomeKit(commandedMode ?? mode);
                return validValues === undefined || validValues.includes(target) ? target : undefined;
            },
        },
        {
            // Live GET (sensor.ts pattern) when the Component exposes a current
            // temperature: before the first measurement the GET throws, while a
            // missing_state frame must not overwrite the last real reading — the
            // push skips instead. A sensorless climate leaves the mandatory
            // characteristic to its HAP default (read: null).
            service: Service.Thermostat,
            name: component.name,
            characteristic: CharacteristicClass.CurrentTemperature,
            read: component.supportsCurrentTemperature
                ? () => reported(toHap(component.currentTemperature), 'current temperature')
                : null,
            project: component.supportsCurrentTemperature ? () => toHap(component.currentTemperature) : undefined,
        },
        {
            service: Service.Thermostat,
            name: component.name,
            characteristic: CharacteristicClass.TargetTemperature,
            props: rangeProps,
            read: () => reported(liveTargetForRead(), 'target temperature'),
            apply: (value) => {
                if (typeof value !== 'number') {
                    return;
                }
                if (!component.supportsTwoPointTargetTemperature) {
                    // No commanded bridge on the single-setpoint path: unlike
                    // the mode and the two-point pair nothing later builds on
                    // it, so until the echo a state push can project the stale
                    // device target back over the stored write — a display
                    // flap accepted as the echo-latency window.
                    component.setTargetTemperature(toDevice(value));
                    return;
                }
                // Route by the HAP slot, not the raw ESPHome mode: DRY and
                // FAN_ONLY share the COOL slot. The routing follows the
                // commanded mode so a batched Siri write pairs the mode with
                // the setpoint before the device echoes the mode change. hap
                // invokes a request's write handlers in array order without
                // awaiting them, so the mode write's synchronous prefix runs
                // before the setpoint write consults the routing; a
                // setpoint-first batch routes by the still-stale reported
                // mode and drops, like HA's routing by the entity state
                // does.
                const mode = routingMode();
                if (mode === undefined) {
                    return;
                }
                const slot = modeToHomeKit(mode);
                if (slot === TargetHeatingCoolingState.HEAT) {
                    return applyRange(value, 'low');
                }
                if (slot === TargetHeatingCoolingState.COOL) {
                    return applyRange(value, 'high');
                }
                // AUTO/OFF have no single bound to move: the write drops
                // (HA logs and drops the same), hap still stores the value,
                // and this row projects nothing in AUTO/OFF, so only a new
                // GET — the bounded rest value — or a later HEAT/COOL-mode
                // push corrects the tile.
                return;
            },
            project: () => liveTarget(),
        },
        {
            // Static per discovery: HAP has no Kelvin, so Fahrenheit devices
            // display °F and every other unit displays °C alongside converted
            // values.
            service: Service.Thermostat,
            name: component.name,
            characteristic: TemperatureDisplayUnits,
            read: () => (isFahrenheit(unit) ? TemperatureDisplayUnits.FAHRENHEIT : TemperatureDisplayUnits.CELSIUS),
        },
    ];

    // Devices that report an action get the live current-state row; without it
    // the characteristic stays at its HAP default OFF.
    if (component.supportsAction) {
        bindings.unshift({
            service: Service.Thermostat,
            name: component.name,
            characteristic: CurrentHeatingCoolingState,
            read: () => actionToHomeKit(component.action),
            project: (state: ClimateStateEvent) => (state.missingState ? undefined : actionToHomeKit(component.action)),
        });
    }

    /**
     * Threshold pair for two-point devices. A write sends both bounds in one
     * command (firmware validates low ≤ high only on a joint arrival); the
     * unchanged side comes from the pending pair or the live device state,
     * collapsing onto the moved side when it is missing or would invert the
     * range. HA keeps a 5°C deadband instead — an HA comfort convention the
     * firmware does not enforce, so none is invented here.
     *
     * The projections below serve the live bounds even while a commanded pair
     * is outstanding: the write side is protected (pending/commanded pair),
     * but until the echo arrives an unrelated push can briefly project the
     * pre-command bounds back over the stored write — a display flap accepted
     * as the echo-latency window; a read-side bridge would duplicate the
     * epoch machinery for display only.
     *
     * Divergence from HA, documented: HA clamps the constructed pair into the
     * advertised visual range and fills the unchanged side from the stored
     * HAP characteristic value (climate_util.py resolve_target_temp_range;
     * type_thermostats.py seeds 19/23); this plugin forwards the live
     * unchanged bound — the device's real state, with the moved side already
     * slider-bounded — and clamps no pair range, since the firmware's
     * low ≤ high check is the only bound the protocol enforces.
     */
    if (component.supportsTwoPointTargetTemperature) {
        const liveLow = (): number | undefined => toHap(component.targetTemperatureLow);
        const liveHigh = (): number | undefined => toHap(component.targetTemperatureHigh);
        bindings.push(
            {
                service: Service.Thermostat,
                name: component.name,
                characteristic: CharacteristicClass.CoolingThresholdTemperature,
                props: rangeProps,
                read: () => reported(liveHigh(), 'cooling threshold'),
                apply: (value) => applyRange(value, 'high'),
                project: (state: ClimateStateEvent) => {
                    reconcileRange(state);
                    return liveHigh();
                },
            },
            {
                service: Service.Thermostat,
                name: component.name,
                characteristic: CharacteristicClass.HeatingThresholdTemperature,
                props: rangeProps,
                read: () => reported(liveLow(), 'heating threshold'),
                apply: (value) => applyRange(value, 'low'),
                project: (state: ClimateStateEvent) => {
                    reconcileRange(state);
                    return liveLow();
                },
            },
        );
    }

    if (component.supportsCurrentHumidity) {
        // Live GET; before the first measurement it throws and the push skips.
        bindings.push({
            service: Service.Thermostat,
            name: component.name,
            characteristic: CharacteristicClass.CurrentRelativeHumidity,
            read: () => reported(component.currentHumidity, 'current humidity'),
            project: () => component.currentHumidity,
        });
    }
    if (component.supportsTargetHumidity) {
        // Min bound only: HA reports the Home app shifts the slider range when
        // a max humidity is set (type_thermostats.py TargetRelativeHumidity).
        // A minimum outside HAP's 0..100 domain is discarded (not clamped);
        // hap's setProps throws when minValue exceeds the class maxValue.
        const humidityMin = component.visualMinHumidity;
        const minHumidity = humidityMin > 0 && humidityMin <= 100 ? { minValue: humidityMin } : undefined;
        bindings.push({
            service: Service.Thermostat,
            name: component.name,
            characteristic: CharacteristicClass.TargetRelativeHumidity,
            props: minHumidity,
            read: () => reported(component.targetHumidity, 'target humidity'),
            apply: (value) => {
                if (typeof value === 'number') {
                    component.setTargetHumidity(value);
                }
            },
            project: () => component.targetHumidity,
        });
    }

    /**
     * Linked Fanv2 service (HA climate_base.py _configure_fan_service): built
     * only when there is something to control — ordered speeds, an auto toggle
     * the device can also leave (FAN_AUTO with FAN_ON or speeds to fall back
     * on), or a swing.
     */
    const speeds = ORDERED_FAN_SPEEDS.filter((speed) => component.supportedFanModes.includes(speed));
    const hasAutoToggle =
        component.supportedFanModes.includes(ClimateFanMode.CLIMATE_FAN_AUTO) &&
        (component.supportedFanModes.includes(ClimateFanMode.CLIMATE_FAN_ON) || speeds.length > 0);
    const swingOnMode = [
        ClimateSwingMode.CLIMATE_SWING_BOTH,
        ClimateSwingMode.CLIMATE_SWING_HORIZONTAL,
        ClimateSwingMode.CLIMATE_SWING_VERTICAL,
    ].find((mode) => component.supportedSwingModes.includes(mode));
    const hasSwingToggle =
        swingOnMode !== undefined && component.supportedSwingModes.includes(ClimateSwingMode.CLIMATE_SWING_OFF);

    if (speeds.length > 0 || hasAutoToggle || hasSwingToggle) {
        const { Active, CurrentFanState, RotationSpeed, SwingMode, TargetFanState } = CharacteristicClass;
        /**
         * The mode a fan-on write picks: HA's 50% speed item when ordered
         * speeds exist, else FAN_ON (climate_base.py _get_on_mode prefers the
         * speed over FAN_ON).
         */
        const onMode =
            speeds.length > 0
                ? fanSpeedForPercentage(speeds, 50)
                : component.supportedFanModes.includes(ClimateFanMode.CLIMATE_FAN_ON)
                  ? ClimateFanMode.CLIMATE_FAN_ON
                  : undefined;
        const fanOffMode = component.supportedFanModes.includes(ClimateFanMode.CLIMATE_FAN_OFF)
            ? ClimateFanMode.CLIMATE_FAN_OFF
            : undefined;
        const isFanActive = (): boolean => {
            const mode = component.mode;
            if (mode === undefined || mode === ClimateMode.CLIMATE_MODE_OFF) {
                return false;
            }
            const fanMode = component.fanMode;
            if (fanMode !== undefined) {
                return fanMode !== ClimateFanMode.CLIMATE_FAN_OFF;
            }
            if (component.customFanMode !== undefined) {
                return true;
            }
            // No regular fan modes at all means the Fanv2 exists for swing;
            // mirror climate activity like HA (a missing fan_mode is not "off").
            return component.supportedFanModes.length === 0;
        };
        /**
         * Slider position for the current regular fan mode. Non-speed modes
         * keep the last position (HA). HA initializes RotationSpeed to 100;
         * HAP's class default is 0, which would read as off, so 100 is the
         * benign rest value for an AUTO/custom-first session instead of a
         * permanent GET failure.
         */
        let lastSpeed = 100;
        const speedForCurrentMode = (): number | undefined => {
            const fanMode = component.fanMode;
            return fanMode === undefined || !speeds.includes(fanMode)
                ? undefined
                : percentageForFanSpeed(speeds, fanMode);
        };
        const fanBindings: ComponentBinding[] = [
            {
                // Active is mandatory on Fanv2. A direction the device cannot
                // obey (off without FAN_OFF, on without an on-mode) rejects the
                // write — the binding converts the throw into a HapStatusError,
                // hap does not store the value, and the tile stays unchanged,
                // like HA's _reject_char_write in _set_fan_active. Silent
                // acceptance would be worse: esphome-ts shallow-dedups identical
                // re-sent states, so a stored-but-uncommanded toggle never
                // corrects. Divergence from HA, documented: _set_fan_active
                // rejects every Active write when FAN_OFF is missing, so HA's
                // Active is dead on a speeds-without-FAN_OFF device; this
                // plugin still accepts the on-direction there and commands the
                // on-mode. The read follows climate activity even on a
                // swing-only service (HA sets Active=1 while the climate is
                // on), while writes still reject when there is no fan
                // direction to command — the read/write asymmetry is
                // deliberate.
                service: Service.Fanv2,
                name: `${component.name} Fan`,
                characteristic: Active,
                read: () => (isFanActive() ? Active.ACTIVE : Active.INACTIVE),
                apply: (value) => {
                    if (value === Active.INACTIVE) {
                        if (fanOffMode === undefined) {
                            throw new Error('device has no off fan mode');
                        }
                        component.setFanMode(fanOffMode);
                        return;
                    }
                    if (onMode === undefined) {
                        throw new Error('device has no on fan mode');
                    }
                    component.setFanMode(onMode);
                },
                project: (state: ClimateStateEvent) =>
                    state.missingState ? undefined : isFanActive() ? Active.ACTIVE : Active.INACTIVE,
            },
        ];
        if (speeds.length > 0) {
            fanBindings.push({
                // HA slider semantics (climate_util.py fan_speed_to_mode): the
                // percentage shifts down by one before percentage_to_ordered_
                // list_item picks the item, "so the lowest slider step maps to
                // the first ordered speed". Non-speed modes keep the last
                // slider position, so no push happens for them. The shift also
                // keeps hap's unquantized fractional minStep deliveries
                // (66.67 for three speeds) on the speed they visually
                // represent, and moves the integer-write boundaries one point
                // up (3 speeds: 35, not 34, first maps to the middle speed) —
                // HA's boundaries behave identically.
                service: Service.Fanv2,
                name: `${component.name} Fan`,
                characteristic: RotationSpeed,
                // The minStep detent is safe here though fan.ts refuses one:
                // ORDERED_FAN_SPEEDS is a fixed four-item list, and hap's
                // step-adjusted maxValue keeps 100 through ten steps — the
                // first loss count is eleven (fan.ts documents the loss
                // list).
                props: { minStep: 100 / speeds.length },
                read: () => speedForCurrentMode() ?? lastSpeed,
                apply: (value) => {
                    // HA's `0 < speed` guard drops a slider-floor write the
                    // same way; hap stores the dropped 0 until the next push
                    // corrects the slider.
                    if (typeof value === 'number' && value > 0) {
                        component.setFanMode(fanSpeedForPercentage(speeds, value - 1));
                    }
                },
                project: () => {
                    const speed = speedForCurrentMode();
                    if (speed === undefined) {
                        return undefined;
                    }
                    lastSpeed = speed;
                    return speed;
                },
            });
        }
        if (hasAutoToggle) {
            fanBindings.push({
                service: Service.Fanv2,
                name: `${component.name} Fan`,
                characteristic: TargetFanState,
                // Pre-state reads claim MANUAL — the HAP default — while the
                // project path below skips such frames instead of claiming
                // "not auto"; a stored value or a push corrects it either way.
                read: () =>
                    component.fanMode === ClimateFanMode.CLIMATE_FAN_AUTO ? TargetFanState.AUTO : TargetFanState.MANUAL,
                apply: (value) => {
                    if (value === TargetFanState.AUTO) {
                        component.setFanMode(ClimateFanMode.CLIMATE_FAN_AUTO);
                    } else if (onMode !== undefined) {
                        component.setFanMode(onMode);
                    }
                },
                // The fan getters are custom-fan-mode aware: both undefined
                // means no valid state yet (the protocol defaults an unpicked
                // regular fan mode to FAN_ON after the first state, so a live
                // device never reads the pair), which skips the push instead
                // of claiming "not auto".
                project: () => {
                    if (component.fanMode === undefined && component.customFanMode === undefined) {
                        return undefined;
                    }
                    return component.fanMode === ClimateFanMode.CLIMATE_FAN_AUTO
                        ? TargetFanState.AUTO
                        : TargetFanState.MANUAL;
                },
            });
        }
        if (component.supportsAction) {
            const fanState = (action: ClimateAction | undefined): number => {
                if (
                    action === ClimateAction.CLIMATE_ACTION_HEATING ||
                    action === ClimateAction.CLIMATE_ACTION_COOLING ||
                    action === ClimateAction.CLIMATE_ACTION_DRYING ||
                    action === ClimateAction.CLIMATE_ACTION_FAN
                ) {
                    return CurrentFanState.BLOWING_AIR; // (HA FAN_STATE_ACTIVE)
                }
                if (
                    action === ClimateAction.CLIMATE_ACTION_IDLE ||
                    action === ClimateAction.CLIMATE_ACTION_DEFROSTING
                ) {
                    return CurrentFanState.IDLE; // (HA FAN_STATE_IDLE)
                }
                // OFF and no valid state yet.
                return CurrentFanState.INACTIVE; // (HA FAN_STATE_INACTIVE)
            };
            fanBindings.push({
                service: Service.Fanv2,
                name: `${component.name} Fan`,
                characteristic: CurrentFanState,
                read: () => fanState(component.action),
                project: (state: ClimateStateEvent) => (state.missingState ? undefined : fanState(component.action)),
            });
        }
        if (hasSwingToggle) {
            fanBindings.push({
                service: Service.Fanv2,
                name: `${component.name} Fan`,
                characteristic: SwingMode,
                read: () => {
                    const swingMode = component.swingMode;
                    return swingMode !== undefined && swingMode !== ClimateSwingMode.CLIMATE_SWING_OFF
                        ? SwingMode.SWING_ENABLED
                        : SwingMode.SWING_DISABLED;
                },
                apply: (value) => {
                    component.setSwingMode(
                        value === SwingMode.SWING_ENABLED ? swingOnMode : ClimateSwingMode.CLIMATE_SWING_OFF,
                    );
                },
                project: () => {
                    const swingMode = component.swingMode;
                    if (swingMode === undefined) {
                        return undefined;
                    }
                    return swingMode !== ClimateSwingMode.CLIMATE_SWING_OFF
                        ? SwingMode.SWING_ENABLED
                        : SwingMode.SWING_DISABLED;
                },
            });
        }
        bindings.push(...fanBindings);
    }

    const teardown = bindComponent(component, accessory, api, bindings);

    // Link the fan tile onto the thermostat tile like HA does
    // (climate_base.py _configure_fan_service add_linked_service).
    const thermostatService = accessory.services.find((service) => service.UUID === Service.Thermostat.UUID);
    const fanService = accessory.services.find((service) => service.UUID === Service.Fanv2.UUID);
    if (thermostatService && fanService) {
        thermostatService.addLinkedService(fanService);
    }

    return () => {
        clearModeDeadline();
        clearRangeDeadline();
        // A flush microtask scheduled in the same tick as this teardown must
        // find nothing pending to send: the accessory is gone, and a send
        // here would re-arm a deadline on this dead closure. A HAP write
        // already in flight when the platform unregisters the accessory can
        // still land after this returns and send once — a window every
        // direct send path shares, closing with the accessory's removal.
        pendingLow = undefined;
        pendingHigh = undefined;
        teardown();
    };
};
