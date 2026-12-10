import 'dotenv/config';
import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { createEngine, definitions } from './agents.js';
import { requestSchema, type Integrations } from './contracts.js';
import { Events } from './events.js';
import { createMockEngine, mockIntegrations } from './mock.js';
import { workflow, loadState, type State, type AskHuman } from './workflow.js';
import { SugarApi, normalizeTarget } from './sugar-api.js';
import { SugarBrowser } from './browser.js';

// Entrada y revisión humana. El destino se fija al iniciar y no cambia al reanudar.
async function main() {
  const { values } = parseArgs({ options: {
    prompt: { type: 'string' }, file: { type: 'string' }, resume: { type: 'string' },
    mock: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
  } });
  if (values.help) { console.log('npm run demo -- --prompt "customización Sugar" | --file examples/request.json | --resume runs/<id>\n--mock: fixture Sugar SIN llamadas a OpenAI, API o navegador.'); return; }
  if ([values.prompt, values.file, values.resume].filter(Boolean).length !== 1) throw new Error('Usa exactamente uno: --prompt, --file o --resume');
  const dir = values.resume ? resolve(values.resume) : resolve('runs', `${Date.now()}-${randomUUID().slice(0, 8)}`);
  const state: State = values.resume ? loadState(dir) : {
    schemaVersion: 2, mode: values.mock ? 'mock' : 'live', stage: 'plan', version: 0, attempts: 0, calls: 0, feedback: '', observations: [],
    target: normalizeTarget({ url: process.env.SUGAR_URL || 'https://crmvardidev.sugarondemand.com', version: process.env.SUGAR_VERSION || '26.2.1', flavor: process.env.SUGAR_FLAVOR || 'ENT', apiVersion: process.env.SUGAR_API_VERSION || 'v11_8', authOrigins: (process.env.SUGAR_AUTH_ORIGINS || 'https://login-us-west-2.service.sugarcrm.com').split(',').map(s => s.trim()) }),
    request: requestSchema.parse(values.file ? JSON.parse(readFileSync(values.file, 'utf8')) : { objective: values.prompt }),
  };
  if (values.resume && values.mock && state.mode !== 'mock') throw new Error('No se puede cambiar una ejecución real a simulada');
  if (state.mode === 'live' && !process.env.OPENAI_API_KEY) throw new Error('Falta OPENAI_API_KEY en el entorno. Usa --mock para verificar el flujo sin API.');
  mkdirSync('runs', { recursive: true }); writeFileSync('runs/latest.txt', dir + '\n');
  const events = new Events(dir);
  events.emit('CLI', 'HUMANO', state.mode === 'mock' ? 'MODO_SIMULADO' : 'MODO_REAL', { dir, target: state.target, agents: definitions });
  const api = new SugarApi(state.target, { accessToken: process.env.SUGAR_ACCESS_TOKEN, username: process.env.SUGAR_USERNAME, password: process.env.SUGAR_PASSWORD, platform: process.env.SUGAR_PLATFORM });
  const browser = new SugarBrowser(dir, { username: process.env.SUGAR_USERNAME, password: process.env.SUGAR_PASSWORD, stateFile: process.env.SUGAR_BROWSER_STATE, executable: process.env.AGENT_BROWSER_BIN });
  const integrations: Integrations = state.mode === 'mock' ? mockIntegrations() : {
    preflightInstall: () => api.authenticate(),
    install: (artifact) => api.install(artifact, dir, events), browse: (action, target) => browser.act(action, target), finishVideos: () => browser.finishVideos(), close: () => browser.close(),
  };
  const ask: AskHuman = async (stage) => {
    if (!process.stdin.isTTY) return undefined;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (;;) {
        const choice = (await rl.question(stage === 'final_approval' ? '[a] Aprobar resultado  [v] Reintentar validación (puede repetir pasos)  [r] Rechazar  [m] Cambiar plan  [p] Pausar: ' : '[a] Aprobar  [r] Rechazar  [m] Mejoras  [p] Pausar: ')).trim().toLowerCase();
        if (choice === 'v' && stage === 'final_approval') return { action: 'retry', feedback: '' };
        if (choice === 'p') return undefined;
        if (choice === 'a') return { action: 'approve', feedback: '' };
        if (choice === 'r') return { action: 'reject', feedback: '' };
        if (choice === 'm') { const feedback = (await rl.question('Mejoras solicitadas: ')).trim(); if (feedback) return { action: 'improve', feedback }; }
      }
    } finally { rl.close(); }
  };
  const result = await workflow(state, state.mode === 'mock' ? createMockEngine() : createEngine(events), events, ask, integrations);
  console.log(`\nEstado: ${result.stage}\nLog: ${join(dir, 'demo.log')}\nReanudar: npm run demo -- --resume ${dir}`);
  if (result.stage === 'blocked') process.exitCode = 2;
}
main().catch(error => {
  let message = error.message as string;
  for (const key of ['OPENAI_API_KEY', 'SUGAR_USERNAME', 'SUGAR_PASSWORD', 'SUGAR_ACCESS_TOKEN']) if (process.env[key]) message = message.split(process.env[key]!).join('[REDACTADO]');
  console.error(`Error: ${message}`); process.exitCode = 1;
});
