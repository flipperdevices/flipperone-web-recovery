// WebUSB implementation of the Rockchip USB protocol (maskrom + rockusb loader).
// Ported from collabora/rockchiprs (rockusb + rockfile crates).

export const ROCKCHIP_VID = 0x2207;
export const SECTOR_SIZE = 512;

export const Storage = {
  nand: 0, emmc: 1, sd0: 2, sd1: 3, spinor: 4, spinand: 5, ram: 6,
  mtdblknand: 7, mtdblkspinand: 8, mtdblkspinor: 9, sata: 10, pcie: 11, ufs: 12,
};
export const storageName = (i) =>
  Object.keys(Storage).find((k) => Storage[k] === i) ?? `unknown(${i})`;

export const ResetOpcode = { reset: 0, msc: 1, poweroff: 2, maskrom: 3, disconnect: 4 };

const Cmd = {
  TestUnitReady: 0x00, ReadFlashId: 0x01, ReadLBA: 0x14, WriteLBA: 0x15,
  ReadFlashInfo: 0x1a, ReadChipInfo: 0x1b, EraseLBA: 0x25,
  SwitchStorage: 0x2a, GetStorageMedia: 0x2b, ReadCapability: 0xaa, DeviceReset: 0xff,
};

// ---------------------------------------------------------------- loader file

/** Parse a Rockchip "LDR "/"BOOT" boot file (rkbin *_spl_loader.bin). */
export function parseBootFile(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = String.fromCharCode(...u8.subarray(0, 4));
  if (tag !== 'LDR ' && tag !== 'BOOT') throw new Error(`Not a Rockchip boot file (tag "${tag}")`);

  const chip = String.fromCharCode(...u8.subarray(21, 25)).split('').reverse().join('');
  const hdrEntry = (o) => ({ count: u8[o], offset: dv.getUint32(o + 1, true), size: u8[o + 5] });
  const readEntries = (h) => {
    const out = [];
    for (let i = 0; i < h.count; i++) {
      const o = h.offset + h.size * i;
      let name = '';
      for (let c = 0; c < 20; c++) {
        const ch = dv.getUint16(o + 5 + c * 2, true);
        if (!ch) break;
        name += String.fromCharCode(ch);
      }
      const dataOffset = dv.getUint32(o + 45, true);
      const dataSize = dv.getUint32(o + 49, true);
      const delay = dv.getUint32(o + 53, true);
      out.push({ name, delay, data: u8.subarray(dataOffset, dataOffset + dataSize) });
    }
    return out;
  };
  const rc4Disabled = u8[44] !== 0;
  if (!rc4Disabled) throw new Error('RC4-scrambled loaders are not supported yet');
  const y = dv.getUint16(14, true);
  return {
    tag, chip,
    version: dv.getUint32(6, true),
    date: `${y}-${String(u8[16]).padStart(2, '0')}-${String(u8[17]).padStart(2, '0')}`,
    entries471: readEntries(hdrEntry(25)),
    entries472: readEntries(hdrEntry(31)),
  };
}

// CRC-16/IBM-3740 (CCITT-FALSE): poly 0x1021, init 0xffff
const CRC_TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let j = 0; j < 8; j++) c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1;
    t[i] = c & 0xffff;
  }
  return t;
})();
function crc16(data, crc = 0xffff) {
  for (let i = 0; i < data.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >> 8) ^ data[i]) & 0xff]) & 0xffff;
  return crc;
}

// ---------------------------------------------------------------- device

let tagCounter = (Math.random() * 0xffffffff) >>> 0;

export class RockUsbError extends Error {}

export class RockUsbDevice {
  constructor(usbDevice) {
    this.dev = usbDevice;
    this.epIn = null;
    this.epOut = null;
    this.packetSize = 512;
  }

  get name() {
    const d = this.dev;
    const h = (n) => n.toString(16).padStart(4, '0');
    return `${h(d.vendorId)}:${h(d.productId)}`;
  }

