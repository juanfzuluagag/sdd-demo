import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { Events } from '../src/events.js';
import { createMockEngine, mockIntegrations, fixturePlan } from '../src/mock.js';
import { workflow, loadState, validatePlan, type State } from '../src/workflow.js';
import { validateFiles, buildPackage } from '../src/workspace.js';
import { SugarApi } from '../src/sugar-api.js';
import { readReference, catalog } from '../src/skills.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sdd-sugar-test-'));
  const state: State = { schemaVersion: 2, mode: 'mock', target: { url: 'https://crm.example.test', version: '26.2.1', flavor: 'ENT', apiVersion: 'v11_8' }, request: { objective: 'Sugar' }, stage: 'plan', version: 0, attempts: 0, calls: 0, feedback: '', observations: [] };
  let installs = 0, visits = 0;
  const integrations = mockIntegrations();
  const install = integrations.install, browse = integrations.browse;
  integrations.install = async (...args) => { installs++; return install(...args); };
  integrations.browse = async (...args) => { visits++; return browse(...args); };
  return { dir, state, events: new Events(dir, true), engine: createMockEngine(), integrations, counts: () => ({ installs, visits }) };
}
const approve = async () => ({ action: 'approve' as const, feedback: '' });

test('No implementa sin aprobación del plan; pausa y reanuda', async () => {
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async () => undefined, f.integrations);
  assert.equal(f.state.stage, 'plan_approval'); assert.equal(existsSync(join(f.dir, 'packages')), false);
  const state = loadState(f.dir);
  await workflow(state, f.engine, f.events, approve, f.integrations);
  assert.equal(state.stage, 'completed'); assert.equal(f.counts().installs, 1);
});

test('Las tres puertas humanas y el traspaso Installer → Validator son explícitos', async () => {
  const f = fixture(); const gates: string[] = [];
  await workflow(f.state, f.engine, f.events, async stage => { gates.push(stage); return approve(); }, f.integrations);
  assert.deepEqual(gates, ['plan_approval', 'deployment_approval', 'final_approval']);
  const events = readFileSync(join(f.dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse as (line: string) => any);
  assert.ok(events.some(e => e.type === 'DELEGACIÓN' && e.from === 'INSTALLER' && e.to === 'VALIDATOR'));
  for (const event of events.filter(e => e.replyTo)) assert.ok(events.some(parent => parent.id === event.replyTo));
});

test('No instala ni navega antes de aprobar el ZIP; rechazo impide despliegue', async () => {
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async stage => stage === 'plan_approval' ? approve() : undefined, f.integrations);
  assert.equal(f.state.stage, 'deployment_approval'); assert.deepEqual(f.counts(), { installs: 0, visits: 0 });
  await workflow(f.state, f.engine, f.events, async () => ({ action: 'reject', feedback: '' }), f.integrations);
  assert.equal(f.state.stage, 'rejected'); assert.equal(f.counts().installs, 0);
});

test('Un ZIP alterado invalida la aprobación', async () => {
  const f = fixture();
  await assert.rejects(workflow(f.state, f.engine, f.events, async stage => {
    if (stage === 'deployment_approval') writeFileSync(f.state.artifact!.path, 'alterado');
    return approve();
  }, f.integrations), /ZIP cambió/);
  assert.equal(f.counts().installs, 0);
});

test('Cambiar el destino entre aprobación e instalación no autoriza otro host', async () => {
  const f = fixture(); const original = f.engine.call.bind(f.engine);
  f.engine.call = async (role, job, input, capabilities) => {
    if (job === 'install') f.state.target.url = 'https://otro.example.test';
    return original(role, job, input, capabilities);
  };
  await assert.rejects(workflow(f.state, f.engine, f.events, approve, f.integrations), /destino/);
  assert.equal(f.counts().installs, 0);
});

test('Las mejoras requieren otra aprobación del plan', async () => {
  const f = fixture(); let gates = 0;
  await workflow(f.state, f.engine, f.events, async () => ++gates === 1 ? { action: 'improve', feedback: 'Ajustar texto' } : undefined, f.integrations);
  assert.equal(f.state.version, 2); assert.equal(f.state.approvedPlan, undefined); assert.equal(f.counts().installs, 0);
});

