// PICOBOOT (RP2350 boot ROM USB vendor interface) over WebUSB, plus a UF2 parser.
// Reference: RP2350 datasheet §5.6 "USB PICOBOOT interface", picotool.

export const MCU_BOOTLOADERS = [
  // Rev. 2.F0B1C2: boot ROM white-labelled through OTP (mcu-firmware furi_hal_otp.c)
  { vendorId: 0x37c1, productId: 0xf102, target: 'f2', revision: '2.F0B1C2' },
  // Rev. F0B0C1: stock RP2350 boot ROM
  { vendorId: 0x2e8a, productId: 0x000f, target: 'f1', revision: 'F0B0C1' },
];
// MCU firmware's CDC serial port (mcu-firmware lib/tusb/usb_descriptors.c)
export const MCU_SERIAL = { usbVendorId: 0x37c1, usbProductId: 0xf101 };

const MAGIC = 0x431fd10b;
const Cmd = {
  exclusiveAccess: 0x01, flashErase: 0x03, write: 0x05, exitXip: 0x06, read: 0x84, reboot2: 0x0a, getInfo: 0x8b,
};
const IF_RESET = 0x41;
const GET_STATUS = 0x42;
// picoboot_status codes (pico-sdk boot/picoboot.h)
const STATUS = ['ok', 'unknown command', 'invalid command length', 'invalid transfer length', 'invalid address',
  'bad alignment', 'interleaved write', 'rebooting', 'unknown error', 'invalid state', 'not permitted',
  'invalid argument', 'buffer too small', 'precondition not met', 'modified data', 'invalid data',
  'not found', 'unsupported modification'];
const FLASH_BASE = 0x10000000;
const PAGE = 256;
const SECTOR = 4096;
// Largest flash read/write/erase per command: bigger ones can outlast the endpoint timeout
// (same limit as picoflash.org, github.com/piersfinlayson/picoflash).
const CHUNK = 0x10000;
const TIMEOUT_MS = 5000;
// RP2350 flash on Flipper One: the MCU partition table spans 16 MiB.
const DEFAULT_FLASH_SIZE = 16 * 1024 * 1024;

export class PicobootError extends Error {}

const withTimeout = (p, what) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new PicobootError(`${what} timed out`)), TIMEOUT_MS)),
]);

