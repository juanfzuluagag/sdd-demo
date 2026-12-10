import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { SugarBrowser } from '../src/browser.js';
import type { BrowserAction } from '../src/contracts.js';

// Prueba audiovisual local: no consume OpenAI ni utiliza credenciales o datos de Sugar.
const dir = resolve('runs', `video-smoke-${Date.now()}`);
mkdirSync(dir, { recursive: true });
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><html lang="es"><title>Prueba local de video</title><body style="font:24px sans-serif;padding:60px"><h1>Validación audiovisual local</h1><p id="result">Pendiente</p><button onclick="document.getElementById(\'result\').textContent=\'Validación completada\'">Validar</button></body></html>');
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Servidor local no disponible');
const target = { url: `http://127.0.0.1:${address.port}`, version: '26.2.1', flavor: 'ENT', apiVersion: 'v11_8' };
const browser = new SugarBrowser(dir);
const base: BrowserAction = { checkId: 'WEB-LOCAL-01', action: 'open', route: '#test', ref: null, value: null, usernameRef: null, passwordRef: null, submitRef: null };
try {
  await browser.act(base, target);
  const snapshot = JSON.parse(await browser.act({ ...base, action: 'snapshot' }, target));
  const refs = snapshot.result.refs as Record<string, { name: string }>;
  const ref = Object.entries(refs).find(([, element]) => element.name === 'Validar')?.[0];
  assert.ok(ref, 'El snapshot debe mostrar el botón');
  await browser.act({ ...base, action: 'click', ref: `@${ref}` }, target);
  await browser.act({ ...base, action: 'wait' }, target);
  assert.match(await browser.act({ ...base, action: 'snapshot' }, target), /Validación completada/);
  await browser.act({ ...base, action: 'screenshot' }, target);
  const videos = await browser.finishVideos();
  assert.equal(videos.length, 1);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', videos[0].path], { encoding: 'utf8' }));
  assert.ok(Number(probe.format.duration) > 0);
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === 'video'));
  assert.deepEqual(await browser.finishVideos(), [], 'No reutilizar evidencia de rondas anteriores');
  writeFileSync(join(dir, 'video-evidence.json'), JSON.stringify(videos, null, 2));
  console.log(`Video real verificado (${probe.format.duration}s): ${videos[0].path}`);
} finally {
  try { await browser.close(); } finally { server.close(); }
}
