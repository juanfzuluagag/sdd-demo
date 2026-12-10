import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, basename } from 'node:path';
import { type Artifact, type Delivery, type Engine, type InstallReceipt, type Integrations, type Job, type Observation, type Outputs, type Plan, type Role, type Target, type VideoEvidence } from './contracts.js';
import { Events } from './events.js';
import { buildPackage, sha256, verifyArtifact, inspectArtifact } from './workspace.js';
import { loadSkills } from './skills.js';

export type Stage = 'plan' | 'plan_approval' | 'implementation' | 'review' | 'deployment_approval' | 'installation' | 'validation' | 'final_approval' | 'completed' | 'rejected' | 'blocked';
export type Decision = { action: 'approve' | 'reject' | 'improve' | 'retry'; feedback: string };
export type AskHuman = (stage: Stage) => Promise<Decision | undefined>;
export type State = {
  schemaVersion: 2; mode: 'live' | 'mock'; target: Target; request: unknown; stage: Stage; version: number;
  attempts: number; calls: number; feedback: string; plan?: Plan; review?: Outputs['review']; delivery?: Delivery;
  approvedPlan?: string; artifact?: Artifact; approvedDeployment?: string; receipt?: InstallReceipt;
  videos?: VideoEvidence[]; validation?: Outputs['validate']; observations: Observation[]; error?: string;
};
export const hashPlan = (plan: Plan) => sha256(JSON.stringify(plan));
export const deploymentHash = (s: State) => sha256(JSON.stringify({ target: s.target, artifact: s.artifact, plan: s.approvedPlan }));
export function loadState(dir: string): State {
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  if (state.schemaVersion !== 2) throw new Error('Ejecución anterior al flujo SugarCRM; inicia una nueva');
  return state;
}
export function validatePlan(plan: Plan) {
  loadSkills(plan.skills);
  for (const list of [plan.tasks, plan.checks]) if (new Set(list.map(x => x.id)).size !== list.length) throw new Error('IDs duplicados en el plan');
  const expected = plan.tasks.flatMap(task => task.acceptance.map(criterion => `${task.id}:${criterion}`)).sort();
  const actual = plan.checks.map(check => `${check.taskId}:${check.criterion}`).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('Debe existir exactamente un check web por criterio');
}
export function validationPassed(s: State) {
  const checks = s.validation?.checks ?? [];
  return s.plan!.checks.length === checks.length && s.plan!.checks.every(check => {
    const videos = (s.videos ?? []).filter(video => video.checkId === check.id);
    if (!videos.length || !videos.every(video => {
      if (s.mode === 'mock') return video.simulated;
      if (video.simulated || video.bytes <= 0) return false;
      try { const bytes = readFileSync(video.path); return bytes.length === video.bytes && sha256(bytes) === video.sha256; } catch { return false; }
    })) return false;
    const matches = checks.filter(result => result.id === check.id);
    if (matches.length !== 1 || matches[0].status !== 'passed') return false;
    const ids = matches[0].evidenceIds;
    const evidence = s.observations.filter(o => ids.includes(o.id) && o.checkId === check.id);
    return ids.every(id => evidence.some(o => o.id === id)) && ['open', 'snapshot', 'screenshot'].every(action => evidence.some(o => {
      if (o.action !== action) return false;
      if (action === 'open') return true;
      try { const data = JSON.parse(o.result); return !data.authenticationPage && new URL(data.url).origin === new URL(s.target.url).origin; } catch { return false; }
    }));
  });
}