test('No acepta una validación que inventa evidencia', async () => {
  const f = fixture(); const original = f.engine.call.bind(f.engine);
  f.engine.call = async (role, job, input, capabilities) => {
    const output = await original(role, job, input, capabilities);
    if (job === 'validate') (output as { checks: { evidenceIds: string[] }[] }).checks[0].evidenceIds = ['inventada'];
    return output;
  };
  let final = 0;
  await workflow(f.state, f.engine, f.events, async stage => stage === 'final_approval' && ++final === 2 ? undefined : approve(), f.integrations);
  assert.equal(f.state.stage, 'final_approval');
});

test('Paquete MLP real con manifest y destinos custom; PHP inválido se rechaza', async () => {
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async stage => stage === 'plan_approval' ? approve() : undefined, f.integrations);
  const zip = unzipSync(readFileSync(f.state.artifact!.path));
  const manifest = strFromU8(zip['manifest.php']);
  assert.match(manifest, /\$manifest/); assert.match(manifest, /\$installdefs/); assert.match(manifest, /26\.2\.1/);
  assert.match(manifest, /'to' => 'custom\//); assert.ok(existsSync(join(f.dir, 'packages/1.0.1/pack.php')));
  assert.throws(() => validateFiles([{ path: 'src/custom/test.php', content: '<?php broken syntax' }]));
  assert.throws(() => validateFiles([{ path: 'src/custom/../config.php', content: '<?php' }]));
  assert.throws(() => validateFiles([{ path: 'src/modules/Accounts/test.php', content: '<?php' }]));
});

test('Catálogo oficial completo y lectura de referencias confinada', () => {
  assert.equal(catalog.length, 19); assert.match(readReference('skills/sugar-custom-field/SKILL.md'), /Vardef/);
  assert.throws(() => readReference('../../package.json'));
  assert.throws(() => validatePlan({ ...fixturePlan, checks: [] }), /check web/);
});

test('API: multipart upgrade_zip, OAuth-Token e instalación GET con file_install', async () => {
  const f = fixture(); const calls: { url: string; method: string }[] = [];
  const delivery = await f.engine.call('DEV', 'implement', {});
  const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, delivery);
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    assert.equal(new Headers(init?.headers).get('OAuth-Token'), 'secret-token');
    if (init?.method === 'POST') {
      assert.ok(init.body instanceof FormData); assert.ok(init.body.get('upgrade_zip') instanceof Blob);
      return Response.json({ file_install: 'file-hash' });
    }
    return Response.json({ id: 'installed-id' });
  }) as typeof fetch;
  const api = new SugarApi(f.state.target, { accessToken: 'secret-token' }, fake);
  const receipt = await api.install(artifact, f.dir, f.events);
  assert.equal(receipt.id, 'installed-id');
  assert.match(calls[1].url, /Administration\/packages\/file-hash\/install$/); assert.equal(calls[1].method, 'GET');
  await api.install(artifact, f.dir, f.events); assert.equal(calls.length, 2);
  assert.ok(!readFileSync(join(f.dir, 'events.jsonl'), 'utf8').includes('secret-token'));
});

test('API: respuesta incierta no repite una instalación mutable', async () => {
  const f = fixture(); const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, await f.engine.call('DEV', 'implement', {}));
  let calls = 0;
  const fake = (async () => { calls++; if (calls === 1) return Response.json({ file_install: 'abc' }); throw new Error('timeout'); }) as typeof fetch;
  const api = new SugarApi(f.state.target, { accessToken: 'test' }, fake);
  await assert.rejects(api.install(artifact, f.dir, f.events), /Sin respuesta concluyente/);
  await assert.rejects(api.install(artifact, f.dir, f.events), /incierta/); assert.equal(calls, 4);
});

test('Credenciales ausentes no dejan un journal incierto que impida reanudar', async () => {
  const f = fixture(); const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, await f.engine.call('DEV', 'implement', {}));
  const api = new SugarApi(f.state.target, {});
  await assert.rejects(api.install(artifact, f.dir, f.events), /SUGAR_ACCESS_TOKEN/);
  assert.equal(existsSync(join(f.dir, `installation-${artifact.sha256}.json`)), false);
});

test('OAuth usa variables privadas y la API no expone la contraseña en los eventos', async () => {
  const f = fixture(); const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, await f.engine.call('DEV', 'implement', {}));
  let logins = 0;
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('oauth2/token')) {
      logins++; const body = JSON.parse(String(init?.body));
      assert.equal(body.password, 'private-pass'); assert.equal(body.platform, 'sdd_demo');
      return Response.json({ access_token: 'private-token' });
    }
    assert.equal(new Headers(init?.headers).get('OAuth-Token'), 'private-token');
    return Response.json(init?.method === 'POST' ? { file_install: 'hash' } : { id: 'id' });
  }) as typeof fetch;
  await new SugarApi(f.state.target, { username: 'user', password: 'private-pass' }, fake).install(artifact, f.dir, f.events);
  assert.equal(logins, 1);
  assert.doesNotMatch(readFileSync(join(f.dir, 'events.jsonl'), 'utf8'), /private-pass|private-token/);
});

