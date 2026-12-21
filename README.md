# Flipper One Web Recovery

A web page that restores a Flipper One from a computer, with nothing to install. It works over WebUSB and Web Serial, so it needs a Chromium-based browser on a computer (Chrome, Edge, Opera, Brave) and a secure context: https, or `localhost` while developing.

The page is a widget with three tabs. Every tab says how to put the device into the right mode and has a Windows note. If the browser lacks WebUSB, the page shows which browsers to use instead.

| Step | What it does | Device it looks for |
|---|---|---|
| 1. MCU Recovery | Writes the MCU recovery UF2 (partition table and firmware) through the boot ROM's PICOBOOT interface, erasing only the flash it writes to. **Erase MCU flash before writing**, under Connect, erases all of it first, settings included. It then verifies the write and restarts the MCU. | Flipper One MCU Bootloader `37c1:f102`, IDs written to every MCU at the factory |
| 2. MaskROM Loader | Uploads `installer-falcon-loader.bin` into the RK3576's RAM through MaskROM and starts the Flipper OS installer. Nothing is written to storage. | Rockchip MaskROM `2207:350e` |
| 3. Flipper OS Flasher | Downloads the Flipper OS bundle and finds the installer's web API at http://192.168.241.1. When both are ready, **Install Flipper OS** sends the bundle to the installer, which writes it to the UFS storage, and the page shows its progress and log. | none (the installer is a USB network adapter, `37c1:f121`) |

Step 1 also has **Connect to MCU serial port**. It opens the MCU's debug serial port (`37c1:f101`) and shows the output of the `device_info` command.

While the browser's device chooser is open, the page is dimmed and an animated arrow points at the chooser, with the name of the device to pick.

## Where the firmware comes from

The page reads the firmware list from:

```
https://update.flipper.net.flipp.dev/flipper-one/directory.json
```

Files are downloaded from `cdn-update.flipper.net.flipp.dev`. When the directory gives a SHA-256 for a file, the page checks it.

- **Channel:** `release` by default. The **Update channel** dropdown above step 1's Connect button lists the channels in the firmware list, and the choice is remembered in the browser (`localStorage` key `f1r-channel`).
- **MCU recovery image (step 1):** type `mcu-recovery-uf2`, target `f2`. It comes from the selected channel. If that channel doesn't have one, it comes from the newest `nightly` build that does. The page refuses any UF2 without a partition table: a plain firmware UF2 written at the start of flash overwrites the partition table, and the MCU then doesn't start.
- **Installer (step 2):** type `installer-loader`, target `flipper-one`, always from the `nightly` channel, whatever channel is selected. It uses the newest nightly build whose file is still on the server, and skips pruned builds.
- **Bundle (step 3):** type `bundle-archive` from the selected channel.

The footer shows the selected release and the installer build.

### The update servers must allow the page to read them

`update.flipper.net.flipp.dev` and `cdn-update.flipper.net.flipp.dev` must send:

```
Access-Control-Allow-Origin: *
```

Without that header the browser doesn't let the page read the firmware list or the files: the footer shows "Firmware list unavailable: <host> sends no CORS header", and each step says so instead of opening the device chooser. Other failures (host unreachable, an HTTP error, a list that is not JSON) are told apart the same way, with the details in the log. The page has no backend to relay them, so this applies on `localhost` too. As of 20 December 2026, both send it. (`indexer.flipper.net.flipp.dev` serves the same list without the header, so the page doesn't use it.)

## How step 3 works

Opening step 3 starts two things at once:

- **The bundle download.** The bundle (about 2.25 GiB) is saved in the browser's private storage (OPFS) as 64 MiB pieces under `bundles/<sha256>/`, and its SHA-256 is checked as it arrives. Chrome commits a piece only when it is closed, so a download that stops (a closed tab, a lost connection) goes on from the last whole piece next time, with an HTTP `Range` request. A finished bundle is used again on the next visit, so a second device doesn't download it again. Only one bundle is kept; **Remove the downloaded Flipper OS from this browser**, on the finished screen, deletes it.
- **The installer search.** The page asks the installer's `GET /status` every 2 seconds and shows the board, the UFS device and the installer's phase. If it doesn't answer after 15 seconds, the page works out why: an installer that answers without CORS headers (installers built before web recovery support, which includes the nightly of 20 December 2026), the browser's local network permission, or nothing answering at all.

