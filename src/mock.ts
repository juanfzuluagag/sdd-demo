import { schemas, type Engine, type Job, type Outputs, type Plan, type Integrations, type Role, type Capabilities } from './contracts.js';

// Fixture explícita: el flujo y ZIP son reales; GPT, instalación y web son simulados.
export const fixturePlan: Plan = {
  objective: 'Mostrar un texto de demo en el idioma español de Accounts', summary: 'Fixture Sugar: extensión aditiva de idioma, sin cambiar datos.',
  skills: ['sugar-application-language'], tasks: [{ id: 'T1', description: 'Personalizar etiqueta de Accounts', acceptance: ['AC-01: la etiqueta de Accounts muestra Cuentas SDD'] }],
  checks: [{ id: 'WEB-01', taskId: 'T1', criterion: 'AC-01: la etiqueta de Accounts muestra Cuentas SDD', route: '#Accounts', steps: ['Abrir Accounts en español', 'Observar etiqueta del módulo'], expected: 'Cuentas SDD' }],
};
export function createMockEngine(): Engine {
  return { async call<J extends Job>(_role: Role, job: J, input: unknown, capabilities?: Capabilities): Promise<Outputs[J]> {
    let output: unknown;
    if (job === 'plan') output = fixturePlan;
    if (job === 'review') output = { approved: true, needsReplan: false, summary: 'Revisión simulada del paquete', findings: [] };
    if (job === 'implement') output = { summary: 'Etiqueta simulada en Accounts', needsReplan: false, files: [{
      path: 'src/custom/Extension/application/Ext/Language/es_ES.sdd.php',
      content: "<?php\n// Etiqueta específica de esta demostración.\n$app_list_strings['moduleList']['Accounts'] = 'Cuentas SDD';\n",
    }] };
    if (job === 'install') { await capabilities!.install!(); output = { summary: 'Instalación SIMULADA confirmada por herramienta' }; }
    if (job === 'validate') {
      const plan = (input as { plan: Plan }).plan;
      const checks = [];
      for (const check of plan.checks) {
        const evidenceIds: string[] = [];
        for (const action of ['open', 'snapshot', 'screenshot'] as const) {
          const evidence = await capabilities!.browser!({ checkId: check.id, action, route: check.route, ref: null, value: null, usernameRef: null, passwordRef: null, submitRef: null });
          evidenceIds.push(evidence.id);
        }
        checks.push({ id: check.id, status: 'passed', details: 'Resultado SIMULADO', evidenceIds });
      }
      output = { summary: 'Validación web SIMULADA', checks };
    }
    return schemas[job].parse(output) as Outputs[J];
  } };
}
export const mockIntegrations = (): Integrations => {
  const checks = new Set<string>();
  return ({
  async install(artifact, target) { return { id: 'MOCK-INSTALL', sha256: artifact.sha256, target: target.url, simulated: true }; },
  async browse(action, target) { checks.add(action.checkId); return JSON.stringify({ url: target.url + '/' + action.route, authenticationPage: false, result: `SIMULADO ${action.action}: Cuentas SDD; no se abrió Sugar` }); },
  async finishVideos() { return [...checks].map(checkId => ({ checkId, path: 'SIMULADO:sin-video-real', bytes: 0, sha256: '', simulated: true })); },
  async close() {},
});
};
