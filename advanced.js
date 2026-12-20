import {
  ROCKCHIP_VID, SECTOR_SIZE, Storage, storageName, ResetOpcode,
  RockUsbDevice, parseBootFile,
} from './rockusb.js';

// Flipper One recovery U-Boot (flipperdevices/u-boot, zhovner/rockusb-recovery): rockusb gadget
// "Flipper One Recovery", USB 3, UFS + SD. The Radxa/rkbin usbplug loader is kept in loaders/ too.
const DEFAULT_LOADER = 'loaders/flipper-one-recovery-loader.bin';

const $ = (id) => document.getElementById(id);
const logEl = $('log');
let device = null;   // RockUsbDevice
let loader = null;   // parsed boot file
let abortRequested = false;
let busy = false;

// ------------------------------------------------------------------ helpers

function log(msg, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  logEl.append(line);
  logEl.scrollTop = logEl.scrollHeight;
  (cls === 'err' ? console.error : console.log)('[flasher]', msg);
  if (DEV_LOG) fetch('/log', { method: 'POST', body: line.textContent }).catch(() => {});
}
const DEV_LOG = ['localhost', '127.0.0.1'].includes(location.hostname);
const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  const u = ['KiB', 'MiB', 'GiB', 'TiB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 2 : 1)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (!isFinite(s)) return '–';
  s = Math.round(s);
  const m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setStep(n, state, status) {
  const el = $(`s${n}`);
  el.dataset.state = state;
  if (status !== undefined) $(`s${n}-status`).textContent = status;
}
function setBar(id, frac, done = false) {
  $(id).firstElementChild.style.width = `${Math.min(100, frac * 100).toFixed(2)}%`;
  $(id).classList.toggle('done', done);
}
function kv(el, pairs) {
  el.replaceChildren(...pairs.flatMap(([k, v]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    return [dt, dd];
  }));
}
async function guard(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (e) { log(e.message || String(e), 'err'); } finally { busy = false; }
}

// ------------------------------------------------------------------ device

async function requestDevice() {
  const usb = await navigator.usb.requestDevice({ filters: [{ vendorId: ROCKCHIP_VID }] });
  return attach(usb);
}

async function attach(usb) {
  if (device) await device.close();
  device = new RockUsbDevice(usb);
  await device.open();
  const d = usb;
  log(`Opened ${device.name} "${d.productName || ''}" bcdUSB=${d.usbVersionMajor}.${d.usbVersionMinor}${d.usbVersionSubminor} ` +
      `bcdDevice=${d.deviceVersionMajor}.${d.deviceVersionMinor}${d.deviceVersionSubminor} → ${device.mode} mode, bulk in=${device.epIn} out=${device.epOut} mps=${device.packetSize}`);
  return device;
}

navigator.usb?.addEventListener('disconnect', (e) => {
  if (device && e.device === device.dev) {
    log(`Device ${device.name} disconnected`);
    device = null;
  }
});

// ------------------------------------------------------------------ loader

async function loadLoader(buf, label) {
  loader = parseBootFile(buf);
  kv($('loader-info'), [
    ['File', label],
    ['Chip', `RK${loader.chip}`],
    ['Build', loader.date],
    ['0x471', loader.entries471.map((e) => `${e.name} (${fmtBytes(e.data.length)})`).join(', ')],
    ['0x472', loader.entries472.map((e) => `${e.name} (${fmtBytes(e.data.length)})`).join(', ')],
  ]);
}

async function downloadBoot() {
  if (!loader) throw new Error('No loader loaded');
  if (!device) throw new Error('Device not connected');
  const all = [...loader.entries471.map((e) => [0x471, e]), ...loader.entries472.map((e) => [0x472, e])];
  const total = all.reduce((a, [, e]) => a + e.data.length, 0);
  let done = 0;
  setStep(2, 'active', 'uploading…');
  for (const [area, e] of all) {
    log(`Uploading ${e.name} to 0x${area.toString(16)} (${fmtBytes(e.data.length)})`);
    await device.writeMaskromArea(area, e.data, (n) => setBar('boot-bar', (done + n) / total));
    done += e.data.length;
    if (e.delay) await sleep(e.delay);
  }
  setBar('boot-bar', 1, true);
  setStep(2, 'done', 'done');
  log('Loader started, waiting for device to re-enumerate…', 'ok');
  setStep(3, 'active', 'waiting…');
  // Don't hold the busy lock while waiting, so Reconnect stays clickable.
  waitForLoader().catch((e) => log(e.message || String(e), 'err'));
}

async function waitForLoader() {
  // The loader has a serial number, so Chrome keeps the permission and fires 'connect'
  // when it re-enumerates. Fall back to a manual Reconnect if that doesn't happen.
  const found = await new Promise((resolve) => {
    const onConnect = (e) => {
      if (e.device.vendorId !== ROCKCHIP_VID) return;
      cleanup(); resolve(e.device);
    };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, 20000);
    const cleanup = () => { clearTimeout(timer); navigator.usb.removeEventListener('connect', onConnect); };
    navigator.usb.addEventListener('connect', onConnect);
  });
  if (device?.mode === 'loader') return; // user already reconnected manually
  if (found) {
    await sleep(300);
    try {
      await attach(found);
      return onLoaderConnected();
    } catch (e) { log(`Auto-reconnect failed: ${e.message}`); }
  }
  if (device?.mode === 'loader') return;
  setStep(3, 'active', 'click Reconnect');
  log('Loader not picked up automatically, click Reconnect and select the device again.');
}

