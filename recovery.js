import { RockUsbDevice, parseBootFile } from './rockusb.js';
import { PicobootDevice, MCU_BOOTLOADERS, MCU_SERIAL, parseUF2 } from './picoboot.js';

// Firmware index (update server). ?directory=<url> overrides it for testing.
const DIRECTORY_URL = new URLSearchParams(location.search).get('directory')
  || 'https://indexer.flipper.net.flipp.dev/flipper-one/directory.json';
const BOARD = 'flipper-one';
const MASKROM = { vendorId: 0x2207, productId: 0x350e };

const $ = (id) => document.getElementById(id);
const panels = [...document.querySelectorAll('.panel')];
const tabs = [...document.querySelectorAll('.tab')];

// ------------------------------------------------------------------ log

function log(msg, cls) {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $('log').append(line);
  $('log').scrollTop = $('log').scrollHeight;
  (cls === 'err' ? console.error : console.log)('[recovery]', msg);
}
const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  const u = ['KiB', 'MiB', 'GiB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 2 : 1)} ${u[i]}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// ------------------------------------------------------------------ steps / carousel

let current = 0;
function goTo(n) {
  current = n;
  $('track').style.transform = `translateX(-${n * 100}%)`;
  tabs.forEach((t, i) => {
    t.setAttribute('aria-selected', String(i === n));
    t.tabIndex = i === n ? 0 : -1;
    if (i === n) t.classList.remove('pulse');
  });
  panels.forEach((p, i) => { p.inert = i !== n; });
  if (n === 1) try { prefetchInstaller(); } catch { /* no installer in this release */ }
}
tabs.forEach((t, i) => {
  t.onclick = () => goTo(i);
  t.onkeydown = (e) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (d) { const n = (i + d + tabs.length) % tabs.length; goTo(n); tabs[n].focus(); }
  };
});
document.querySelectorAll('[data-goto]').forEach((b) => { b.onclick = () => goTo(Number(b.dataset.goto)); });
document.querySelectorAll('[data-redo]').forEach((b) => { b.onclick = () => setDone(Number(b.dataset.redo), false); });

function setDone(n, on) {
  panels[n].querySelector('.complete').hidden = !on;
  tabs[n].classList.toggle('done', on);
  if (on && n + 1 < tabs.length) tabs[n + 1].classList.add('pulse');
  if (on) panels[n].querySelector('.complete .next, .complete .linkbtn')?.focus();
}

function ui(prefix) {
  const bar = $(`${prefix}-progress`);
  return {
    busy(on) { $(`${prefix}-connect`).disabled = on; },
    progress(frac, msg) {
      bar.hidden = false;
      bar.querySelector('i').style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
      if (msg !== undefined) bar.querySelector('.msg').textContent = msg;
    },
    reset() { bar.hidden = true; $(`${prefix}-error`).hidden = true; },
    error(e) {
      const msg = e?.message || String(e);
      log(msg, 'err');
      const el = $(`${prefix}-error`);
      el.textContent = msg;
      el.hidden = false;
    },
  };
}

// Dim the page and point at the browser's device chooser while it is open.
async function withChooser(name, hint, fn) {
  $('overlay-device').textContent = name;
  $('overlay-hint').textContent = hint;
  // Chrome sizes the chooser in screen points; outerWidth is in points and innerWidth in CSS px,
  // so their ratio is the page zoom (off a little when a side panel is open).
  const zoom = outerWidth / innerWidth;
  $('overlay').style.setProperty('--u', `${zoom > 0.25 && zoom < 5 ? 1 / zoom : 1}px`);
  $('overlay').hidden = false;
  try { return await fn(); } finally { $('overlay').hidden = true; }
}
const cancelled = (e) => e?.name === 'NotFoundError'; // chooser closed without a device

// ------------------------------------------------------------------ firmware directory

let directory = null;
let release = null; // { channel, version, files }
let directoryError = null; // { short, long } once loading has failed
let directoryLoad = null; // Promise of the load in progress
const fileCache = new Map();

class LoadError extends Error {
  constructor(short, long) { super(long); this.short = short; }
}

/**
 * Why a fetch of `url` failed. Fetch reports every network-level failure as the same TypeError and
 * hides the cause, so probe the server once more with a no-cors request: if that gets an answer,
 * the server is up and the browser refused to show its reply to this page, which is CORS.
 */
