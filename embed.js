// The hint shown while the browser's device chooser is open: dims the window and points an arrow
// at the chooser. The recovery page draws it itself. Inside an iframe it can't draw outside its own
// box, so a page that embeds it loads this file too and draws the hint over the whole window:
//
//   <iframe src="https://flipperdevices.github.io/flipperone-web-recovery/"
//           allow="usb; serial; local-network; local-network-access"
//           onload="import('https://flipperdevices.github.io/flipperone-web-recovery/embed.js').then((m) => m.attach(this))"></iframe>

const CSS = `
:host { all: initial; }
.overlay { position: fixed; inset: 0; z-index: 2147483647; background: rgba(10,10,10,.62); color: #fff;
  font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; }
/* Chrome's chooser opens under the address bar, ~400x400 screen points, starting ~110 points from
   the left edge, whatever the page zoom. --u is one screen point in CSS px, so the arrow sits just
   under the chooser at any zoom, pointing up at it. */
.arrow { position: absolute; left: calc(var(--u) * 270); top: calc(var(--u) * 452); width: calc(var(--u) * 70);
  filter: drop-shadow(0 0 calc(var(--u) * 10) rgba(255,130,0,.7)); animation: bob 1s ease-in-out infinite; }
.text { position: absolute; left: calc(var(--u) * 110); top: calc(var(--u) * 580); right: 16px;
  max-width: calc(var(--u) * 380); font-size: calc(var(--u) * 16); }
.text b { display: block; font-size: calc(var(--u) * 21); margin-bottom: 4px; }
.text em { font-style: normal; color: #ff8a1a; }
.text span { opacity: .85; }
.boxed .arrow { display: none; }
.boxed .text { left: 24px; right: 24px; top: 120px; max-width: none; text-align: center; }
@keyframes bob { 50% { transform: translateY(calc(var(--u) * -22)); } }
@media (prefers-reduced-motion: reduce) { .arrow { animation: none; } }
`;
const HTML = `<div class="overlay">
  <svg class="arrow" viewBox="0 0 100 150" aria-hidden="true"><path d="M50 142 V 18" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round"/><path d="M18 48 L50 12 L82 48" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>
  <div class="text"><b>Select <em></em></b><span></span></div>
</div>`;

let host = null;

/** Show the hint for `name`. `boxed`: this window is an iframe, so only name the device. */
export function showChooserHint(name, hint = '', { boxed = false } = {}) {
  hideChooserHint();
  host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS}</style>${HTML}`;
  root.querySelector('em').textContent = name;
  root.querySelector('span').textContent = boxed ? 'in the window your browser opened.' : hint;
  const overlay = root.querySelector('.overlay');
  overlay.classList.toggle('boxed', boxed);
  // outerWidth is in screen points and innerWidth in CSS px, so their ratio is the page zoom (off a
  // little when a side panel is open).
  const zoom = outerWidth / innerWidth;
  overlay.style.setProperty('--u', `${!boxed && zoom > 0.25 && zoom < 5 ? 1 / zoom : 1}px`);
  document.body.append(host);
}

export function hideChooserHint() {
  host?.remove();
  host = null;
}

const attached = new WeakSet();

/** Called by the embedding page, on every load of the iframe that holds the recovery page. */
export function attach(iframe) {
  const { origin } = new URL(iframe.src, location.href);
  hideChooserHint(); // left over if the iframe was reloaded with the chooser open
  if (!attached.has(iframe)) {
    attached.add(iframe);
    addEventListener('message', (e) => {
      if (e.source !== iframe.contentWindow || e.origin !== origin) return;
      const msg = e.data?.f1rChooser;
      if (msg?.open) showChooserHint(String(msg.name), String(msg.hint));
      else if (msg) hideChooserHint();
    });
  }
  // Tells the recovery page that this page draws the hint.
  iframe.contentWindow.postMessage({ f1rHost: true }, origin);
}