async function onLoaderConnected() {
  if (device.mode !== 'loader') log('Warning: device still looks like maskrom by bcdUSB; trying loader commands anyway');
  await device.testUnitReady();
  const d = device.dev;
  const info = [
    ['Loader', [d.productName, d.serialNumber && `serial ${d.serialNumber}`].filter(Boolean).join(', ') || '–'],
    ['USB', device.packetSize >= 1024 ? 'SuperSpeed (USB 3, 5 Gbps)' : 'High Speed (USB 2, 480 Mbps)'],
  ];
  try {
    const chip = await device.chipInfo();
    // The Flipper recovery U-Boot doesn't implement it for RK3576 and returns zeros.
    if (!chip.startsWith(' ')) info.push(['Chip', chip]);
  } catch (e) { log(`chip info: ${e.message}`); }
  try {
    const cap = await device.capability();
    info.push(['Capability', [...cap.raw].map((x) => x.toString(16).padStart(2, '0')).join(' ')]);
  } catch (e) { log(`capability: ${e.message}`); }
  kv($('dev-info'), info);
  for (const [k, v] of info) log(`${k}: ${v}`);
  device.baseInfo = info;
  setStep(1, 'done'); setStep(2, 'done');
  $('opt-storage').disabled = false;
  await selectStorage($('opt-storage').value);
}

// The Flipper recovery U-Boot reports UFS as ufs (12). The rkbin usbplug exposes UFS as a SCSI
// disk and reports the SATA bit (10) even after switching to UFS. SD is sd0 (maybe sd1).
const TARGETS = {
  ufs: { label: 'UFS', tryIndexes: [Storage.ufs], accept: [Storage.ufs, Storage.sata] },
  sd: { label: 'SD card', tryIndexes: [Storage.sd0, Storage.sd1], accept: [Storage.sd0, Storage.sd1] },
};