async function explainFetchFailure(url, e) {
  const host = new URL(url).host;
  if (!(e instanceof TypeError)) return new LoadError(e.message, e.message);
  if (navigator.onLine === false) {
    return new LoadError('this computer is offline', 'This computer is offline. Connect to the internet and reload the page.');
  }
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store' });
    return new LoadError(
      `${host} sends no CORS header`,
      `${host} answered, but without an Access-Control-Allow-Origin header, so the browser doesn't let this page (${location.origin}) read the answer. The server must send "Access-Control-Allow-Origin: *".`,
    );
  } catch {
    return new LoadError(
      `can't reach ${host}`,
      `Can't reach ${host}: the name doesn't resolve, the connection was refused or timed out, or something on this computer or network (a firewall, VPN, proxy or ad blocker) blocked it.`,
    );
  }
}

async function fetchDirectory() {
  let r;
  try {
    r = await fetch(DIRECTORY_URL, { cache: 'no-cache' });
  } catch (e) {
    throw await explainFetchFailure(DIRECTORY_URL, e);
  }
  const host = new URL(DIRECTORY_URL).host;
  if (!r.ok) throw new LoadError(`${host} answered HTTP ${r.status}`, `${host} answered HTTP ${r.status} ${r.statusText}`.trim() + '.');
  let d;
  try { d = await r.json(); } catch {
    throw new LoadError('the list is not valid JSON', `The answer from ${host} is not valid JSON.`);
  }
  if (!Array.isArray(d?.channels) || !d.channels.length) {
    throw new LoadError('the list has no channels', `The list from ${host} has no channels.`);
  }
  return d;
}

function loadDirectory() {
  directoryLoad ??= (async () => {
    try {
      directory = await fetchDirectory();
    } catch (e) {
      directoryError = { short: e.short || e.message, long: e.message };
      $('fw-info').textContent = `Firmware list unavailable: ${directoryError.short}`;
      $('fw-info').title = directoryError.long;
      log(`Could not load the firmware list from ${DIRECTORY_URL}. ${directoryError.long}`, 'err');
      $('bundle-meta').textContent = 'The firmware list didn\'t load, so there is nothing to download.';
      return;
    }
    showDirectory();
  })();
  return directoryLoad;
}

/**
 * Wait for the firmware list, then make sure there is a release to use: an error that says why not
 * otherwise, before any device chooser opens.
 */
async function requireRelease(what) {
  await loadDirectory();
  if (release) return release;
  if (directoryError) throw new Error(`Can't ${what}: the firmware list didn't load (${directoryError.short}). Reload the page to try again; the log has the details.`);
  throw new Error(`Can't ${what}: the selected channel has no builds. Choose another update channel.`);
}

function showDirectory() {
  const sel = $('channel');
  sel.replaceChildren(...directory.channels.map((c) => new Option(c.title || c.id, c.id)));
  let saved = null;
  try { saved = localStorage.getItem('f1r-channel'); } catch { /* storage blocked */ }
  sel.value = directory.channels.some((c) => c.id === saved) ? saved : 'release';
  if (!sel.value) sel.selectedIndex = 0;
  $('channel-wrap').hidden = false;
  selectChannel(sel.value);
}

function selectChannel(id) {
  const ch = directory.channels.find((c) => c.id === id);
  const version = [...(ch?.versions || [])].sort((a, b) => b.timestamp - a.timestamp)[0];
  fileCache.clear();
  if (!version) {
    release = null;
    $('fw-info').textContent = `The ${ch?.title || id} has no builds`;
    log(`Firmware: the ${id} channel has no builds`, 'err');
    updateBundleLink();
    return;
  }
  release = { channel: ch, version, files: version.files || [] };
  const date = new Date(version.timestamp * 1000).toISOString().slice(0, 10);
  $('fw-info').textContent = `Flipper OS ${version.version} · ${date}`;
  log(`Firmware: ${ch.id} ${version.version} (${date})`);
  updateBundleLink();
  if (current === 1) prefetchInstaller();
}

function findFile(type, target) {
  const f = release?.files.find((x) => x.type === type && (target === undefined || x.target === target));
  if (!f) throw new Error(`This firmware release has no ${type}${target ? ` for ${target}` : ''}`);
  return f;
}