  /**
   * Maskrom vs loader. The RK3576 boot ROM enumerates with bcdDevice 1.00 and no strings;
   * the usbplug loader (U-Boot rockusb gadget) reports "USB download gadget", serial "Rockchip".
   */
  get mode() {
    const d = this.dev;
    return d.deviceVersionMajor === 1 && d.deviceVersionMinor === 0 && !d.productName ? 'maskrom' : 'loader';
  }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    for (const iface of d.configuration.interfaces) {
      for (const alt of iface.alternates) {
        const bin = alt.endpoints.find((e) => e.direction === 'in' && e.type === 'bulk');
        const bout = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        if (bin && bout) {
          await d.claimInterface(iface.interfaceNumber);
          if (iface.alternates.length > 1) await d.selectAlternateInterface(iface.interfaceNumber, alt.alternateSetting);
          this.epIn = bin.endpointNumber;
          this.epOut = bout.endpointNumber;
          this.packetSize = bin.packetSize;
          return;
        }
      }
    }
    throw new RockUsbError('No bulk endpoints found on device');
  }

  async close() {
    try { await this.dev.close(); } catch { /* already gone */ }
  }

  // ---------------- maskrom

  /** Upload a blob to area 0x471 (SRAM) or 0x472 (DDR) in 4 KiB control transfers with trailing CRC16. */
  async writeMaskromArea(area, data, onProgress) {
    const block = new Uint8Array(4096);
    let crc = 0xffff;
    let written = 0;
    const send = (buf) => this.dev.controlTransferOut(
      { requestType: 'vendor', recipient: 'device', request: 0x0c, value: 0, index: area }, buf,
    ).then((r) => { if (r.status !== 'ok') throw new RockUsbError(`Control transfer ${r.status}`); });

    for (;;) {
      const n = Math.min(4096, data.length - written);
      block.set(data.subarray(written, written + n));
      written += n;
      if (n === 4096 || n === 4095) {
        if (n === 4095) block[4095] = 0; // avoid splitting the CRC across two blocks
        crc = crc16(block, crc);
        await send(block);
        onProgress?.(written, data.length);
        continue;
      }
      crc = crc16(block.subarray(0, n), crc);
      block[n] = crc >> 8;
      block[n + 1] = crc & 0xff;
      await send(block.slice(0, n + 2));
      if (n + 2 === 4096) await send(new Uint8Array(1));
      onProgress?.(data.length, data.length);
      return;
    }
  }

  // ---------------- loader (rockusb) commands

  _cbw({ code, opcode = 0, address = 0, length = 0, transferLength = 0, dirIn = false, cdbLength = 6 }) {
    const tag = (tagCounter = (tagCounter + 1) >>> 0);
    const b = new Uint8Array(31);
    const v = new DataView(b.buffer);
    b.set([0x55, 0x53, 0x42, 0x43]); // "USBC"
    v.setUint32(4, tag, false);
    v.setUint32(8, transferLength, true);
    b[12] = dirIn ? 0x80 : 0x00;
    b[13] = 0; // lun
    b[14] = cdbLength;
    b[15] = code;
    b[16] = opcode;
    v.setUint32(17, address, false);
    b[21] = 0;
    v.setUint16(22, length, false);
    return { tag, bytes: b };
  }

  async _readCsw(tag) {
    const r = await this.dev.transferIn(this.epIn, this.packetSize);
    if (r.status !== 'ok') throw new RockUsbError(`CSW transfer ${r.status}`);
    const v = r.data;
    if (v.byteLength < 13 || v.getUint32(0, false) !== 0x55534253) throw new RockUsbError('Invalid CSW signature');
    const cswTag = v.getUint32(4, false);
    const residue = v.getUint32(8, true);
    const status = v.getUint8(12);
    if (status !== 0) throw new RockUsbError('Device reported command failure');
    if (cswTag !== tag) throw new RockUsbError('CSW tag mismatch');
    return { residue };
  }

  async _out(data) {
    const r = await this.dev.transferOut(this.epOut, data);
    if (r.status !== 'ok') throw new RockUsbError(`Bulk OUT ${r.status}`);
  }

  async command(spec, outData) {
    const { tag, bytes } = this._cbw(spec);
    await this._out(bytes);
    let inData = null;
    if (spec.transferLength) {
      if (spec.dirIn) {
        const len = Math.ceil(spec.transferLength / this.packetSize) * this.packetSize;
        const r = await this.dev.transferIn(this.epIn, len);
        if (r.status !== 'ok') throw new RockUsbError(`Bulk IN ${r.status}`);
        inData = new Uint8Array(r.data.buffer, r.data.byteOffset, Math.min(r.data.byteLength, spec.transferLength));
      } else {
        await this._out(outData);
      }
    }
    const csw = await this._readCsw(tag);
    return { data: inData, ...csw };
  }

  testUnitReady() { return this.command({ code: Cmd.TestUnitReady }); }

  async chipInfo() {
    const { data } = await this.command({ code: Cmd.ReadChipInfo, transferLength: 16, dirIn: true });
    return String.fromCharCode(...data.slice(0, 4).reverse()).replace(/\0/g, '') +
      ' (' + [...data].map((x) => x.toString(16).padStart(2, '0')).join(' ') + ')';
  }

  async flashId() {
    const { data } = await this.command({ code: Cmd.ReadFlashId, transferLength: 5, dirIn: true });
    return String.fromCharCode(...data).replace(/[^\x20-\x7e]/g, '.');
  }

  async flashInfo() {
    const { data } = await this.command({ code: Cmd.ReadFlashInfo, transferLength: 11, dirIn: true });
    const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const sectors = v.getUint32(0, true);
    return { sectors, bytes: sectors * SECTOR_SIZE, blockSectors: v.getUint16(4, true), raw: data };
  }

  async capability() {
    const { data } = await this.command({ code: Cmd.ReadCapability, transferLength: 8, dirIn: true });
    return {
      raw: data,
      directLba: !!(data[0] & 0x01),
      first4mAccess: !!(data[0] & 0x04),
      readLba: !!(data[0] & 0x08),
      switchStorage: !!(data[1] & 0x02),
    };
  }

  async getStorage() {
    const { data } = await this.command({ code: Cmd.GetStorageMedia, transferLength: 4, dirIn: true });
    const bits = new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true);
    if (!bits || bits & (bits - 1)) throw new RockUsbError(`Unexpected storage bitmap 0x${bits.toString(16)}`);
    return 31 - Math.clz32(bits);
  }

  switchStorage(index) { return this.command({ code: Cmd.SwitchStorage, opcode: index }); }

  async readLBA(sector, count) {
    const { data, residue } = await this.command({
      code: Cmd.ReadLBA, address: sector, length: count, cdbLength: 10,
      transferLength: count * SECTOR_SIZE, dirIn: true,
    });
    if (residue) throw new RockUsbError(`Short read at sector ${sector} (residue ${residue})`);
    return data;
  }

  async writeLBA(sector, data) {
    if (data.length % SECTOR_SIZE) throw new RockUsbError('Write size must be a multiple of 512');
    const { residue } = await this.command({
      code: Cmd.WriteLBA, address: sector, length: data.length / SECTOR_SIZE, cdbLength: 10,
      transferLength: data.length,
    }, data);
    if (residue) throw new RockUsbError(`Short write at sector ${sector} (residue ${residue})`);
  }

  eraseLBA(sector, count) {
    return this.command({ code: Cmd.EraseLBA, address: sector, length: count, cdbLength: 10 });
  }

  /** Reset; the device disconnects, so a missing CSW is expected and ignored. */
  async reset(opcode = ResetOpcode.reset) {
    const { tag, bytes } = this._cbw({ code: Cmd.DeviceReset, opcode });
    await this._out(bytes);
    try { await this._readCsw(tag); } catch { /* device went away */ }
  }
}