async function selectStorage(key) {
  const t = TARGETS[key];
  device.flashBytes = 0;
  updateFlashButton();
  setStep(3, 'active', `switching to ${t.label}…`);
  let storage;
  try { storage = await device.getStorage(); } catch (e) { log(`get storage: ${e.message}`); }
  log(`Storage reported: ${storageName(storage)}`);
  for (const idx of t.tryIndexes) {
    if (t.accept.includes(storage)) break;
    log(`Switching storage to ${storageName(idx)}`);
    try {
      await device.switchStorage(idx);
      storage = await device.getStorage();
      log(`Storage reported: ${storageName(storage)}`);
    } catch (e) { log(`switch to ${storageName(idx)}: ${e.message}`); }
  }
  if (!t.accept.includes(storage)) {
    setStep(3, 'active', `${t.label} not available`);
    throw new Error(`${t.label} not available (device reports ${storageName(storage)}). Is it inserted?`);
  }
  const info = [['Storage', `${t.label} (${storageName(storage)})`]];
  try { info.push(['Flash ID', await device.flashId()]); } catch (e) { log(`flash id: ${e.message}`); }
  const fi = await device.flashInfo();
  info.push(['Capacity', `${fmtBytes(fi.bytes)} (${fi.sectors} sectors)`]);
  kv($('dev-info'), [...device.baseInfo, ...info]);
  for (const [k, v] of info) log(`${k}: ${v}`);
  if (!fi.sectors) {
    setStep(3, 'active', `no ${t.label}`);
    throw new Error(`${t.label} reports 0 sectors. Is it inserted?`);
  }
  device.flashBytes = fi.bytes;
  device.storageLabel = t.label;
  document.querySelectorAll('.tgt').forEach((el) => { el.textContent = t.label; });
  setStep(3, 'done', `${fmtBytes(fi.bytes)} ${t.label}`);
  setStep(4, 'active');
  $('s-ufs').dataset.state = 'active';
  updateFlashButton();
}

// ------------------------------------------------------------------ image streaming

const isGz = (f) => /\.gz$/i.test(f.name);

/** Async iterator yielding fixed-size chunks (last one zero-padded to a sector multiple). */
async function* chunks(file, chunkBytes, onRaw) {
  let stream = file.stream();
  if (onRaw) {
    let raw = 0;
    stream = stream.pipeThrough(new TransformStream({
      transform(c, ctl) { raw += c.byteLength; onRaw(raw); ctl.enqueue(c); },
    }));
  }
  if (isGz(file)) stream = stream.pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  let buf = new Uint8Array(chunkBytes);
  let fill = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      const n = Math.min(chunkBytes - fill, value.length - off);
      buf.set(value.subarray(off, off + n), fill);
      fill += n; off += n;
      if (fill === chunkBytes) { yield buf; buf = new Uint8Array(chunkBytes); fill = 0; }
    }
  }
  if (fill) {
    const padded = Math.ceil(fill / SECTOR_SIZE) * SECTOR_SIZE;
    yield buf.subarray(0, padded); // tail beyond `fill` is already zero
  }
}

/** Runs `fn` over chunks while prefetching the next one. */
async function forEachChunk(file, chunkBytes, onRaw, fn) {
  const it = chunks(file, chunkBytes, onRaw);
  let next = it.next();
  let sector = 0;
  for (;;) {
    const { value, done } = await next;
    if (done) return sector;
    next = it.next();
    if (abortRequested) { it.return(); throw new Error('Aborted'); }
    await fn(sector, value);
    sector += value.length / SECTOR_SIZE;
  }
}

function updateFlashButton() {
  const f = $('image-file').files[0];
  $('btn-flash').disabled = !(f && device && device.flashBytes);
  if (!f) { kv($('image-info'), []); return; }
  const pairs = [['Image', f.name], [isGz(f) ? 'Compressed' : 'Size', fmtBytes(f.size)]];
  if (device?.flashBytes && !isGz(f) && f.size > device.flashBytes) pairs.push(['Problem', `Image is larger than the ${device.storageLabel}`]);
  kv($('image-info'), pairs);
}

function requireStorage() {
  if (!device) throw new Error('Device is not connected');
  if (!device.flashBytes) throw new Error('No storage selected');
}