/** Download a directory file, checking its SHA-256. */
function fetchFile(file, onProgress) {
  if (fileCache.has(file.url)) return fileCache.get(file.url);
  const p = (async () => {
    const r = await fetch(new URL(file.url, DIRECTORY_URL));
    if (!r.ok) throw new Error(`Download failed: HTTP ${r.status} for ${file.url}`);
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress?.(got, total);
    }
    const buf = new Uint8Array(got);
    let o = 0;
    for (const part of parts) { buf.set(part, o); o += part.length; }
    const sum = hex(await crypto.subtle.digest('SHA-256', buf));
    if (file.sha256 && sum !== file.sha256.toLowerCase()) {
      throw new Error(`${file.url.split('/').pop()} failed its checksum. The file may have been removed from the server; try another channel.`);
    }
    log(`Downloaded ${file.url.split('/').pop()} (${fmtBytes(got)}), SHA-256 OK`);
    return buf;
  })();
  fileCache.set(file.url, p);
  p.catch(() => fileCache.delete(file.url));
  return p;
}

$('channel').onchange = () => {
  try { localStorage.setItem('f1r-channel', $('channel').value); } catch { /* storage blocked */ }
  selectChannel($('channel').value);
};
$('log-toggle').onclick = () => { $('log').hidden = !$('log').hidden; };

// ------------------------------------------------------------------ step 1: MCU

const mcu = ui('mcu');
const MCU_RECOVERY = 'mcu-recovery-uf2';
const MCU_RECOVERY_FALLBACK = 'nightly';

$('mcu-connect').onclick = async () => {
  mcu.reset();
  mcu.busy(true);
  const fullErase = $('mcu-full-erase').checked;
  $('mcu-full-erase').disabled = $('channel').disabled = true;
  let dev = null;
  try {
    const override = new URLSearchParams(location.search).get('mcu');
    if (!override) await requireRelease('restore the MCU');
    const usb = await withChooser('Flipper One MCU Bootloader', '', () =>
      navigator.usb.requestDevice({ filters: MCU_BOOTLOADERS.map(({ vendorId, productId }) => ({ vendorId, productId })) }));
    dev = new PicobootDevice(usb);
    log(`MCU bootloader: ${usb.productName || 'RP2350'} ${usb.vendorId.toString(16)}:${usb.productId.toString(16)}, rev. ${dev.revision}, firmware target ${dev.target}`);
    await dev.open();

    // The recovery UF2 holds the partition table and the firmware at absolute flash addresses,
    // so it is correct to write raw. ?mcu=<url> overrides it for testing.
    let file, fwName;
    if (override) { file = { url: new URL(override, location.href).href }; fwName = file.url.split('/').pop(); }
    else {
      // The selected channel's recovery image, else the newest nightly one (not every channel has it).
      let from = { file: release.files.find((x) => x.type === MCU_RECOVERY && x.target === dev.target), version: release.version };
      let channel = release.channel.id;
      if (!from.file) {
        try { from = await findAvailable(MCU_RECOVERY_FALLBACK, MCU_RECOVERY, dev.target); } catch {
          throw new Error(`No firmware channel has an MCU recovery image for ${dev.target} yet, so nothing was written.`);
        }
        channel = MCU_RECOVERY_FALLBACK;
      }
      file = from.file;
      fwName = `${channel} ${from.version.version}`;
      log(`MCU recovery image: ${fwName} (${file.url.split('/').at(-4)})`);
    }
    mcu.progress(0, 'Downloading MCU firmware…');
    const buf = await fetchFile(file, (g, t) => t && mcu.progress(0.05 * g / t));
    const image = parseUF2(buf);
    log(`MCU recovery image ${file.url.split('/').pop()}: ${fmtBytes(image.bytes)} in ${image.ranges.length} range(s), partition table ${image.hasPartitionTable ? 'included' : 'MISSING'}`);
    if (!image.hasPartitionTable) throw new Error('This MCU image has no partition table, so it is not a recovery image. Nothing was written.');

    // A full erase is almost all of the time; a quick one is about two thirds of it.
    const weight = fullErase
      ? { erase: [0.05, 0.85], write: [0.9, 0.06], verify: [0.96, 0.04] }
      : { erase: [0.05, 0.6], write: [0.65, 0.2], verify: [0.85, 0.15] };
    const label = { erase: fullErase ? 'Erasing all flash' : 'Erasing', write: 'Writing', verify: 'Verifying' };
    await dev.flash(image, (phase, done, total) => {
      const [base, span] = weight[phase];
      mcu.progress(base + span * done / total, `${label[phase]} ${fmtBytes(done)} of ${fmtBytes(total)}`);
    }, (note) => log(note), { fullErase });
    mcu.progress(1, 'Restarting the MCU…');
    await dev.reboot();
    log('MCU firmware written and verified, MCU restarting', 'ok');
    $('mcu-done-sub').textContent = `Firmware ${fwName} (${dev.target}) written and verified.${fullErase ? ' All flash was erased first, so the MCU starts with factory settings.' : ''}`;
    setDone(0, true);
    mcu.reset();
  } catch (e) {
    if (!cancelled(e)) mcu.error(e);
  } finally {
    await dev?.close();
    mcu.busy(false);
    $('mcu-full-erase').disabled = $('channel').disabled = false;
  }
};

