# Flipper One Web Recovery

A web page that restores a Flipper One from a computer, with nothing to install. It works over WebUSB and Web Serial, so it needs a Chromium-based browser on a computer (Chrome, Edge, Opera, Brave) and a secure context: https, or `localhost` while developing.

The page is a widget with three tabs. Every tab says how to put the device into the right mode and has a Windows note. If the browser lacks WebUSB, the page shows which browsers to use instead.

| Step | What it does | Device it looks for |
|---|---|---|
| 1. MCU Recovery | Writes the MCU recovery UF2 (partition table and firmware) through the boot ROM's PICOBOOT interface, erasing only the flash it writes to. **Erase MCU flash before writing**, under Connect, erases all of it first, settings included. It then verifies the write and restarts the MCU. | Flipper One MCU Bootloader `37c1:f102` (rev. F0B1C2, target `f2`), or RP2350 `2e8a:000f` (F0B0C1 prototype, target `f1`) |
| 2. MaskROM Loader | Uploads `installer-falcon-loader.bin` into the RK3576's RAM through MaskROM and starts the Flipper OS installer. Nothing is written to storage. | Rockchip MaskROM `2207:350e` |
| 3. Flipper OS Flasher | Links the Flipper OS bundle for download and opens the installer's own page at http://192.168.241.1, where the user uploads the bundle. | none (the installer is a USB network adapter, `37c1:f121`) |

Step 1 also has **Connect to MCU serial port**. It opens the MCU's debug serial port (`37c1:f101`) and shows the output of the `device_info` command.

While the browser's device chooser is open, the page is dimmed and an animated arrow points at the chooser, with the name of the device to pick.

## Where the firmware comes from

The page reads the firmware list from:

```
https://indexer.flipper.net.flipp.dev/flipper-one/directory.json
```

Files are downloaded from `cdn-update.flipper.net.flipp.dev`. When the directory gives a SHA-256 for a file, the page checks it.

- **Channel:** `release` by default. The **Update channel** dropdown above step 1's Connect button lists the channels in the firmware list, and the choice is remembered in the browser (`localStorage` key `f1r-channel`).
- **MCU recovery image (step 1):** type `mcu-recovery-uf2` for the device's target (`f1` or `f2`). It comes from the selected channel. If that channel doesn't have one, it comes from the newest `nightly` build that does. As of December 2026 `release-candidate` and `nightly` have it, and `release` doesn't. The page refuses any UF2 without a partition table: a plain firmware UF2 written at the start of flash overwrites the partition table, and the MCU then doesn't start.
- **Installer (step 2):** type `installer-loader`, target `flipper-one`, always from the `nightly` channel, whatever channel is selected. It uses the newest nightly build whose file is still on the server, and skips pruned builds.
- **Bundle (step 3):** type `bundle-archive` from the selected channel.

The footer shows the selected release and the installer build.

### The update servers must allow the page to read them

`indexer.flipper.net.flipp.dev` and `cdn-update.flipper.net.flipp.dev` must send:

```
Access-Control-Allow-Origin: *
```

Without that header, a page hosted anywhere else can't read the firmware list or the files: the page shows "Firmware list unavailable" and no step works. The old update host sent the header; the new ones don't yet (checked December 2026). On `localhost`, the dev server relays the two hosts, so development works without it.

## URL parameters for testing

| Parameter | Effect |
|---|---|
| `?directory=<url>` | Use another firmware list. |
| `?mcu=<url>` | Flash this UF2 in step 1 instead of the one from the firmware list. It can be relative, for example a UF2 you put next to the page while testing. It must still be a recovery image with a partition table. |

## Running it locally

```bash
node dev-server.mjs
```

Then open http://localhost:8765. It needs Node 18 or newer and no packages.

The dev server:
- serves this folder,
- relays `/cors/indexer.flipper.net.flipp.dev/…` and `/cors/cdn-update.flipper.net.flipp.dev/…` to the update servers. On `localhost` the page sends its requests through the relay.
- appends the page's log lines to `dev-log.txt`, so a session can be followed from a terminal.