export class PicobootDevice {
  constructor(usb) {
    this.dev = usb;
    this.token = 1;
    const id = MCU_BOOTLOADERS.find((b) => b.vendorId === usb.vendorId && b.productId === usb.productId);
    this.target = id?.target;
    this.revision = id?.revision;
  }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    for (const intf of d.configuration.interfaces) {
      const alt = intf.alternates[0];
      if (alt.interfaceClass !== 0xff) continue;
      const bin = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
      const bout = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
      if (!bin || !bout) continue;
      this.ifnum = intf.interfaceNumber;
      this.epIn = bin.endpointNumber;
      this.epOut = bout.endpointNumber;
      this.inPacket = bin.packetSize || 64;
      break;
    }
    if (this.ifnum === undefined) throw new PicobootError('No PICOBOOT interface on this device');
    await d.claimInterface(this.ifnum);
    await this.resetInterface();
  }

  async close() {
    try { await this.dev.close(); } catch { /* already gone */ }
  }

  /** INTERFACE_RESET: clears a protocol stall left by a failed command. */
  resetInterface() {
    return withTimeout(this.dev.controlTransferOut({ requestType: 'vendor', recipient: 'interface', request: IF_RESET, value: 0, index: this.ifnum }), 'Interface reset');
  }

  async _out(data, what) {
    const r = await withTimeout(this.dev.transferOut(this.epOut, data), what);
    if (r.status === 'stall') await this.dev.clearHalt('out', this.epOut).catch(() => {});
    if (r.status !== 'ok') throw new PicobootError(`${what}: ${r.status}`);
  }

  async _in(length, what) {
    const size = Math.max(1, Math.ceil(length / this.inPacket)) * this.inPacket;
    const r = await withTimeout(this.dev.transferIn(this.epIn, size), what);
    if (r.status === 'stall') await this.dev.clearHalt('in', this.epIn).catch(() => {});
    if (r.status !== 'ok') throw new PicobootError(`${what}: ${r.status}`);
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  /**
   * One PICOBOOT command. `argBytes` is bCmdSize, which the boot ROM checks exactly:
   * 0 for EXIT_XIP, 1 for EXCLUSIVE_ACCESS, 8 for address/size commands, 16 for REBOOT2.
   */
  async _cmd(id, args = [], argBytes = args.length * 4, transferLength = 0, data = null) {
    const name = `PICOBOOT command 0x${id.toString(16).padStart(2, '0')}`;
    const buf = new ArrayBuffer(32);
    const v = new DataView(buf);
    v.setUint32(0, MAGIC, true);
    v.setUint32(4, this.token++, true);
    v.setUint8(8, id);
    v.setUint8(9, argBytes);
    v.setUint32(12, transferLength, true);
    args.forEach((a, i) => v.setUint32(16 + i * 4, a >>> 0, true));
    try {
      await this._out(buf, name);
      let result = null;
      if (id & 0x80) {
        if (transferLength) {
          result = await this._in(transferLength, `${name} data`);
          if (result.length < transferLength) throw new PicobootError(`${name}: short read`);
          result = result.subarray(0, transferLength);
        }
        await this._out(new Uint8Array([0]), `${name} ack`); // as picotool: one byte
      } else {
        if (transferLength) await this._out(data, `${name} data`);
        await this._in(1, `${name} ack`);
      }
      return result;
    } catch (e) {
      throw new PicobootError(`${e.message} (${await this._status()})`);
    }
  }

  /** The boot ROM's status for the last command (GET_COMMAND_STATUS), then INTERFACE_RESET. */
  async _status() {
    try {
      const r = await withTimeout(this.dev.controlTransferIn({ requestType: 'vendor', recipient: 'interface', request: GET_STATUS, value: 0, index: this.ifnum }, 16), 'Command status');
      const code = r.data.getUint32(4, true);
      return `device says: ${STATUS[code] || `status ${code}`}`;
    } catch (e) {
      return `no status: ${e.message}`;
    } finally {
      await this.resetInterface().catch(() => {});
    }
  }

  exclusive() { return this._cmd(Cmd.exclusiveAccess, [1], 1); }
  exitXip() { return this._cmd(Cmd.exitXip, [], 0); }
  erase(addr, size) { return this._cmd(Cmd.flashErase, [addr, size], 8); }
  write(addr, data) { return this._cmd(Cmd.write, [addr, data.length], 8, data.length, data); }
  read(addr, size) { return this._cmd(Cmd.read, [addr, size], 8, size); }

  /**
   * Flash size in bytes from the boot ROM (GET_INFO, SYS_INFO_FLASH_DEV_INFO), or 0 if it doesn't say.
   * FLASH_DEVINFO bits 11:8 are the CS0 size: 0 none, otherwise 4 KiB << n (0xc = 16 MiB).
   */
  async flashSize() {
    const r = await this._cmd(Cmd.getInfo, [1, 0x08, 0, 0], 16, 32);
    const v = new DataView(r.buffer, r.byteOffset, r.byteLength);
    const count = v.getUint32(0, true);
    if (count < 2 || !(v.getUint32(4, true) & 0x08)) return 0;
    const n = (v.getUint32(8, true) >> 8) & 0xf;
    return n ? 4096 * 2 ** n : 0;
  }

  /** Normal reboot after `delayMs` (REBOOT2: flags, delay, p0, p1); the device disconnects. */
  async reboot(delayMs = 300) {
    try { await this._cmd(Cmd.reboot2, [0, delayMs, 0, 0], 16); } catch { /* gone */ }
  }

  /**
   * Erase, write and verify a parsed UF2 image.
   * onProgress(phase, done, total) with phase 'erase' | 'write' | 'verify'.
   * onLog(text) gets non-fatal notes.
   * fullErase: erase the whole flash first instead of only the sectors the image writes.
   */
  async flash(image, onProgress = () => {}, onLog = () => {}, { fullErase = false } = {}) {
    if (!image.hasPartitionTable) {
      throw new PicobootError('This UF2 has no partition table. Writing it raw would break the MCU; use the recovery UF2.');
    }
    // Keeps the host's mass-storage view of the boot ROM away while we write; not essential.
    try { await this.exclusive(); } catch (e) { onLog(`Exclusive access not granted, continuing: ${e.message}`); }
    // Some RP2350 boot ROMs need flash out of XIP mode first (picoflash.org does the same).
    try { await this.exitXip(); } catch (e) { onLog(`EXIT_XIP failed, continuing: ${e.message}`); }

    const ranges = image.ranges;
    const total = ranges.reduce((a, r) => a + r.data.length, 0);

    // Quick (default): erase only the 4 KiB sectors the image writes, as the boot ROM does for a
    // drag-and-dropped UF2. The recovery image fills the first sector of firmware slot B with 0xFF,
    // so the boot ROM can't pick a stale image from it. The data partition (settings) is kept.
    // Full: erase the whole flash, so the MCU also starts from clean settings. The boot ROM erases
    // 4 KiB at a time (about 45 ms each), which makes this about 3 minutes for 16 MiB.
    let spans;
    if (fullErase) {
      let size = 0;
      try { size = await this.flashSize(); } catch (e) { onLog(`Flash size unknown (${e.message})`); }
      if (!size) { size = DEFAULT_FLASH_SIZE; onLog(`Assuming ${size >> 20} MiB of flash`); } else onLog(`Flash: ${size >> 20} MiB`);
      spans = [[0, Math.max(size, ...sectorSpans(ranges).map(([, e]) => e))]];
    } else {
      spans = sectorSpans(ranges);
    }
    const eraseTotal = spans.reduce((a, [s, e]) => a + e - s, 0);
    onLog(`Erasing ${fullErase ? 'the whole flash' : 'only the sectors being written'}: ${eraseTotal / 1024} KiB`);
    let done = 0;
    for (const [s, e] of spans) {
      for (let a = s; a < e; a += CHUNK) {
        const len = Math.min(CHUNK, e - a);
        await this.erase(FLASH_BASE + a, len);
        done += len;
        onProgress('erase', done, eraseTotal);
      }
    }
    done = 0;
    for (const r of ranges) {
      for (let o = 0; o < r.data.length; o += CHUNK) {
        const part = r.data.subarray(o, Math.min(o + CHUNK, r.data.length));
        await this.write(r.addr + o, part);
        done += part.length;
        onProgress('write', done, total);
      }
    }
    done = 0;
    for (const r of ranges) {
      for (let o = 0; o < r.data.length; o += CHUNK) {
        const want = r.data.subarray(o, Math.min(o + CHUNK, r.data.length));
        const got = await this.read(r.addr + o, want.length);
        for (let i = 0; i < want.length; i++) {
          if (got[i] !== want[i]) throw new PicobootError(`Verify failed at 0x${(r.addr + o + i).toString(16)}`);
        }
        done += want.length;
        onProgress('verify', done, total);
      }
    }
  }
}