// Read device information from the MCU firmware's CLI.
$('serial-connect').onclick = async () => {
  const out = $('serial-out');
  if (!navigator.serial) { out.hidden = false; out.textContent = 'This browser has no Web Serial.'; return; }
  let port = null;
  try {
    port = await withChooser('Flipper One MCU Debug', '', () => navigator.serial.requestPort({ filters: [MCU_SERIAL] }));
    await port.open({ baudRate: 115200 });
    out.hidden = false;
    out.textContent = 'Reading device info…';
    const writer = port.writable.getWriter();
    await writer.write(new TextEncoder().encode('\r\ndevice_info\r\n'));
    writer.releaseLock();
    const reader = port.readable.getReader();
    const dec = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 3000;
    let quietSince = Date.now();
    while (Date.now() < deadline && Date.now() - quietSince < 600) {
      const r = await Promise.race([reader.read(), sleep(200).then(() => null)]);
      if (r?.value) { text += dec.decode(r.value, { stream: true }); quietSince = Date.now(); }
      if (r?.done) break;
    }
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    showDeviceInfo(text);
    log('Read device info over the MCU serial port');
  } catch (e) {
    if (!cancelled(e)) { out.hidden = false; out.textContent = `Serial port: ${e.message}`; log(`Serial port: ${e.message}`, 'err'); }
  } finally {
    await port?.close().catch(() => {});
  }
};

function showDeviceInfo(text) {
  const out = $('serial-out');
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  const pairs = clean.split('\n').map((l) => l.match(/^\s*([\w.]+)\s*[:=]\s*(.*?)\s*$/)).filter(Boolean);
  if (pairs.length < 3) { out.textContent = clean.trim() || 'No answer from the MCU.'; return; }
  const dl = document.createElement('dl');
  for (const [, k, v] of pairs) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    dl.append(dt, dd);
  }
  out.replaceChildren(dl);
}

// ------------------------------------------------------------------ step 2: MaskROM

const mrom = ui('mrom');
let installerLoader = null; // Promise<parsed boot file>

// The installer always comes from the nightly channel, whatever channel the rest uses: the newest
// nightly build whose loader is still on the server (old and some new builds get pruned).
const INSTALLER_CHANNEL = 'nightly';

/** Newest version in `channelId` with a file of `type`/`target` that the server still has. */
async function findAvailable(channelId, type, target) {
  const ch = directory.channels.find((c) => c.id === channelId);
  if (!ch) throw new Error(`The firmware list has no ${channelId} channel`);
  for (const version of [...ch.versions].sort((a, b) => b.timestamp - a.timestamp)) {
    const file = version.files.find((x) => x.type === type && x.target === target);
    if (!file) continue;
    try {
      const r = await fetch(new URL(file.url, DIRECTORY_URL), { method: 'HEAD' });
      // A missing file comes back as the bucket's HTML listing page, sometimes with 200.
      if (r.ok && !(r.headers.get('content-type') || '').startsWith('text/html')) return { file, version };
    } catch { /* try the next build */ }
    log(`${channelId} ${version.version}: ${file.url.split('/').pop()} is no longer on the server, trying an older build`);
  }
  throw new Error(`No ${channelId} build has ${type} for ${target} on the server`);
}

function prefetchInstaller(onProgress) {
  if (!directory) return null;
  if (!installerLoader) {
    installerLoader = (async () => {
      const { file, version } = await findAvailable(INSTALLER_CHANNEL, 'installer-loader', BOARD);
      const build = file.url.split('/').at(-4);
      log(`Installer: ${INSTALLER_CHANNEL} ${version.version} (${build})`);
      $('installer-info').textContent = ` · installer ${INSTALLER_CHANNEL} ${build}`;
      const buf = await fetchFile(file, (g, t) => installerProgress?.(g, t));
      return parseBootFile(buf.buffer);
    })();
    installerLoader.catch(() => { installerLoader = null; });
  }
  installerProgress = onProgress;
  return installerLoader;
}
let installerProgress = null;