The page's own log is behind the list button in the footer.

## Publishing

```bash
./build-dist.sh
```

This copies the files to host into `dist/` and zips them into `web-recovery.zip`. Serve `dist/` over https as plain static files; no server code is needed. The page is meant as a standalone page linked from the docs, not embedded in an iframe: WebUSB in an iframe needs `allow="usb; serial"` from the embedding site.

## Files

| File | What it is |
|---|---|
| `index.html`, `recovery.css`, `recovery.js` | The page: tabs, steps, firmware list, chooser overlay |
| `picoboot.js` | RP2350 PICOBOOT over WebUSB (erase, write, read back, reboot), UF2 parser, MCU USB IDs |
| `rockusb.js` | Rockchip MaskROM over WebUSB: loader (LDR) parser and upload |
| `assets/` | Pictures of entering the MCU bootloader and of the USB-C 1 port |
| `dev-server.mjs` | Local server and relay (see above) |
| `build-dist.sh` | Builds `dist/` and `web-recovery.zip` |
| `advanced.html`, `advanced.js` | The earlier prototype: a rockusb tool for the custom recovery U-Boot, with storage reads and writes. It looks for its loader at `loaders/flipper-one-recovery-loader.bin`, which is not in the repository: pick one with "or use another loader". |
| `docs/rockusb-ufs-extensions.md` | Spec for UFS extensions to the custom U-Boot. That work was cancelled. |

`dist/`, `web-recovery.zip` and `dev-log.txt` are generated and ignored.

The repository holds no firmware: the page downloads every loader, UF2 and bundle from the update server. `.gitignore` keeps `*.bin`, `*.uf2`, `loaders/` and `mcu/` out, for local copies kept while testing.

## How the MCU flash works

The recovery UF2 holds blocks at absolute flash addresses: the partition table at `0x10000000`, firmware slot A at `0x10002000`, and 4 KiB of `0xFF` at the start of slot B (`0x10782000`), which makes any old image there unbootable. Its last block, at `0x10FFFF00`, is picotool's workaround for RP2350 erratum E10, meant only for drag-and-drop; the parser skips it. `PicobootDevice.flash()`:

1. Takes exclusive access and leaves XIP mode.
2. Erases flash in 64 KiB commands:
   - **Quick (default):** only the 4 KiB sectors the image writes to, about 550 KiB. The boot ROM does the same when the UF2 is copied to its drive. The MCU's settings (the Data partition) are kept.
   - **Full** (the **Erase MCU flash before writing** checkbox): the whole flash, its size read with `GET_INFO` (16 MiB if that fails). This also resets the MCU's settings. The boot ROM erases 4 KiB at a time, about 45 ms each, so this takes about 3 minutes.
3. Writes each range in 64 KiB chunks.
4. Reads every range back to verify it.
5. Reboots the MCU with `REBOOT2`.

When a command fails, the page reads the boot ROM's status with `GET_COMMAND_STATUS` and reports it.

## Windows

- **Step 1:** no driver is needed on Windows 10 and 11.
- **Step 2:** the browser can reach MaskROM only through the WinUSB driver. Install it once for `2207:350e` with [Zadig](https://zadig.akeo.ie/). This replaces Rockchip's own driver for that device.
- **Step 3:** the installer's USB network adapter needs Windows 10 20H1 or newer.

## macOS

- **Step 3:** browsers other than Safari reach http://192.168.241.1 only with the Local Network permission (System Settings → Privacy & Security → Local Network). Without it, Chrome shows "This site can't be reached" even though Safari and `curl` work. Turn it on, then quit and reopen the browser. The planned in-page install needs it too.

## Still to do

- The update servers need `Access-Control-Allow-Origin` (see above).
- `mcu-recovery-uf2` should reach the release channel.
- Steps 2 and 3 have placeholder pictures.
- Step 1 hasn't been tested on a device with the recovery image from the firmware list, and step 2 hasn't been tested with the nightly installer.
- A fully automatic step 3 would need the installer's web API to allow requests from the page (CORS and Chrome's Local Network Access).
