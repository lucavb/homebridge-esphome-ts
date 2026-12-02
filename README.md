# homebridge-esphome-ts

This plugin integrates the [esphome](https://esphome.io/) platform into homebridge so that you don't have to go
through homeassistant if you don't want to (not that there is anything wrong with that). It makes use of the native API of esphome
so that you can expect instant updates for all your binary sensors what have you.

Supported components include:

- Lights
- Switches
- BinarySensors (motion, window, door, smoke and leakage)
- Sensors (temperature & humidity at the moment)
- LightSensors (illuminance)
- Covers
- Fans (speed, direction, oscillation and preset modes)
- Climate devices (thermostats and air conditioners: modes, heating/cooling state,
  current and target temperatures, two-point ranges, humidity, and fan modes or
  swing on a linked fan service)

This project is currently still in beta, but I thought that many eyes see more than just
my two :)

Every exposed accessory carries a `StatusActive` characteristic: it is true while the connection
to the esphome device is up and false while it is down, in which case HomeKit flags the values
as stale. Accessories restored from Homebridge's cache regain status sync once the device
reconnects.

## Requirements

- Node.js >= 22.12
- Homebridge ^1.8.0 or ^2.0.0

## Installation

Unless you haven't done so already, make sure to install homebridge first. See instructions
[here](https://github.com/homebridge/homebridge/wiki). Once you have done this, you can install this plugin by typing

```
npm i -g homebridge-esphome-ts
```

Once this is done, you can configure your homebridge config.json according to the next section.

## Getting Started

```json
{
    "platform": "esphome",
    "devices": [
        {
            "host": "my_esp.local",
            "password": "Passw0rd!",
            "port": 9001,
            "retryAfter": 120000 // optional, time in milliseconds!
        }
    ],
    "retryAfter": 60000 // optional, time in milliseconds!
}
```

Only the `host` key is mandatory under devices. As password `''` is assumed aka no password and the default
port number 6053 is also wired into the plugin. `encryptionKey` and `password` are optional; see
[API encryption](#api-encryption). You can add, in theory, as many ESP devices as you want to
that array.

If some of your devices are password-less you can enable devices discovery to let the plugin find all your
devices by setting `discover: true` in platform configuration. In case if you don't have any password-secured
devices you can even fully omit `"devices"` section in platform configuration.

In case you don't have a working esphome configuration you can have look at the examples folder. There you will
find both an example homebridge `config.json` file as well as an example esphome configuration. For further guidance
on esphome please check out their website.

### retryAfter

Both `retryAfter` keys are as explained optional and need to contain an integer that tells this plugin
after what time frame it should try to reconnect. Keep in mind that this value needs to be in _milliseconds_. The inner
`retryAfter` will trump the outer value if present. The default value is 90 seconds.

A device that rejects the configured password or encryption key, requires a key that is not configured,
or is plaintext while a key is configured stops retrying entirely: esphome-ts latches those failures
as terminal because the configuration cannot change while the device is running. Fix the device entry
in your config and restart homebridge to reconnect.

### API encryption

Current ESPHome firmware uses the native API's Noise encryption instead of the old `api: password:`
option. Copy the key exactly as ESPHome prints it:

```yaml
api:
    encryption:
        key: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='
```

The key above is a throwaway example; use the value ESPHome prints for your device. Put it on the
device entry:

```json
{
    "platform": "esphome",
    "devices": [
        {
            "host": "my_esp.local",
            "encryptionKey": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
        }
    ]
}
```

The key must decode to 32 bytes. ESPHome reserves the all-zero key as its provisioning sentinel; it
provides no protection and is rejected. `password` remains supported for older firmware, but ESPHome
2026.1 removed it. A device uses one authentication mechanism, not both. The key is stored as plain
text in `config.json`, so keep that file private.

If a device rejects the key, check it after a key rotation or when the device is re-provisioned
(reflashing alone does not change the key): the old key produces a terminal authentication failure
until you update `config.json`.

mDNS discovery still finds encrypted devices, but it cannot supply the key. List encrypted devices
under `devices` with their `encryptionKey`; discovery will then reuse that entry when the host matches.
`host` must be the mDNS hostname that discovery reports (for example `my_esp.local`), not an IP
address: an IP-keyed entry is discovered as a second, keyless device and fails with an encryption
error.

### Fans

Fans are exposed as HomeKit Fan v2 accessories: on/off, plus speed, direction and oscillation where
the device advertises them. ESPHome preset modes appear as separate Switch services, because HomeKit
has no preset-mode characteristic. Selecting a preset sets that preset on the device; it does not power
the fan on by itself.

ESPHome's forward/reverse direction is wiring-dependent. If clockwise and counter-clockwise are
swapped for your fan, set `invertFanDirection`:

```json
{
    "host": "my_fan.local",
    "invertFanDirection": true
}
```

If you change a fan's `preset_modes` in ESPHome, remove that fan's cached accessory (Homebridge UI →
Settings → Remove Single Cached Accessory) or delete it from the accessory cache, then restart
Homebridge. Editing the `devices` array alone does not prune the stale Switches; cached services are
never removed automatically.

### Duplicate component names

HomeKit names an Accessory after its component name, so two Devices cannot both expose a
component with the same name. The Device that binds first keeps the Accessory; the other
component is skipped and the log names both hosts. Rename the component in one ESPHome
configuration. Blacklisting the name would remove the Accessory from both Devices, so it is
not a way to pick a winner. Renaming the component that currently owns the Accessory leaves
the old one in Homebridge's cache; remove it with the cache steps above.

### Blacklisting

If for some reason you want to exclude a specific component from this plugin just
add a key containing its name (as it was defined in esphome and is shown initially in HomeKit) to a string array under the key `blacklist`:

```json
{
    "platform": "esphome",
    "devices": [
        ...
    ],
    "blacklist": [
        "My blacklisted switch"
    ]
}
```

## Todo

- [x] Implement a blacklist for components
- [x] Testing, especially with the new homebridge version
- [x] Implement sensor component

## Troubleshooting

Please make sure to add the `api` entry to your config!

If you still have problems please feel free to open a ticket on GitHub. Before doing so add this to your
config `"debug": true`. The plugin will now output what it has gotten from your ESP device.
Please append this when you open a ticket here on GitHub. Please attach your config as well and make
sure to remove any sensitive information such as WiFi passwords, the API `encryptionKey`, and the
legacy `password`.

On POSIX systems, raw device frames are also written to individual files under
`<Homebridge storage path>/homebridge-esphome/debug` (for example, `~/.homebridge/homebridge-esphome/debug`).
These decrypted frames may contain sensitive information: review and redact them before sharing. The storage
folder must not be group- or world-writable, and must be owned by Homebridge's user or root. The plugin's debug
directories must be private, owned by Homebridge's user, and writable. Use a trusted filesystem and storage path,
including its ancestors; the permission checks do not eliminate races involving writable ancestors or validate ACLs.
Files are not automatically deleted; remove them when no longer needed.

On native Windows, raw frame dumps are disabled because POSIX permissions do not establish private Windows ACLs.
A dump failure is logged when frames arrive; normal device operation and console debugging continue.

_Slight warning_ The writing of these files means that it will also occupy more space on your SD card or whatever you
might have. So simply turn off this option once you don't need it anymore.

These files contain the device's inbound traffic, decrypted when API encryption is enabled. Treat them
as sensitive: they do not contain the encryption key, but they do contain device state and the messages
the device sends (not the commands Homebridge sends).