**Install Flipper OS** is enabled when both are ready. It sends `PUT /install?target=<UFS device>` with the bundle as the body, so the installer never picks the SD card. While the upload runs, the page shows the installer's progress from `/status`; the answer to the `PUT` is the installer's log, which the page copies to its own log, ending with `status: done` or `status: failed: …`. **Cancel** stops the upload; once the installer has the whole bundle it is installing, and the page can't stop it. After a real install (not a dry run), **Restart Flipper One** sends `POST /reboot`.

**Reprovision UFS if its layout doesn't match**, under the button, is off by default. When it is on, the request carries `ufs=reprovision`, and the installer rewrites a UFS that isn't partitioned for Flipper OS, erasing all of it. An installer that reports `ufs_needs_reprovision` in `/status` gets the button disabled, with the reason, until the box is ticked. An older one refuses the upload instead, and the page says to tick the box.

The page reaches the installer only if the installer allows its origin. Installers with web recovery support allow `https://flipperdevices.github.io` and any `localhost` page; `--web-allow-origin` adds others. From the hosted (https) page, Chrome treats http://192.168.241.1 as a local network device: the page asks with `targetAddressSpace: 'local'`, and Chrome asks the user once to allow it.

Without the page, the same install works by hand: **Install without this page** links the bundle and the installer's own page.

## URL parameters for testing

| Parameter | Effect |
|---|---|
| `?directory=<url>` | Use another firmware list. |
| `?mcu=<url>` | Flash this UF2 in step 1 instead of the one from the firmware list. A relative URL is resolved against the page. It must still be a recovery image with a partition table. |
| `?installer=<url>` | Use the installer at this address in step 3 instead of http://192.168.241.1, for example a dry-run installer on a development board started with `--web-listen 0.0.0.0:8080`. |

## Running it locally

The page is static files with no backend. Serve the folder with any static server, for example:

```bash
python3 -m http.server 8765
```

Then open http://localhost:8765. The browser counts `localhost` as a secure context, so WebUSB works there.

The page's log is behind the list button in the footer.

## Publishing

The repository is the site: GitHub Pages serves it from the root of `main` (Settings → Pages → Deploy from a branch → `main`, `/ (root)`), at https://flipperdevices.github.io/flipperone-web-recovery/. The page uses relative paths only, so it works from that subfolder.

## Embedding it in another page

```html
<iframe src="https://flipperdevices.github.io/flipperone-web-recovery/"
        allow="usb; serial; local-network; local-network-access"
        onload="import('https://flipperdevices.github.io/flipperone-web-recovery/embed.js').then((m) => m.attach(this))"
        style="width:100%;height:1000px;border:none"></iframe>
```

- **`allow`** is required: without it the browser blocks USB, the serial port and the installer's address inside an iframe. If the embedding page is itself in an iframe (JSFiddle, for example), that one needs it too.
- **`onload`** lets the outer page dim the whole window and point the arrow at the browser's device chooser, which an iframe can't do outside its own box. Without it, the page only names the device to pick, inside the iframe.

## Files

| File | What it is |
|---|---|
| `index.html`, `recovery.css`, `recovery.js` | The page: tabs, steps, firmware list |
| `embed.js` | The hint shown while the device chooser is open; pages that embed this one load it too |
| `picoboot.js` | RP2350 PICOBOOT over WebUSB (erase, write, read back, reboot), UF2 parser, MCU USB IDs |
| `rockusb.js` | Rockchip MaskROM over WebUSB: loader (LDR) parser and upload |
| `sha256.js` | SHA-256 that takes its input in pieces, for checking the bundle as it downloads |
| `assets/` | Pictures of entering the MCU bootloader and of the USB-C 1 port |

The repository holds no firmware: the page downloads every loader, UF2 and bundle from the update server. Only the bundle is kept, in the browser's own storage, to save downloading 2 GiB again. `.gitignore` keeps `*.bin` and `*.uf2` out.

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

- **Step 3:** browsers other than Safari reach http://192.168.241.1 only with the Local Network permission (System Settings → Privacy & Security → Local Network). Without it, Chrome shows "This site can't be reached" even though Safari and `curl` work. Turn it on, then quit and reopen the browser. Step 3's install from the page needs it too.

## Still to do

- `mcu-recovery-uf2` should reach the release channel.
- Steps 2 and 3 have placeholder pictures.
- Step 1 hasn't been tested on a device with the recovery image from the firmware list, and step 2 hasn't been tested with the nightly installer.
- Step 3's install from the page needs an installer with web recovery support (CORS, and the hosted page's origin allowed). Until the nightly loader has one, the page says so, and the install works by hand from the installer's own page.
- Step 3 hasn't been run against a real installer yet, only against a mock of its API.