const UF2_MAGIC0 = 0x0a324655, UF2_MAGIC1 = 0x9e5d5157, UF2_MAGIC_END = 0x0ab16f30;
const FLAG_NOT_MAIN_FLASH = 0x1, FLAG_FAMILY = 0x2000;
const FAMILY_ABSOLUTE = 0xe48bff57;
const RP2350_FAMILIES = new Set([0xe48bff59, 0xe48bff5a, 0xe48bff5b, 0xe48bff58, FAMILY_ABSOLUTE]);

/** Parse a UF2 for the RP2350 into contiguous, page-padded flash ranges. */
/** Flash offsets [start, end) of the 4 KiB sectors that sorted ranges touch, merged where they meet. */
function sectorSpans(ranges) {
  const spans = [];
  for (const r of ranges) {
    const s = Math.floor((r.addr - FLASH_BASE) / SECTOR) * SECTOR;
    const e = Math.ceil((r.addr - FLASH_BASE + r.data.length) / SECTOR) * SECTOR;
    const last = spans[spans.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else spans.push([s, e]);
  }
  return spans;
}

export function parseUF2(buf) {
  const u8 = new Uint8Array(buf);
  if (u8.length % 512) throw new Error('Not a UF2 file (size is not a multiple of 512)');
  const pages = new Map();
  const families = new Set();
  let hasPartitionTable = false;
  const pageFamily = new Map();
  for (let o = 0; o < u8.length; o += 512) {
    const v = new DataView(u8.buffer, u8.byteOffset + o, 512);
    if (v.getUint32(0, true) !== UF2_MAGIC0 || v.getUint32(4, true) !== UF2_MAGIC1 || v.getUint32(508, true) !== UF2_MAGIC_END) {
      throw new Error(`Bad UF2 block at offset ${o}`);
    }
    const flags = v.getUint32(8, true);
    const addr = v.getUint32(12, true);
    const size = v.getUint32(16, true);
    const family = v.getUint32(28, true);
    if (flags & FLAG_NOT_MAIN_FLASH) continue;
    if (flags & FLAG_FAMILY) {
      if (!RP2350_FAMILIES.has(family)) throw new Error(`UF2 is not for the RP2350 (family 0x${family.toString(16)})`);
      // picotool's RP2350-E10 workaround block (absolute family, end of flash): drag-and-drop only.
      if (family === FAMILY_ABSOLUTE && addr === 0x10ffff00) continue;
      // The partition table is written with absolute addresses at the start of flash.
      if (family === FAMILY_ABSOLUTE && addr < FLASH_BASE + SECTOR) hasPartitionTable = true;
      families.add(family);
    }
    if (addr < FLASH_BASE || addr + size > FLASH_BASE + 0x1000000 || size > 476) throw new Error(`UF2 block outside flash at 0x${addr.toString(16)}`);
    for (let p = Math.floor(addr / PAGE) * PAGE; p < addr + size; p += PAGE) {
      if (!pages.has(p)) pages.set(p, new Uint8Array(PAGE));
      // Two families at one address means a partition-relative image next to absolute data:
      // only the boot ROM's drag-and-drop can place that, a raw write can't.
      if (pageFamily.has(p) && pageFamily.get(p) !== family) throw new Error(`UF2 has two images at 0x${p.toString(16)}; it can't be written raw`);
      pageFamily.set(p, family);
    }
    const data = u8.subarray(o + 32, o + 32 + size);
    for (let i = 0; i < size; i++) {
      const a = addr + i;
      pages.get(Math.floor(a / PAGE) * PAGE)[a % PAGE] = data[i];
    }
  }
  const sorted = [...pages.keys()].sort((a, b) => a - b);
  const ranges = [];
  for (const p of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last.end === p) { last.pages.push(pages.get(p)); last.end += PAGE; } else ranges.push({ addr: p, end: p + PAGE, pages: [pages.get(p)] });
  }
  for (const r of ranges) {
    r.data = new Uint8Array(r.pages.length * PAGE);
    r.pages.forEach((pg, i) => r.data.set(pg, i * PAGE));
    delete r.pages; delete r.end;
  }
  const bytes = ranges.reduce((a, r) => a + r.data.length, 0);
  return { ranges, bytes, families: [...families], hasPartitionTable };
}