$('mrom-connect').onclick = async () => {
  mrom.reset();
  mrom.busy(true);
  let dev = null;
  try {
    await requireRelease('start the installer');
    const usb = await withChooser('Unknown device from Fuzhou Rockchip Electronics Company', '', () =>
      navigator.usb.requestDevice({ filters: [MASKROM] }));
    dev = new RockUsbDevice(usb);
    await dev.open();
    log(`Rockchip device: "${usb.productName || ''}" bcdDevice ${usb.deviceVersionMajor}.${usb.deviceVersionMinor} → ${dev.mode}`);
    if (dev.mode !== 'maskrom') throw new Error('This device is already running a loader, not MaskROM. Restart Flipper One into MaskROM and connect again.');

    mrom.progress(0, 'Downloading the installer…');
    const loader = await prefetchInstaller((g, t) => t && mrom.progress(0.4 * g / t, `Downloading the installer… ${fmtBytes(g)} of ${fmtBytes(t)}`));
    if (!loader) throw new Error('The firmware list is not loaded');
    const entries = [...loader.entries471.map((e) => [0x471, e]), ...loader.entries472.map((e) => [0x472, e])];
    const total = entries.reduce((a, [, e]) => a + e.data.length, 0);
    let done = 0;
    for (const [area, e] of entries) {
      log(`Uploading ${e.name} to 0x${area.toString(16)} (${fmtBytes(e.data.length)})`);
      await dev.writeMaskromArea(area, e.data, (n) => mrom.progress(0.4 + 0.6 * (done + n) / total, `Uploading the installer… ${fmtBytes(done + n)} of ${fmtBytes(total)}`));
      done += e.data.length;
      if (e.delay) await sleep(e.delay);
    }
    mrom.progress(1, 'Starting the installer…');
    await waitForDisconnect(usb, 15000);
    log('Installer uploaded and started', 'ok');
    setDone(1, true);
    mrom.reset();
  } catch (e) {
    if (!cancelled(e)) mrom.error(e);
  } finally {
    await dev?.close().catch(() => {});
    mrom.busy(false);
  }
};

function waitForDisconnect(usb, ms) {
  return new Promise((resolve) => {
    const on = (e) => { if (e.device === usb) { cleanup(); resolve(true); } };
    const timer = setTimeout(() => { cleanup(); resolve(false); }, ms);
    const cleanup = () => { clearTimeout(timer); navigator.usb.removeEventListener('disconnect', on); };
    navigator.usb.addEventListener('disconnect', on);
  });
}

// ------------------------------------------------------------------ step 3: Flipper OS (installer hand-off)

async function updateBundleLink() {
  const a = $('bundle-link');
  let f;
  try { f = findFile('bundle-archive'); } catch (e) {
    a.setAttribute('aria-disabled', 'true');
    $('bundle-meta').textContent = release ? e.message : '';
    return;
  }
  a.removeAttribute('aria-disabled');
  a.href = f.url;
  a.textContent = `Download Flipper OS ${release.version.version}`;
  $('bundle-meta').textContent = f.url.split('/').pop();
  try {
    const r = await fetch(new URL(f.url, DIRECTORY_URL), { method: 'HEAD' });
    const len = Number(r.headers.get('content-length'));
    const type = r.headers.get('content-type') || '';
    if (!r.ok || type.startsWith('text/html')) $('bundle-meta').textContent = 'not available on the server, try another channel';
    else if (len) $('bundle-meta').textContent = `${f.url.split('/').pop()} · ${fmtBytes(len)}`;
  } catch { /* keep the file name */ }
}
$('os-done').onclick = () => setDone(2, true);

// ------------------------------------------------------------------ slideshow

{
  const imgs = [...document.querySelectorAll('#mcu-slides img')];
  const dots = [...document.querySelectorAll('#mcu-slides .dots i')];
  let i = 0;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const show = (n) => { i = n; imgs.forEach((im, k) => im.classList.toggle('on', k === n)); dots.forEach((d, k) => d.classList.toggle('on', k === n)); };
  dots.forEach((d, k) => { d.onclick = () => show(k); });
  if (!reduce) setInterval(() => show((i + 1) % imgs.length), 3200);
}

// ------------------------------------------------------------------ start

function checkSupport() {
  const why = !window.isSecureContext ? 'This page must be opened over https.'
    : !navigator.usb ? 'It needs WebUSB, which only Chromium-based browsers on a computer have.'
      : null;
  if (why) {
    $('unsupported').hidden = false;
    $('unsupported-why').textContent = why;
    return false;
  }
  if (!navigator.serial) $('serial-connect').hidden = true;
  return true;
}

goTo(0);
if (checkSupport()) loadDirectory();
