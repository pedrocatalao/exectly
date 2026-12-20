// The dashboard for the montage's 3D shot: the local Worker (npm run dev, port 8787) in headless
// Chrome, dark, with mocks standing in for GitHub (mocks.json: the scripts the preview ran from its
// sessionStorage). Writes ui/home.js, the page's HTML and CSS, and screenshots of a few pages to outdir.
//   node promo/shots.mjs [mocks.json] [outdir]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
const [mocksFile = new URL('./mocks.json', import.meta.url), out = `${tmpdir()}/exectly-shots`] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const mocks = JSON.parse(readFileSync(mocksFile, 'utf8'));
const PORT = 9342, W = 1600, H = 1000;
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${process.env.TMPDIR}/exectly-shots-chrome`,
  `--window-size=${W},${H}`, '--hide-scrollbars', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let target;
for (let i = 0; i < 50 && !target; i++) {
  await new Promise((r) => setTimeout(r, 200));
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const run = async (expr) => { const m = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true }); if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)); return m.result.result.value; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1.5, mobile: false });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
await send('Page.enable');
await send('Page.navigate', { url: 'http://localhost:8787/' });
await wait(1500);
await run(`for (const [k, v] of Object.entries(${JSON.stringify(mocks)})) sessionStorage.setItem(k, v);`);
await run(`
  const S = sessionStorage; for (const k of ['boot2','notifyPatch','flowPatch','tagsPatch','autoPatch','morePatch','chainRunsPatch','pathPatch']) if (S[k]) eval(S[k]);
  await new Promise((r) => setTimeout(r, 2500));
  for (const k of ['oneChainPatch','branchesPatch','forksPatch']) if (S[k]) eval(S[k]);
  location.hash = '#/?org=acme-labs'; await new Promise((r) => setTimeout(r, 300)); location.hash = '#/';
  await new Promise((r) => setTimeout(r, 2000));
  document.activeElement?.blur();
  return document.querySelectorAll('.wf-item').length;`);
const views = [['home', '#/'], ['workflow', '#/?wf=101'], ['chained', '#/?show=chained'], ['chain', '#/chain/4'], ['org', '#/?org=acme-labs'], ['new', '#/new']];
for (const [name, hash] of views) {
  await run(`location.hash = ${JSON.stringify(hash)}; await new Promise((r) => setTimeout(r, 1800)); document.activeElement?.blur(); return 1;`);
  const { result } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${out}/${name}.png`, Buffer.from(result.data, 'base64'));
  if (hash !== '#/') await run(`document.querySelector('dialog[open]')?.close(); location.hash = '#/'; await new Promise((r) => setTimeout(r, 800)); return 1;`);
  console.log('shot', name);
}
// The dashboard itself, as HTML and CSS, for the montage to render live (ui/home.js: window.UI).
const ui = await run(`
  location.hash = '#/'; await new Promise((r) => setTimeout(r, 1500)); document.activeElement?.blur();
  const body = document.body.cloneNode(true);
  body.querySelectorAll('script, dialog, .toast').forEach((x) => x.remove());
  // pictures as data, so they show offline
  await Promise.all([...body.querySelectorAll('img')].map(async (img) => {
    try { const b = await (await fetch(img.src)).blob(); img.src = await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); }); } catch {}
  }));
  const css = await (await fetch('/style.css')).text();
  return { css, html: body.innerHTML.replaceAll('last undefined days', 'last 30 days'), htmlCls: document.documentElement.className, bodyCls: document.body.className };`);
writeFileSync(new URL('./ui/home.js', import.meta.url), `window.UI = ${JSON.stringify(ui)};\n`);
console.log('dashboard html', ui.html.length);
ws.close(); chrome.kill();
