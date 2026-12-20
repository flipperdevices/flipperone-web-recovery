// Upload a Rockchip loader to the RK3576 boot ROM (MaskROM) over WebUSB.
// Ported from collabora/rockchiprs (rockusb + rockfile crates).

// ---------------------------------------------------------------- loader file

/** Parse a Rockchip "LDR "/"BOOT" boot file: the parts to send to 0x471 (SRAM) and 0x472 (DDR). */
export function parseBootFile(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = String.fromCharCode(...u8.subarray(0, 4));
  if (tag !== 'LDR ' && tag !== 'BOOT') throw new Error(`Not a Rockchip boot file (tag "${tag}")`);
  if (u8[44] === 0) throw new Error('RC4-scrambled loaders are not supported');

  const readEntries = (o) => {
    const count = u8[o], offset = dv.getUint32(o + 1, true), size = u8[o + 5];
    const out = [];
    for (let i = 0; i < count; i++) {
      const e = offset + size * i;
      let name = '';
      for (let c = 0; c < 20; c++) {
        const ch = dv.getUint16(e + 5 + c * 2, true);
        if (!ch) break;
        name += String.fromCharCode(ch);
      }
      const dataOffset = dv.getUint32(e + 45, true);
      const dataSize = dv.getUint32(e + 49, true);
      const delay = dv.getUint32(e + 53, true);
      out.push({ name, delay, data: u8.subarray(dataOffset, dataOffset + dataSize) });
    }
    return out;
  };
  return { entries471: readEntries(25), entries472: readEntries(31) };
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

export class RockUsbError extends Error {}

export class RockUsbDevice {
  constructor(usbDevice) {
    this.dev = usbDevice;
  }

  /**
   * Maskrom vs loader. The RK3576 boot ROM enumerates with bcdDevice 1.00 and no strings;
   * a running loader (U-Boot rockusb gadget) reports a product name.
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
          return;
        }
      }
    }
    throw new RockUsbError('No bulk endpoints found on device');
  }

  async close() {
    try { await this.dev.close(); } catch { /* already gone */ }
  }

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
}