// ORQUESTACIÓN SUGAR: Lead → humano → Dev → Lead → humano → Installer → Validator → humano.
// Las aprobaciones vinculan versión, ZIP y destino. Ningún agente puede sustituirlas.
export async function workflow(s: State, engine: Engine, events: Events, ask: AskHuman, integrations: Integrations) {
  const save = () => { writeFileSync(join(events.dir, 'state.tmp'), JSON.stringify(s, null, 2)); renameSync(join(events.dir, 'state.tmp'), join(events.dir, 'state.json')); };
  const replan = (feedback: string) => { s.feedback = feedback; s.stage = 'plan'; s.attempts = 0; s.approvedPlan = undefined; s.approvedDeployment = undefined; };
  async function send<J extends Job>(from: string, to: Role, job: J, payload: unknown, capabilities?: Parameters<Engine['call']>[3]): Promise<Outputs[J]> {
    s.calls++; save();
    const id = events.emit(from, to, 'DELEGACIÓN', { job, version: s.version, payload });
    events.emit('COORDINADOR', to, 'ENTRADA_ENTREGADA', { job }, id);
    const result = await engine.call(to, job, payload, capabilities);
    events.emit(to, from, 'RESULTADO', result, id); return result;
  }
  save();
  try {
    while (!['completed', 'rejected', 'blocked'].includes(s.stage)) {
      if (s.calls >= 30) { s.stage = 'blocked'; s.error = 'Límite de llamadas alcanzado'; break; }
      if (s.stage === 'plan') {
        s.version++;
        s.plan = await send('HUMANO', 'LEAD', 'plan', { request: s.request, target: s.target, previousPlan: s.plan, feedback: s.feedback });
        validatePlan(s.plan); s.stage = 'plan_approval';
      } else if (['plan_approval', 'deployment_approval', 'final_approval'].includes(s.stage)) {
        events.emit('COORDINADOR', 'HUMANO', 'APROBACIÓN_REQUERIDA', { stage: s.stage, plan: s.plan, target: s.target, artifact: s.artifact, review: s.review, validation: s.validation, videos: s.videos });
        save(); const decision = await ask(s.stage);
        if (!decision) { events.emit('COORDINADOR', 'HUMANO', 'PAUSADO', { resume: events.dir }); return s; }
        events.emit('HUMANO', 'COORDINADOR', 'DECISIÓN', { ...decision, version: s.version, artifact: s.artifact?.sha256 });
        if (decision.action === 'retry') {
          if (s.stage !== 'final_approval') throw new Error('Solo se puede reintentar desde la revisión final');
          // Conservar el informe anterior; reintentar pruebas no regenera ni reinstala el ZIP.
          writeFileSync(join(events.dir, `validation-before-retry-${Date.now()}.json`), JSON.stringify({ validation: s.validation, videos: s.videos, observations: s.observations }, null, 2));
          s.stage = 'validation';
        }
        else if (decision.action === 'reject') s.stage = 'rejected';
        else if (decision.action === 'improve') replan(decision.feedback);
        else if (s.stage === 'plan_approval') { s.approvedPlan = hashPlan(s.plan!); s.stage = 'implementation'; }
        else if (s.stage === 'deployment_approval') {
          if (!s.review?.approved || s.review.needsReplan) throw new Error('El Lead no aprobó el paquete');
          verifyArtifact(s.artifact!); s.approvedDeployment = deploymentHash(s); s.stage = 'installation';
        } else if (validationPassed(s)) s.stage = 'completed';
        else {
          events.emit('COORDINADOR', 'HUMANO', 'ACEPTACIÓN_NO_APLICADA', { reason: 'No se puede aprobar: hay checks fallidos/bloqueados o falta evidencia. Ejecución pausada. Reanuda y elige reintentar validación, mejoras o rechazar.' });
          save(); return s;
        }
      } else if (s.stage === 'implementation') {
        if (!s.plan || hashPlan(s.plan) !== s.approvedPlan) throw new Error('El plan cambió o no está aprobado');
        if (s.attempts >= 3) { s.stage = 'blocked'; s.error = 'Máximo de tres entregas alcanzado'; break; }
        s.attempts++;
        s.artifact = undefined; s.approvedDeployment = undefined; s.receipt = undefined; s.validation = undefined; s.observations = []; s.videos = [];
        s.delivery = await send('LEAD', 'DEV', 'implement', { plan: s.plan, target: s.target, feedback: s.feedback, workflowApproval: { planApproved: true, planHash: s.approvedPlan, version: s.version, scope: 'Generar archivos locales del plan aprobado. La instalación requiere otra aprobación posterior.' } });
        if (s.delivery.needsReplan) { replan(s.delivery.summary); save(); continue; }
        try { s.artifact = buildPackage(events.dir, `SDD_${basename(events.dir).replace(/[^A-Za-z0-9_]/g, '_')}`, `1.0.${s.attempts}`, s.target, s.delivery); }
        catch (error) { s.feedback = `Validación estática: ${(error as Error).message}`; events.emit('BUILDER', 'DEV', 'ENTREGA_RECHAZADA', { reason: s.feedback }); save(); continue; }
        s.stage = 'review';
      } else if (s.stage === 'review') {
        if (!s.plan || hashPlan(s.plan) !== s.approvedPlan) throw new Error('Plan de revisión no aprobado');
        const inspection = inspectArtifact(s.artifact!, s.delivery!);
        s.review = await send('DEV', 'LEAD', 'review', { plan: s.plan, delivery: s.delivery, artifact: s.artifact, target: s.target, inspection,
          workflowApproval: { planApproved: true, planHash: s.approvedPlan, version: s.version },
          reviewScope: 'Revisión estática previa al despliegue. Aprobación humana del ZIP, instalación y pruebas web están pendientes por diseño; no son defectos de esta entrega.' });
        if (s.review.needsReplan) replan(JSON.stringify(s.review));
        else if (s.review.approved) s.stage = 'deployment_approval';
        else { s.feedback = JSON.stringify(s.review); s.stage = 'implementation'; }
      } else if (s.stage === 'installation') {
        const guard = () => {
          if (!s.artifact || s.approvedDeployment !== deploymentHash(s) || !s.plan || s.approvedPlan !== hashPlan(s.plan)) throw new Error('El ZIP, el plan o el destino no coincide con la aprobación');
          verifyArtifact(s.artifact);
        };
        guard();
        // Detectar errores de acceso antes de gastar una llamada al modelo.
        await integrations.preflightInstall?.();
        let installationError: Error | undefined;
        await send('LEAD', 'INSTALLER', 'install', { artifact: s.artifact, target: s.target, review: s.review, workflowApproval: { planApproved: true, deploymentApproved: true, deploymentHash: s.approvedDeployment, artifactSha256: s.artifact!.sha256, target: s.target.url, scope: 'Instalar ahora mediante install_approved_package; aprobación humana ya verificada.' } }, { install: async () => {
          guard();
          try {
            s.receipt ??= await integrations.install(s.artifact!, s.target);
          } catch (error) {
            installationError = new Error(events.redact((error as Error).message));
            events.emit('SUGAR_API', 'COORDINADOR', 'ERROR_HERRAMIENTA', { message: installationError.message });
            throw installationError;
          }
          if (s.receipt.sha256 !== s.artifact!.sha256 || s.receipt.target !== s.target.url || s.receipt.simulated !== (s.mode === 'mock')) throw new Error('Recibo de instalación no coincide');
          save(); events.emit('SUGAR_API', 'INSTALLER', 'INSTALACIÓN_CONFIRMADA', s.receipt); return s.receipt;
        } });
        if (installationError) throw installationError;
        if (!s.receipt) throw new Error('El instalador no ejecutó la herramienta; no hay instalación confirmada');
        s.stage = 'validation';
      } else if (s.stage === 'validation') {
        if (!s.plan || hashPlan(s.plan) !== s.approvedPlan || !s.receipt || s.receipt.simulated !== (s.mode === 'mock') || s.receipt.target !== s.target.url || s.receipt.sha256 !== s.artifact?.sha256 || s.approvedDeployment !== deploymentHash(s)) throw new Error('Validación sin instalación aprobada');
        const previousValidation = s.validation;
        s.observations = []; s.videos = []; s.validation = undefined;
        try {
        s.validation = await send('INSTALLER', 'VALIDATOR', 'validate', { plan: s.plan, target: s.target, receipt: s.receipt, artifact: s.artifact, integrityVerified: true, hashExplanation: 'artifact.sha256 y receipt.sha256 identifican los bytes del ZIP y ya fueron cotejados por el coordinador. deploymentHash es un hash compuesto del destino, artefacto y plan; no debe coincidir con el SHA del ZIP.', installationConfirmed: true, videoPolicy: 'El adaptador graba y entrega los videos al coordinador al finalizar. Evalúa los checks con observaciones reales; no bloquees por no recibir IDs de videos durante las acciones.', previousValidation: previousValidation ? { summary: previousValidation.summary, note: 'Historial de diagnóstico, no evidencia reutilizable. No cites IDs de rondas anteriores.' } : undefined, workflowApproval: { planApproved: true, deploymentApproved: true, deploymentHash: s.approvedDeployment, scope: 'Ejecutar los checks del plan aprobado y grabar evidencias. La aceptación humana final ocurre después.' } }, { browser: async action => {
          const check = s.plan!.checks.find(c => c.id === action.checkId);
          if (!check || (action.action === 'open' && action.route !== check.route)) throw new Error('Check o ruta fuera del plan aprobado');
          const id = events.emit('VALIDATOR', 'BROWSER', 'ACCIÓN_WEB', action);
          const observation = { id: randomUUID(), checkId: check.id, action: action.action, result: await integrations.browse(action, s.target) };
          s.observations.push(observation); save(); events.emit('BROWSER', 'VALIDATOR', 'EVIDENCIA_WEB', observation, id); return observation;
        } });
        } finally {
          // Finalizar antes de pedir aceptación, incluso si el agente falla.
          s.videos = await integrations.finishVideos();
          save();
          const evidence = evidenceSummary(s);
          writeFileSync(join(events.dir, 'validation-evidence.json'), JSON.stringify({ ...evidence, validation: s.validation, observations: s.observations }, null, 2));
          events.emit('BROWSER', 'HUMANO', 'VIDEOS_DE_VALIDACIÓN', evidence);
        }
        s.stage = 'final_approval';
      }
      s.error = undefined;
      save();
    }
    save(); events.emit('COORDINADOR', 'HUMANO', 'FIN', { status: s.stage, error: s.error }); return s;
  } catch (error) { s.error = events.redact((error as Error).message); save(); events.emit('COORDINADOR', 'HUMANO', 'ERROR', { stage: s.stage, message: s.error }); throw new Error(s.error); }
  finally { await integrations.close().catch(() => events.emit('BROWSER', 'LOG', 'CIERRE_PENDIENTE', {})); }
}

// Los archivos de video no son por sí solos evidencia de aceptación.
export function evidenceSummary(s: State) {
  const accepted = !!s.plan && validationPassed(s);
  return {
    status: accepted ? 'validación completada; pendiente de aceptación humana' : 'validación incompleta; videos de diagnóstico',
    videos: (s.videos ?? []).map(video => ({
      ...video,
      purpose: accepted ? 'evidencia de validación' : 'diagnóstico, no acredita aceptación',
      checkStatus: s.validation?.checks.find(check => check.id === video.checkId)?.status ?? 'not_executed',
    })),
    pending: s.plan?.checks.filter(check => s.validation?.checks.find(result => result.id === check.id)?.status !== 'passed').map(check => check.id) ?? [],
  };
}
