# libmjolnir

A WebUSB implementation of the Odin protocol, used for interfacing with Samsung devices in "Download mode"

## Status

### Build status

- [![Build Library](https://github.com/lineageos-infra/libmjolnir/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/lineageos-infra/libmjolnir/actions/workflows/build.yml)
- [![Unit Tests](https://github.com/lineageos-infra/libmjolnir/actions/workflows/unit-tests.yml/badge.svg)](https://github.com/lineageos-infra/libmjolnir/actions/workflows/unit-tests.yml)
- [![Deploy to Github Pages](https://github.com/lineageos-infra/libmjolnir/actions/workflows/deploy.yml/badge.svg)](https://github.com/lineageos-infra/libmjolnir/actions/workflows/deploy.yml)

### Working features

- PIT parsing
- Odin handshake
- Download PIT
- Device Reboot
- Erase userdata
- Flash partition
- Upload PIT

## Building

```sh
pnpm install # only needs to be run once, to install dependencies
pnpm build
```

## Building the example project

```sh
cd example
pnpm dev --host
```

## Unit tests

`pnpm test`

## Web Serial on Linux

Web Serial requires an OS serial port (usually `/dev/ttyACM*` for CDC ACM
interfaces). A device appearing in WebUSB does not guarantee it has a serial
port. Check that the device exposes CDC ACM and that `cdc_acm` is loaded and
not blacklisted in `/etc/modprobe.d/` or `/usr/lib/modprobe.d/`. Also check
permissions on the serial device and browser access via `about://device-log`.
Close the WebUSB connection before attempting Web Serial on the same device.

See the [Chrome Web Serial documentation](https://developer.chrome.com/docs/capabilities/serial/).

## Multiple operations on one connection

Keep the session open between PIT reads and image uploads, then finish it with
`reboot()` or `endSession()`. For example:

```ts
await device.initialize()
await device.beginSession()
await device.getPitData()
await device.flashPartition('BOOT', image, { keepSessionOpen: true })
await device.reboot()
```

`flashPartition` and `flashPit` close their session by default. The example UI
uses `keepSessionOpen: true` to avoid repeatedly closing and reopening the
bootloader session between actions.

## Optional DVIF device information

`initialize()` sends `DVIF` before the Odin handshake and waits up to three
seconds for the optional framed response. Unsupported devices continue with the
normal Odin/PIT flow. The transport is reopened after the probe to cancel pending
reads and keep DVIF replies separate from Odin traffic. Parsed values are exposed
in `device.dvifInfo?.fields` and displayed by the example UI. Pass
`{ probeDvif: false }` in the device options to skip probing.
