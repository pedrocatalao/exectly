// Screenshots for the GitHub Marketplace listing: the local Worker (npm run dev, port 8787) in headless
// Chrome, with mocks.json standing in for GitHub and the API. The mocks are installed before the page's
// own scripts run, so each page opens by its plain path.
//   node promo/marketplace-shots.mjs [outdir] [light|dark]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const [out = new URL('./marketplace', import.meta.url).pathname, scheme = 'dark'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const mocks = JSON.parse(readFileSync(new URL('./mocks.json', import.meta.url), 'utf8'));
const PORT = 9343, W = 1440, H = 900, SCALE = 4 / 3; // 1920×1200 images
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${process.env.TMPDIR}/exectly-mkt-chrome`,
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

await send('Page.enable');
await send('Page.setBypassCSP', { enabled: true });
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
// The patches were written against the page's internals (state, boot, scheduleChanged) to re-render after patching;
// installed before the page loads, they don't need to, so those are stand-ins.
const order = ['mock', 'statsPatch', 'olderPatch', 'ghPatch', 'notifyPatch', 'flowPatch', 'tagsPatch', 'autoPatch', 'morePatch', 'chainRunsPatch', 'pathPatch', 'oneChainPatch', 'branchesPatch'];
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  for (const [k, v] of Object.entries(${JSON.stringify(mocks)})) sessionStorage.setItem(k, v);
  localStorage.clear();
  window.__errs = [];
  window.state = { repos: null, actions: new Map() }; window.boot = () => {}; window.scheduleChanged = () => {};
  for (const k of ${JSON.stringify(order)}) {
    // The page marks itself signed in once /api/me answers; the document has no root element yet.
    const src = sessionStorage[k].replace("document.documentElement.classList.add('signed-in');", '');
    try { eval(src); } catch (e) { __errs.push(k + ': ' + e.message); }
  }
  delete window.state; delete window.boot; delete window.scheduleChanged;
  // The stats mock predates the API's \`days\`.
  { const inner = window.fetch; window.fetch = async (u, o) => {
    const r = await inner(u, o);
    const url = new URL(String(u.url || u), location.href), path = url.pathname;
    if (path === '/api/stats/github') return new Response(JSON.stringify({ days: 30, ...(await r.json()) }), { headers: { 'content-type': 'application/json' } });
    // The preview mock always answers for the dashboard's hourly schedule; the form's shot uses weekdays at 09:00 (UTC is Lisbon's winter time).
    if (path === '/api/cron/preview' && url.searchParams.get('expr') === '0 9 * * 1-5') {
      const next = [];
      for (let d = new Date(); next.length < 3; ) { d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (next.length || d.getUTCHours() >= 9 ? 1 : 0), 9)); if (d.getUTCDay() % 6) next.push(d.getTime()); }
      return new Response(JSON.stringify({ ok: true, description: 'At 09:00, Monday to Friday', next }), { headers: { 'content-type': 'application/json' } });
    }
    return r;
  }; }
` });

const sleep = 'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));';
const pages = process.env.PAGES ? JSON.parse(process.env.PAGES) : [
  ['1-dashboard', '/'],
  // The running run of "Update README cards", with its jobs below.
  ['2-run-jobs', '/?wf=101', `const r = document.querySelector('.table-wrap tbody tr[data-key] td.num').getBoundingClientRect(); return { click: [r.x + r.width / 2, r.y + r.height / 2] };`],
  // A new schedule, filled in.
  ['3-schedule', '/new', `${sleep}
    const d = document.querySelector('dialog[open]');
    const pick = (sel, ok) => { const o = [...sel.options].find(ok); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); };
    const sels = () => [...d.querySelectorAll('select')];
    pick(sels()[0], (o) => o.textContent.trim() === 'acme-labs');
    await sleep(800);
    pick(sels().find((s) => [...s.options].some((o) => /Choose a repository/.test(o.textContent))), (o) => ['site', 'acme-labs/site'].includes(o.textContent.trim()));
    await sleep(1200);
    pick(sels().find((s) => s.dataset.placeholder === 'Choose a repository first'), (o) => /backup/i.test(o.textContent));
    await sleep(600);
    [...d.querySelectorAll('button')].find((b) => b.textContent === 'Weekdays 09:00').click();
    await sleep(800);
    return 1;`],
  ['4-chain', '/chain/1/edit'],
  ['5-notifications', '/notify', `[...document.querySelectorAll('.notify-orgs .chip')].find((c) => c.textContent === 'acme-labs')?.click(); return 1;`],
];
for (const [name, path, setup] of pages) {
  await send('Page.navigate', { url: `http://localhost:8787${path}` });
  await wait(2500);
  if (setup) {
    const got = await run(setup);
    // A real click where the page asks for one (some picks only happen on pointer events).
    if (got?.click) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: got.click[0], y: got.click[1], button: 'left', clickCount: 1 });
    await wait(1500);
  }
  const errs = await run(`document.activeElement?.blur(); return window.__errs;`);
  const { result } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${out}/${name}.png`, Buffer.from(result.data, 'base64'));
  console.log('shot', name, errs.length ? errs : '');
}
ws.close(); chrome.kill();
