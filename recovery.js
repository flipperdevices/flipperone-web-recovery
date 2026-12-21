import { RockUsbDevice, parseBootFile } from './rockusb.js';
import { PicobootDevice, MCU_BOOTLOADER, MCU_SERIAL, parseUF2 } from './picoboot.js';
import { Sha256 } from './sha256.js';
import { showChooserHint, hideChooserHint } from './embed.js';

// Firmware index (update server). ?directory=<url> overrides it for testing.
const DIRECTORY_URL = new URLSearchParams(location.search).get('directory')
  || 'https://update.flipper.net.flipp.dev/flipper-one/directory.json';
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
  if (n === 2) enterFlasher();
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

// In an iframe only the page around it can draw over the whole window; embed.js there says it does.
let embedder = null; // { window, origin }
addEventListener('message', (e) => {
  if (window !== parent && e.source === parent && e.data?.f1rHost) embedder = { window: e.source, origin: e.origin };
});

// Dim the page and point at the browser's device chooser while it is open.
async function withChooser(name, hint, fn) {
  const tell = (msg) => embedder.window.postMessage({ f1rChooser: msg }, embedder.origin);
  if (embedder) tell({ open: true, name, hint });
  else showChooserHint(name, hint, { boxed: window !== parent });
  try { return await fn(); } finally { if (embedder) tell({ open: false }); hideChooserHint(); }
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
      $('bundle-meta').textContent = '(the firmware list didn\'t load, so there is nothing to download)';
      row('bundle', 'bad', `the firmware list didn't load (${directoryError.short}); reload to try again`);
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
const MCU_TARGET = 'f2'; // the MCU firmware build for Flipper One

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
      navigator.usb.requestDevice({ filters: [MCU_BOOTLOADER] }));
    dev = new PicobootDevice(usb);
    log(`MCU bootloader: ${usb.productName || 'Flipper One MCU Bootloader'} ${usb.vendorId.toString(16)}:${usb.productId.toString(16)}, firmware target ${MCU_TARGET}`);
    await dev.open();

    // The recovery UF2 holds the partition table and the firmware at absolute flash addresses,
    // so it is correct to write raw. ?mcu=<url> overrides it for testing.
    let file, fwName;
    if (override) { file = { url: new URL(override, location.href).href }; fwName = file.url.split('/').pop(); }
    else {
      // The selected channel's recovery image, else the newest nightly one (not every channel has it).
      let from = { file: release.files.find((x) => x.type === MCU_RECOVERY && x.target === MCU_TARGET), version: release.version };
      let channel = release.channel.id;
      if (!from.file) {
        try { from = await findAvailable(MCU_RECOVERY_FALLBACK, MCU_RECOVERY, MCU_TARGET); } catch {
          throw new Error(`No firmware channel has an MCU recovery image for ${MCU_TARGET} yet, so nothing was written.`);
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
    $('mcu-done-sub').textContent = `Firmware ${fwName} (${MCU_TARGET}) written and verified.${fullErase ? ' All flash was erased first, so the MCU starts with factory settings.' : ''}`;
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

// ------------------------------------------------------------------ step 3: Flipper OS

// The installer's web API on the USB link. ?installer=<url> points the page at another one for
// testing, such as a dry-run installer on a development board.
const INSTALLER_URL = (new URLSearchParams(location.search).get('installer') || 'http://192.168.241.1').replace(/\/+$/, '');
const INSTALLER_HOST = new URL(INSTALLER_URL).host;
// Chrome lets an https page reach a device on the local network over plain http only when the
// request says the device is local (Local Network Access), and then asks the user once. A loopback
// address is not "local", so testing against localhost goes without it.
const LOCAL_NET = /^(localhost|127\.|\[::1\])/.test(INSTALLER_HOST) ? {} : { targetAddressSpace: 'local' };
const installerFetch = (path, opts = {}) => fetch(INSTALLER_URL + path, { cache: 'no-store', ...LOCAL_NET, ...opts });

const os = {
  job: null, // { url, promise, blob } of the bundle being downloaded or ready
  status: null, // the installer's last /status, while it answers
  watching: false,
  running: false,
  abort: null,
};

function row(id, state, text) {
  $(`os-${id}-row`).className = state || '';
  $(`os-${id}`).textContent = text;
}
const fmtDisk = (n) => (n >= 1e9 ? `${Math.round(n / 1e9)} GB` : fmtBytes(n));

function enterFlasher() {
  if (directory) prepareBundle();
  watchInstaller();
}

// ---- the bundle, kept in the browser's private storage (OPFS)
//
// Kept as 64 MiB pieces in bundles/<sha256>/: a piece is written whole and closed, which is when
// Chrome commits it, so a download that stops part-way goes on from the last full piece next time.
// The pieces are uploaded as one Blob, which stays on disk.

const PIECE = 64 << 20;
const DONE_MARK = 'complete';

async function bundlesDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('bundles', { create: true });
}

async function pieceFiles(dir) {
  const names = [];
  for await (const [name, h] of dir.entries()) if (h.kind === 'file' && /^\d{4}$/.test(name)) names.push(name);
  names.sort();
  return Promise.all(names.map(async (n) => (await dir.getFileHandle(n)).getFile()));
}

function prepareBundle() {
  let file;
  try { file = findFile('bundle-archive'); } catch (e) {
    os.job?.abort.abort();
    os.job = null;
    row('bundle', 'bad', e.message.replace(/^This firmware release has/, 'this channel has'));
    updateInstall();
    return;
  }
  if (os.job?.url === file.url) return;
  os.job?.abort.abort(); // the channel changed
  const job = { url: file.url, abort: new AbortController(), blob: null, version: release.version.version };
  os.job = job;
  const say = (state, text) => { if (os.job === job) { row('bundle', state, text); updateInstall(); } };
  const bar = $('os-dl-bar');
  job.promise = downloadBundle(file, job, say)
    .then((blob) => {
      if (os.job !== job) return;
      job.blob = blob;
      bar.hidden = true;
      say('ok', `${job.version} · ${fmtBytes(blob.size)}, downloaded and checked`);
    })
    .catch((e) => {
      if (os.job !== job) return;
      bar.hidden = true;
      if (e.name === 'AbortError') return;
      log(`Flipper OS download: ${e.message}`, 'err');
      say('bad', e.message);
      os.job = null; // entering step 3 again retries
    });
}

async function downloadBundle(file, job, say) {
  const name = file.url.split('/').pop();
  const bar = $('os-dl-bar');
  const showBar = (frac) => { bar.hidden = false; bar.querySelector('i').style.width = `${frac * 100}%`; };
  const all = await bundlesDir();
  const key = (file.sha256 || name).toLowerCase();
  // Keep only this bundle: one is 2 GiB.
  for await (const k of all.keys()) if (k !== key) await all.removeEntry(k, { recursive: true }).catch(() => {});
  const dir = await all.getDirectoryHandle(key, { create: true });

  const pieces = await pieceFiles(dir);
  try {
    await dir.getFileHandle(DONE_MARK);
    log(`Flipper OS ${job.version}: using the copy downloaded earlier (${name})`);
    return new Blob(pieces, { type: 'application/octet-stream' });
  } catch { /* not complete yet */ }

  // Pieces from an earlier try: all are whole except perhaps the last, which is dropped.
  let keep = pieces.length;
  while (keep && pieces[keep - 1].size !== PIECE) keep--;
  for (let i = keep; i < pieces.length; i++) await dir.removeEntry(pieces[i].name).catch(() => {});
  let sha = new Sha256();
  let have = keep * PIECE;
  if (keep) {
    say('busy', `${job.version}: checking the ${fmtBytes(have)} downloaded earlier…`);
    for (let i = 0; i < keep; i++) {
      const reader = pieces[i].stream().getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sha.update(value);
      }
      showBar((i + 1) / keep);
      if (job.abort.signal.aborted) throw new DOMException('aborted', 'AbortError');
    }
  }

  say('busy', `${job.version}: starting the download…`);
  let r;
  try {
    r = await fetch(new URL(file.url, DIRECTORY_URL), { cache: 'no-store', signal: job.abort.signal, headers: have ? { Range: `bytes=${have}-` } : {} });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw (await explainFetchFailure(new URL(file.url, DIRECTORY_URL).href, e));
  }
  if (!r.ok || (r.headers.get('content-type') || '').startsWith('text/html')) {
    throw new Error(`${name} is not on the server (HTTP ${r.status}); try another channel`);
  }
  if (have && r.status === 206) log(`Flipper OS ${job.version}: going on from the ${fmtBytes(have)} downloaded earlier`);
  if (have && r.status !== 206) {
    log(`Flipper OS ${job.version}: the server sent the whole file, so the download starts over`);
    // The server sent the whole file: start over.
    for (let i = 0; i < keep; i++) await dir.removeEntry(String(i).padStart(4, '0')).catch(() => {});
    have = 0;
    keep = 0;
    sha = new Sha256();
  }
  const total = have + (Number(r.headers.get('content-length')) || 0);
  const { quota, usage } = await navigator.storage.estimate().catch(() => ({}));
  if (quota && total && quota - usage < total - have + (64 << 20)) {
    throw new Error(`not enough disk space for the browser to keep it: it needs ${fmtBytes(total - have)}, the browser may use ${fmtBytes(quota - usage)} more. Free some disk space and reload.`);
  }

  let index = keep;
  let writer = null;
  let inPiece = 0;
  const nextPiece = async () => {
    const h = await dir.getFileHandle(String(index++).padStart(4, '0'), { create: true });
    writer = await h.createWritable();
    inPiece = 0;
  };
  const reader = r.body.getReader();
  let got = have;
  let shown = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      sha.update(value);
      let off = 0;
      while (off < value.length) {
        if (!writer) await nextPiece();
        const n = Math.min(PIECE - inPiece, value.length - off);
        await writer.write(off === 0 && n === value.length ? value : value.subarray(off, off + n));
        inPiece += n;
        off += n;
        if (inPiece === PIECE) { await writer.close(); writer = null; }
      }
      got += value.length;
      const now = performance.now();
      if (now - shown > 250) {
        shown = now;
        if (total) showBar(got / total);
        say('busy', `${job.version}: downloading… ${fmtBytes(got)}${total ? ` of ${fmtBytes(total)}` : ''}`);
      }
    }
    if (writer) { await writer.close(); writer = null; }
  } catch (e) {
    await writer?.abort().catch(() => {}); // a part-filled piece is dropped; whole ones stay
    if (e.name === 'AbortError') throw e;
    throw new Error(`the download stopped at ${fmtBytes(got)}: ${e.message}. Reload the page to go on from there.`);
  }

  const sum = sha.hex();
  if (file.sha256 && sum !== file.sha256.toLowerCase()) {
    await all.removeEntry(key, { recursive: true }).catch(() => {});
    throw new Error(`${name} failed its checksum. The file may have changed on the server; reload to download it again.`);
  }
  await dir.getFileHandle(DONE_MARK, { create: true });
  log(`Downloaded ${name} (${fmtBytes(got)})${file.sha256 ? ', SHA-256 OK' : ''}`);
  return new Blob(await pieceFiles(dir), { type: 'application/octet-stream' });
}

