// Films montage.html frame by frame in headless Chrome, piping the frames to ffmpeg.
//   node promo/capture.mjs out.mp4 [fps] [from] [to]
//   STILLS=1.2,5.5 node promo/capture.mjs dir   -> one PNG per time, for checking
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const [out = 'montage.mp4', fps = '60', from, to] = process.argv.slice(2);
const FPS = +fps, PORT = 9341;
const page = new URL('montage.html?capture', import.meta.url).href;
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${process.env.TMPDIR}/exectly-montage-chrome`, '--allow-file-access-from-files',
  '--window-size=1920,1080', '--hide-scrollbars', '--force-device-scale-factor=1', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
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
const evaluate = async (expr) => { const m = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails)); return m.result.result.value; };
await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: page });
let dur;
for (let i = 0; i < 100 && !dur; i++) { await new Promise((r) => setTimeout(r, 100)); try { dur = await evaluate('window.ready'); } catch {} }
const shot = async (t) => { await evaluate(`render(${t})`); return Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'); };
if (process.env.STILLS) {
  mkdirSync(out, { recursive: true });
  for (const t of process.env.STILLS.split(',')) writeFileSync(`${out}/t${(+t).toFixed(2)}.png`, await shot(+t));
  console.log(`duration ${dur.toFixed(2)}s, stills in ${out}`);
} else {
  const t0 = from ? +from : 0, t1 = to ? +to : dur, frames = Math.round((t1 - t0) * FPS);
  console.log(`duration ${dur.toFixed(2)}s, rendering ${frames} frames`);
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
  for (let f = 0; f < frames; f++) {
    if (!ff.stdin.write(await shot(t0 + f / FPS))) await new Promise((r) => ff.stdin.once('drain', r));
    if (f % 240 === 0) console.log(`frame ${f}/${frames}`);
  }
  ff.stdin.end();
  await new Promise((r) => ff.on('close', r));
  console.log('wrote', out);
}
ws.close(); chrome.kill();