async function flash() {
  requireStorage();
  const file = $('image-file').files[0];
  if (!file) throw new Error('Choose an image first');
  if (!file.size) throw new Error(`${file.name} is empty`);
  const chunkSectors = Number($('opt-chunk').value);
  const chunkBytes = chunkSectors * SECTOR_SIZE;
  const gz = isGz(file);
  if (!gz && file.size > device.flashBytes) throw new Error(`Image is larger than the ${device.storageLabel}`);

  abortRequested = false;
  $('btn-flash').disabled = true;
  $('btn-abort').disabled = false;
  const progressFor = (label) => {
    const t0 = performance.now();
    let rawPos = 0;
    return {
      onRaw: (n) => { rawPos = n; },
      tick: (written) => {
        const secs = (performance.now() - t0) / 1000;
        const pos = gz ? rawPos : written;
        const frac = Math.min(1, pos / file.size);
        const rate = written / secs;
        setBar('flash-bar', frac);
        $('flash-left').textContent = `${label} ${fmtBytes(written)}${gz ? '' : ' / ' + fmtBytes(file.size)}`;
        $('flash-right').textContent = `${fmtBytes(rate)}/s · ${fmtTime(secs / Math.max(frac, 1e-9) - secs)} left`;
        setStep(4, 'active', `${label.toLowerCase()} ${(frac * 100).toFixed(1)}%`);
      },
      secs: () => (performance.now() - t0) / 1000,
    };
  };

  try {
    log(`Flashing ${file.name} with ${fmtBytes(chunkBytes)} chunks`);
    let written = 0;
    const p = progressFor('Writing');
    await forEachChunk(file, chunkBytes, p.onRaw, async (sector, data) => {
      if ((sector + data.length / SECTOR_SIZE) * SECTOR_SIZE > device.flashBytes) throw new Error(`Image is larger than the ${device.storageLabel}`);
      await device.writeLBA(sector, data);
      written += data.length;
      p.tick(written);
    });
    if (!written) throw new Error('Image contained no data, nothing was written');
    log(`Wrote ${fmtBytes(written)} in ${fmtTime(p.secs())} (${fmtBytes(written / p.secs())}/s)`, 'ok');

    if ($('opt-verify').checked) {
      let checked = 0;
      const v = progressFor('Verifying');
      await forEachChunk(file, chunkBytes, v.onRaw, async (sector, data) => {
        const back = await device.readLBA(sector, data.length / SECTOR_SIZE);
        for (let i = 0; i < data.length; i++) {
          if (back[i] !== data[i]) throw new Error(`Verify mismatch at byte ${sector * SECTOR_SIZE + i}`);
        }
        checked += data.length;
        v.tick(checked);
      });
      log(`Verified ${fmtBytes(checked)}`, 'ok');
    }

    setBar('flash-bar', 1, true);
    setStep(4, 'done', 'done');
    if ($('opt-reset').checked) {
      log('Rebooting device');
      await device.reset(ResetOpcode.reset);
    }
    log('Recovery complete.', 'ok');
  } catch (e) {
    setStep(4, 'active', 'failed');
    throw e;
  } finally {
    $('btn-abort').disabled = true;
    updateFlashButton();
  }
}

// ------------------------------------------------------------------ backup / erase

function progress(bar, left, right, total, label) {
  const t0 = performance.now();
  return {
    tick(done) {
      const secs = (performance.now() - t0) / 1000;
      const frac = Math.min(1, done / total);
      setBar(bar, frac);
      $(left).textContent = `${label} ${fmtBytes(done)} / ${fmtBytes(total)}`;
      $(right).textContent = `${fmtBytes(done / secs)}/s · ${fmtTime(secs / Math.max(frac, 1e-9) - secs)} left`;
      $('s-ufs-status').textContent = `${label.toLowerCase()} ${(frac * 100).toFixed(1)}%`;
    },
    secs: () => (performance.now() - t0) / 1000,
  };
}