async function forgetBundles() {
  os.job?.abort.abort();
  os.job = null;
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('bundles', { recursive: true }).catch(() => {});
}

// ---- the installer

async function getStatus(ms = 4000) {
  const r = await installerFetch('/status', { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`the installer answered HTTP ${r.status}`);
  return r.json();
}

const ufsOf = (s) => s?.devices?.find((d) => d.kind === 'UFS');

/** Why the installer doesn't answer: the browser only says "Failed to fetch". */
async function diagnoseInstaller() {
  // A no-cors request gets through whenever the installer is up and the browser lets this page reach
  // the local network: then what's missing is the installer's CORS answer.
  try {
    await fetch(`${INSTALLER_URL}/status`, { mode: 'no-cors', cache: 'no-store', ...LOCAL_NET, signal: AbortSignal.timeout(4000) });
    return `the installer at ${INSTALLER_HOST} answers, but its version doesn't let this page use it. Install with its own page instead (see "Install without this page").`;
  } catch { /* not reachable from here */ }
  // Only a page on a public site needs the local network permission (a localhost page reads as
  // "denied" even while it reaches the installer).
  if (LOCAL_NET.targetAddressSpace && !/^(localhost|127\.|\[::1\])/.test(location.hostname)) {
    for (const name of ['local-network-access', 'local-network']) {
      try {
        if ((await navigator.permissions.query({ name })).state === 'denied') {
          return 'this page may not reach devices on the local network. Allow it in the site settings (the icon left of the address), then reload.';
        }
        break;
      } catch { /* this browser doesn't know that permission */ }
    }
  }
  return `nothing answers at ${INSTALLER_HOST} yet. Is the installer on Flipper One's screen? See "The installer isn't found".`;
}

async function watchInstaller() {
  if (os.watching) return;
  os.watching = true;
  const since = Date.now();
  let hint = null;
  let nextCheck = 15000;
  let lastSeen = null;
  row('dev', 'busy', `looking for it at ${INSTALLER_HOST}…`);
  try {
    while (current === 2 && !os.running) {
      try {
        const s = await getStatus();
        if (!lastSeen) log(`Installer at ${INSTALLER_HOST}: ${s.board?.model || 'unknown board'}, installer ${s.version} (${(s.revision || '').slice(0, 7)}), ${s.phase}${s.dry_run ? ', dry run' : ''}`);
        lastSeen = Date.now();
        os.status = s;
        showInstaller(s);
      } catch (e) {
        if (os.running) break;
        if (lastSeen) log(`Installer at ${INSTALLER_HOST} stopped answering`, 'err');
        os.status = null;
        lastSeen = null;
        const waited = Date.now() - since;
        if (waited > nextCheck) {
          hint = await diagnoseInstaller();
          nextCheck = waited + 30000;
        }
        row('dev', hint ? 'bad' : 'busy', hint || `looking for it at ${INSTALLER_HOST}… ${Math.round(waited / 1000)} s`);
      }
      updateInstall();
      await sleep(os.status ? 3000 : 2000);
    }
  } finally {
    os.watching = false;
  }
}

function showInstaller(s) {
  const ufs = ufsOf(s);
  const where = `${s.board?.model || 'Flipper One'}${s.dry_run ? ' (dry run: nothing is written)' : ''}`;
  if (!ufs) return row('dev', 'bad', `${where}: no UFS storage found`);
  const disk = `UFS ${fmtDisk(ufs.size_bytes)}`;
  switch (s.phase) {
    case 'discovering': return row('dev', 'busy', `${where}: starting up…`);
    case 'provisioning': case 'receiving': case 'installing':
      return row('dev', 'busy', `${where}: busy (${s.phase_label}). Another page or Flipper One's own menu started it.`);
    case 'failed': return row('dev', 'ok', `${where}, ${disk}. The last installation failed: ${s.error}`);
    case 'done': return row('dev', 'ok', `${where}, ${disk}. An installation has finished; you can install again.`);
    default: break;
  }
  if (needsReprovision(s) && !$('os-reprovision').checked) {
    return row('dev', 'bad', `${where}: the ${disk} isn't partitioned for Flipper OS. To install, tick "Reprovision UFS" below: that erases all of it.`);
  }
  row('dev', 'ok', `${where}, ${disk} ready${needsReprovision(s) ? ', to be reprovisioned' : ''}`);
}

// The installer says so in ufs_needs_reprovision. One that doesn't (older ones), or doesn't know the
// UFS yet, refuses the upload if it has to, and the error says to tick the box.
const needsReprovision = (s) => s.ufs_needs_reprovision === true;

function updateInstall() {
  const s = os.status;
  const ufs = ufsOf(s);
  const ready = !os.running && os.job?.blob && s?.can_upload && ufs && s.phase !== 'discovering'
    && (!needsReprovision(s) || $('os-reprovision').checked);
  $('os-install').disabled = !ready;
}
$('os-reprovision').onchange = () => { if (os.status) showInstaller(os.status); updateInstall(); };

function osProgress(frac, msg) {
  const bar = $('os-progress');
  bar.hidden = false;
  bar.querySelector('i').style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  bar.querySelector('.msg').textContent = msg;
}
function osError(msg) {
  log(msg, 'err');
  $('os-error').textContent = msg;
  $('os-error').hidden = false;
}

/** Copy the installer's log, as it streams back, to ours. Returns its last line's status. */
async function followInstallLog(body, onLine) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  let end = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (rest + value).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('status: ')) end = line.slice(8);
      else onLine(line);
    }
  }
  if (rest.startsWith('status: ')) end = rest.slice(8);
  return end;
}