test('Instalación rechazada por Sugar nunca produce recibo de éxito', async () => {
  const f = fixture(); const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, await f.engine.call('DEV', 'implement', {}));
  const fake = (async (_url: unknown, init?: RequestInit) => Response.json(init?.method === 'POST' ? { file_install: 'abc' } : { error: 'package_scanner', error_message: 'Código rechazado' }, { status: init?.method === 'POST' ? 200 : 422 })) as typeof fetch;
  await assert.rejects(new SugarApi(f.state.target, { accessToken: 'test' }, fake).install(artifact, f.dir, f.events), /422/);
  const journal = JSON.parse(readFileSync(join(f.dir, `installation-${artifact.sha256}.json`), 'utf8'));
  assert.notEqual(journal.status, 'installed');
});

test('La pantalla de identidad no cuenta como validación funcional de Sugar', async () => {
  const f = fixture();
  f.integrations.browse = async () => JSON.stringify({ url: 'https://login-us-west-2.service.sugarcrm.com/', authenticationPage: true, result: 'Login visible' });
  let final = 0;
  await workflow(f.state, f.engine, f.events, async stage => stage === 'final_approval' && ++final === 2 ? undefined : approve(), f.integrations);
  assert.equal(f.state.stage, 'final_approval');
});

test('No acepta resultados sin video y entrega índice antes de la revisión humana', async () => {
  const f = fixture(); f.integrations.finishVideos = async () => [];
  let final = 0;
  await workflow(f.state, f.engine, f.events, async stage => {
    if (stage === 'final_approval') {
      assert.ok(existsSync(join(f.dir, 'validation-evidence.json')));
      if (++final === 2) return undefined;
    }
    return approve();
  }, f.integrations);
  assert.equal(f.state.stage, 'final_approval');
});

test('Conserva videos parciales si el agente validador falla', async () => {
  const f = fixture(); const original = f.engine.call.bind(f.engine);
  f.engine.call = async (role, job, input, capabilities) => {
    const output = await original(role, job, input, capabilities);
    if (job === 'validate') throw new Error('Falla después de observar');
    return output;
  };
  await assert.rejects(workflow(f.state, f.engine, f.events, approve, f.integrations), /Falla después/);
  const report = JSON.parse(readFileSync(join(f.dir, 'validation-evidence.json'), 'utf8'));
  assert.equal(report.videos[0].checkId, fixturePlan.checks[0].id);
});

test('El Dev recibe la autorización del plan y se detiene antes del despliegue', async () => {
  const f = fixture();
  const original = f.engine.call.bind(f.engine);
  let received = false;
  f.engine.call = async (role, job, input, capabilities) => {
    if (job === 'implement') {
      const payload = input as { workflowApproval: { planApproved: boolean; planHash: string; version: number } };
      assert.equal(payload.workflowApproval.planApproved, true);
      assert.equal(payload.workflowApproval.planHash, f.state.approvedPlan);
      assert.equal(payload.workflowApproval.version, f.state.version);
      received = true;
    }
    return original(role, job, input, capabilities);
  };
  await workflow(f.state, f.engine, f.events, async stage => stage === 'plan_approval' ? approve() : undefined, f.integrations);
  assert.ok(received);
  assert.equal(f.state.stage, 'deployment_approval');
  assert.equal(f.counts().installs, 0);
});

test('Installer y Validator reciben las aprobaciones verificadas del coordinador', async () => {
  const f = fixture();
  const original = f.engine.call.bind(f.engine);
  const seen: string[] = [];
  f.engine.call = async (role, job, input, capabilities) => {
    if (job === 'install' || job === 'validate') {
      const payload = input as { workflowApproval: { planApproved: boolean; deploymentApproved: boolean; deploymentHash: string } };
      assert.equal(payload.workflowApproval.planApproved, true);
      assert.equal(payload.workflowApproval.deploymentApproved, true);
      assert.equal(payload.workflowApproval.deploymentHash, f.state.approvedDeployment);
      seen.push(job);
    }
    return original(role, job, input, capabilities);
  };
  await workflow(f.state, f.engine, f.events, approve, f.integrations);
  assert.deepEqual(seen, ['install', 'validate']);
  assert.equal(f.state.stage, 'completed');
});