/** Bytes covered by the GPT partitions (incl. the primary GPT), or null if there is no GPT. */
async function gptUsedBytes() {
  const head = await device.readLBA(0, 16); // 8 KiB covers LBA1 for 512 B and 4 KiB logical blocks
  const sig = (o) => String.fromCharCode(...head.subarray(o, o + 8)) === 'EFI PART';
  const lb = sig(512) ? 512 : sig(4096) ? 4096 : 0;
  if (!lb) return null;
  const h = new DataView(head.buffer, head.byteOffset + lb, 92);
  const entriesLba = Number(h.getBigUint64(72, true));
  const count = h.getUint32(80, true);
  const size = h.getUint32(84, true);
  const bytes = count * size;
  const startSector = (entriesLba * lb) / SECTOR_SIZE;
  const raw = await device.readLBA(startSector, Math.ceil(bytes / SECTOR_SIZE));
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let last = 0n;
  const parts = [];
  for (let i = 0; i < count; i++) {
    const o = i * size;
    if (raw.subarray(o, o + 16).every((b) => b === 0)) continue;
    const end = dv.getBigUint64(o + 40, true);
    let name = '';
    for (let c = 0; c < 36; c++) {
      const ch = dv.getUint16(o + 56 + c * 2, true);
      if (!ch) break;
      name += String.fromCharCode(ch);
    }
    parts.push(name);
    if (end > last) last = end;
  }
  log(`GPT (${lb} B blocks): ${parts.length} partitions [${parts.join(', ')}], last LBA ${last}`);
  return Number(last + 1n) * lb;
}