$('os-install').onclick = async () => {
  const s = os.status;
  const ufs = ufsOf(s);
  const blob = os.job?.blob;
  if (!s || !ufs || !blob) return;
  const reprovision = $('os-reprovision').checked;
  const version = os.job.version;
  os.running = true;
  updateInstall();
  $('os-error').hidden = true;
  $('channel').disabled = true;
  $('os-reprovision').disabled = true;
  const abort = new AbortController();
  os.abort = abort;
  $('os-cancel').hidden = false;

  const q = new URLSearchParams({ target: ufs.path });
  if (reprovision) q.set('ufs', 'reprovision');
  log(`Installing Flipper OS ${version} (${fmtBytes(blob.size)}) on ${ufs.path} at ${INSTALLER_HOST}${reprovision ? ', reprovisioning UFS if needed' : ''}${s.dry_run ? ' (dry run)' : ''}`);
  osProgress(0, 'Sending Flipper OS to Flipper One…');

  let lastLine = '';
  let polling = true;
  const poller = (async () => {
    while (polling) {
      try {
        const st = await getStatus(3000);
        if (!polling) break;
        const pct = `${Math.round((st.progress || 0) * 100)}%`;
        if (st.phase === 'receiving') osProgress(st.progress, `Sending Flipper OS to Flipper One… ${pct}`);
        else if (st.phase === 'installing' || st.phase === 'provisioning') {
          osProgress(st.progress, `${st.phase_label[0].toUpperCase()}${st.phase_label.slice(1)}… ${pct}${lastLine ? ` · ${lastLine}` : ''}`);
        }
      } catch { /* the upload keeps the installer busy; try again */ }
      await sleep(1000);
    }
  })();

  let ok = false;
  try {
    let r;
    try {
      r = await installerFetch(`/install?${q}`, {
        method: 'PUT',
        body: blob,
        headers: { 'Content-Type': 'application/octet-stream' },
        signal: abort.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      let now = '';
      try { const st = await getStatus(); now = st.phase === 'failed' ? ` It says: ${st.error}` : ` It is ${st.phase_label} now.`; } catch { now = ' It doesn\'t answer now.'; }
      throw new Error(`The connection to the installer broke during the upload (${e.message}).${now}`);
    }
    if (!r.ok) {
      const why = (await r.text().catch(() => '')).trim().replace(/^error:\s*/, '');
      const tick = /ufs=reprovision/.test(why) ? ' Tick "Reprovision UFS" and install again.' : '';
      throw new Error(`The installer refused Flipper OS: ${why || `HTTP ${r.status}`}.${tick}`);
    }
    // The installer has the bundle and is installing; nothing here can stop it now.
    $('os-cancel').hidden = true;
    const end = await followInstallLog(r.body, (line) => { lastLine = line; log(`installer: ${line}`); });
    if (end === 'done') ok = true;
    else if (end) throw new Error(`The installation ${end.startsWith('failed') ? end : `ended: ${end}`}`);
    else throw new Error('The connection to the installer closed before the installation finished. Check Flipper One\'s screen.');
  } catch (e) {
    if (e.name === 'AbortError') log('Upload cancelled: nothing was written', 'err');
    else osError(e.message);
  } finally {
    polling = false;
    await poller;
    os.running = false;
    os.abort = null;
    $('os-cancel').hidden = true;
    $('os-progress').hidden = true;
    $('channel').disabled = false;
    $('os-reprovision').disabled = false;
  }

  if (ok) {
    let st = null;
    try { st = await getStatus(); } catch { /* shown without the restart button */ }
    log(`Flipper OS ${version} installed${s.dry_run ? ' (dry run: nothing was written)' : ''}`, 'ok');
    $('os-done-sub').textContent = s.dry_run
      ? 'The dry run finished. Nothing was written.'
      : 'Flipper OS is installed. Restart Flipper One to start it.';
    $('os-reboot').hidden = !st?.can_reboot;
    $('os-forget').hidden = false;
    setDone(2, true);
  }
  watchInstaller();
};

$('os-cancel').onclick = () => os.abort?.abort();

$('os-reboot').onclick = async () => {
  $('os-reboot').disabled = true;
  try {
    const r = await installerFetch('/reboot', { method: 'POST' });
    if (!r.ok) throw new Error((await r.text()).trim().replace(/^error:\s*/, '') || `HTTP ${r.status}`);
    log('Flipper One is restarting into Flipper OS', 'ok');
    $('os-done-sub').textContent = 'Flipper One is restarting into Flipper OS.';
    $('os-reboot').hidden = true;
  } catch (e) {
    log(`Restart: ${e.message}`, 'err');
    $('os-done-sub').textContent = `Restart didn't work (${e.message}). Hold the power button to restart Flipper One.`;
  } finally {
    $('os-reboot').disabled = false;
  }
};

$('os-forget').onclick = async () => {
  await forgetBundles();
  log('Removed the downloaded Flipper OS from this browser');
  $('os-forget').hidden = true;
  row('bundle', '', 'removed from this browser; it is downloaded again next time');
  updateInstall();
};

async function updateBundleLink() {
  const a = $('bundle-link');
  if (current === 2) prepareBundle();
  let f;
  try { f = findFile('bundle-archive'); } catch (e) {
    a.setAttribute('aria-disabled', 'true');
    $('bundle-meta').textContent = release ? `(${e.message})` : '';
    return;
  }
  a.removeAttribute('aria-disabled');
  a.href = f.url;
  a.textContent = `Flipper OS ${release.version.version}`;
  $('bundle-meta').textContent = `(${f.url.split('/').pop()})`;
  try {
    const r = await fetch(new URL(f.url, DIRECTORY_URL), { method: 'HEAD' });
    const len = Number(r.headers.get('content-length'));
    const type = r.headers.get('content-type') || '';
    if (!r.ok || type.startsWith('text/html')) $('bundle-meta').textContent = '(not available on the server, try another channel)';
    else if (len) $('bundle-meta').textContent = `(${f.url.split('/').pop()} · ${fmtBytes(len)})`;
  } catch { /* keep the file name */ }
}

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