test('Conserva la causa de instalación aunque el agente absorba el error', async () => {
  const f = fixture();
  f.integrations.install = async () => { throw new Error('Sugar HTTP 422: plataforma inválida'); };
  const original = f.engine.call.bind(f.engine);
  f.engine.call = async (role, job, input, capabilities) => {
    if (job === 'install') {
      try { await capabilities!.install!(); } catch {}
      return { summary: 'Falló herramienta' } as any;
    }
    return original(role, job, input, capabilities);
  };
  await assert.rejects(workflow(f.state, f.engine, f.events, approve, f.integrations), /plataforma inválida/);
  assert.equal(f.state.stage, 'installation');
  assert.equal(f.state.receipt, undefined);
});

test('Preflight fallido evita llamar al agente instalador', async () => {
  const f = fixture();
  f.integrations.preflightInstall = async () => { throw new Error('Plataforma no registrada'); };
  const original = f.engine.call.bind(f.engine);
  f.engine.call = async (role, job, input, capabilities) => {
    assert.notEqual(job, 'install');
    return original(role, job, input, capabilities);
  };
  await assert.rejects(workflow(f.state, f.engine, f.events, approve, f.integrations), /Plataforma no registrada/);
  assert.equal(f.counts().installs, 0);
});

test('El log muestra aprobaciones del flujo y oculta cabeceras de autorización', () => {
  const f = fixture();
  f.events.emit('A', 'B', 'TEST', { workflowApproval: { deploymentApproved: true }, authorization: 'Bearer secreto' });
  const event = JSON.parse(readFileSync(join(f.dir, 'events.jsonl'), 'utf8').trim());
  assert.equal(event.data.workflowApproval.deploymentApproved, true);
  assert.equal(event.data.authorization, '[REDACTADO]');
});

test('Aprobar validación bloqueada pausa sin repetir el menú indefinidamente', async () => {
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async stage => stage === 'final_approval' ? undefined : approve(), f.integrations);
  f.state.validation!.checks[0].status = 'blocked';
  let prompts = 0;
  await workflow(f.state, f.engine, f.events, async () => { prompts++; return approve(); }, f.integrations);
  assert.equal(prompts, 1);
  assert.equal(f.state.stage, 'final_approval');
});

test('Reintentar validación no regenera ni reinstala el paquete', async () => {
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async stage => stage === 'final_approval' ? undefined : approve(), f.integrations);
  const artifact = f.state.artifact!.sha256;
  let prompts = 0;
  await workflow(f.state, f.engine, f.events, async () => ++prompts === 1 ? { action: 'retry', feedback: '' } : approve(), f.integrations);
  assert.equal(f.counts().installs, 1);
  assert.equal(f.state.artifact!.sha256, artifact);
  assert.equal(f.state.stage, 'completed');
});

test('Reconcilia instalación tras timeout sin repetir la petición mutable', async () => {
  const f = fixture();
  const artifact = buildPackage(f.dir, 'SDD_Test', '1.0.0', f.state.target, await f.engine.call('DEV', 'implement', {}));
  let installs = 0;
  const fake = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ file_install: 'abc' });
    if (String(url).endsWith('/installed')) return Response.json({ packages: {
      abc: { id: 'abc', name: artifact.packageId, version: artifact.version, status: 'installed' }
    } });
    installs++;
    throw new Error('timeout');
  }) as typeof fetch;
  const api = new SugarApi(f.state.target, { accessToken: 'test' }, fake);
  assert.equal((await api.install(artifact, f.dir, f.events)).id, 'abc');
  assert.equal((await api.install(artifact, f.dir, f.events)).id, 'abc');
  assert.equal(installs, 1);
});

test('Videos de un recorrido bloqueado se etiquetan como diagnóstico', async () => {
  const { evidenceSummary } = await import('../src/workflow.js');
  const f = fixture();
  await workflow(f.state, f.engine, f.events, async stage => stage === 'final_approval' ? undefined : approve(), f.integrations);
  f.state.validation!.checks[0].status = 'blocked';
  const report = evidenceSummary(f.state);
  assert.match(report.status, /incompleta/);
  assert.ok(report.videos.every(video => video.purpose.includes('diagnóstico')));
  assert.ok(report.pending.includes(f.state.validation!.checks[0].id));
});