async function backup() {
  requireStorage();
  if (!window.showSaveFilePicker) throw new Error('This browser cannot save large files (needs the File System Access API)');
  const chunkBytes = Number($('opt-chunk').value) * SECTOR_SIZE;
  let total = device.flashBytes;
  if ($('opt-used').checked) {
    const used = await gptUsedBytes();
    if (used) total = Math.min(total, Math.ceil(used / SECTOR_SIZE) * SECTOR_SIZE);
    else log(`No GPT found, backing up the whole ${device.storageLabel}`);
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const handle = await window.showSaveFilePicker({
    suggestedName: `flipper-one-${$('opt-storage').value}-${stamp}.img`,
    types: [{ description: 'Raw disk image', accept: { 'application/octet-stream': ['.img'] } }],
  });
  const out = await handle.createWritable();
  abortRequested = false;
  setUfsBusy(true);
  const p = progress('ufs-bar', 'ufs-left', 'ufs-right', total, 'Reading');
  log(`Backing up ${fmtBytes(total)} to ${handle.name}`);
  let ok = false;
  try {
    const totalSectors = total / SECTOR_SIZE;
    const step = chunkBytes / SECTOR_SIZE;
    const read = (s) => device.readLBA(s, Math.min(step, totalSectors - s));
    let sector = 0;
    let pending = read(0);
    while (pending) {
      const data = await pending;
      sector += data.length / SECTOR_SIZE;
      // Read the next chunk from USB while this one is written to disk.
      pending = sector < totalSectors ? read(sector) : null;
      if (abortRequested) { await pending?.catch(() => {}); throw new Error('Aborted'); }
      await out.write(data);
      p.tick(sector * SECTOR_SIZE);
    }
    ok = true;
  } finally {
    if (ok) await out.close(); else { await out.abort().catch(() => {}); log('Backup incomplete, the file was discarded'); }
    setUfsBusy(false);
  }
  setBar('ufs-bar', 1, true);
  $('s-ufs-status').textContent = 'backup done';
  log(`Backup saved: ${handle.name}, ${fmtBytes(total)} in ${fmtTime(p.secs())} (${fmtBytes(total / p.secs())}/s)`, 'ok');
}

async function erase() {
  requireStorage();
  const total = device.flashBytes;
  if (!confirm(`Erase the entire ${device.storageLabel} (${fmtBytes(total)})?\n\nEverything on the device is lost and it won't boot until it is flashed again.`)) return;
  abortRequested = false;
  setUfsBusy(true);
  const p = progress('ufs-bar', 'ufs-left', 'ufs-right', total, 'Erasing');
  const STEP = 32768; // sectors per EraseLBA command (16 MiB), as in rockusb
  const totalSectors = total / SECTOR_SIZE;
  log(`Erasing ${fmtBytes(total)}`);
  try {
    for (let s = 0; s < totalSectors; s += STEP) {
      if (abortRequested) throw new Error('Aborted');
      await device.eraseLBA(s, Math.min(STEP, totalSectors - s));
      p.tick(Math.min(s + STEP, totalSectors) * SECTOR_SIZE);
    }
  } finally {
    setUfsBusy(false);
  }
  setBar('ufs-bar', 1, true);
  $('s-ufs-status').textContent = 'erased';
  log(`Erased ${fmtBytes(total)} in ${fmtTime(p.secs())}`, 'ok');
}

function setUfsBusy(on) {
  $('btn-backup').disabled = on;
  $('btn-erase').disabled = on;
  $('btn-abort-ufs').disabled = !on;
  if (on) $('btn-flash').disabled = true; else updateFlashButton();
}

// ------------------------------------------------------------------ wiring

$('opt-storage').onchange = () => guard(() => selectStorage($('opt-storage').value));
$('btn-backup').onclick = () => guard(backup);
$('btn-erase').onclick = () => guard(erase);
$('btn-abort-ufs').onclick = () => { abortRequested = true; log('Abort requested…'); };

if (!navigator.usb) {
  $('nousb').style.display = 'block';
  $('btn-connect').disabled = true;
}

$('btn-connect').onclick = () => guard(async () => {
  await requestDevice();
  if (device.mode === 'loader') {
    log('Device is already running a loader, skipping Download boot');
    setStep(1, 'done', device.name);
    setStep(2, 'done', 'skipped');
    setStep(3, 'active');
    return onLoaderConnected();
  }
  setStep(1, 'done', device.name);
  setStep(2, 'active');
});
$('btn-boot').onclick = () => guard(downloadBoot);
$('btn-reconnect').onclick = () => guard(async () => { await requestDevice(); await onLoaderConnected(); });
$('btn-flash').onclick = () => guard(flash);
$('btn-abort').onclick = () => { abortRequested = true; log('Abort requested…'); };
$('image-file').onchange = updateFlashButton;
$('loader-file').onchange = () => guard(async () => {
  const f = $('loader-file').files[0];
  if (f) await loadLoader(await f.arrayBuffer(), f.name);
});

document.querySelectorAll('[data-tool]').forEach((b) => {
  b.onclick = () => guard(async () => {
    const t = b.dataset.tool;
    if (t === 'skip') {
      if (!device) await requestDevice();
      setStep(1, 'done'); setStep(2, 'done', 'skipped'); setStep(3, 'active');
      return onLoaderConnected();
    }
    if (!device) throw new Error('Connect a device first');
    if (t === 'info') return onLoaderConnected();
    if (t === 'read0') {
      const d = await device.readLBA(0, 1);
      const hex = [...d.subarray(0, 64)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
      return log(`Sector 0: ${hex} … sig=${d[510].toString(16)}${d[511].toString(16)}`);
    }
    if (t === 'reset') return device.reset(ResetOpcode.reset);
    if (t === 'maskrom') return device.reset(ResetOpcode.maskrom);
  });
});

fetch(DEFAULT_LOADER)
  .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
  .then((b) => loadLoader(b, DEFAULT_LOADER))
  .catch((e) => log(`Could not load ${DEFAULT_LOADER}: ${e.message}`, 'err'));

// Pick up an already-paired device in loader mode (e.g. after a page reload).
navigator.usb?.getDevices().then((devs) => guard(async () => {
  const d = devs.find((x) => x.vendorId === ROCKCHIP_VID);
  if (!d) return;
  await attach(d);
  if (device.mode !== 'loader') return;
  setStep(1, 'done', device.name); setStep(2, 'done', 'skipped'); setStep(3, 'active');
  await onLoaderConnected();
}));
