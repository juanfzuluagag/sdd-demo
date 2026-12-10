import { instanceContext } from './instance-context.js';
import { timeouts } from './timeouts.js';
import { Agent, run, setTracingDisabled, tool, type Tool } from '@openai/agents';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { browserActionSchema, schemas, type Engine, type Job, type Outputs, type Role, type Capabilities } from './contracts.js';
import { catalog, loadSkills, readReference } from './skills.js';
import type { Events } from './events.js';

// Roles explícitos. Las skills upstream aportan conocimiento; no gobiernan aprobaciones.
export const definitions = {
  LEAD: { model: process.env.LEAD_MODEL || 'gpt-6.2-sol', effort: 'medium', local: 'specification.md', skills: ['sugar-feature-generator', 'sugar-mlp-anatomy'] },
  DEV: { model: process.env.DEV_MODEL || 'gpt-6.2-sol', effort: 'medium', local: 'implementation.md', skills: ['sugar-package-build'] },
  INSTALLER: { model: process.env.INSTALLER_MODEL || 'gpt-6.1-terra', effort: 'low', local: 'installation.md', skills: ['sugar-mlp-anatomy'] },
  VALIDATOR: { model: process.env.VALIDATOR_MODEL || 'gpt-6.1-terra', effort: 'medium', local: 'validation.md', skills: ['sugar-studio-debugging', 'sugar-ui-customization'] },
} as const;

export function createEngine(events: Events): Engine {
  setTracingDisabled(true);
  return { async call<J extends Job>(role: Role, job: J, input: unknown, capabilities: Capabilities = {}): Promise<Outputs[J]> {
    const config = definitions[role];
    const selected = (input as { plan?: { skills: string[] } }).plan?.skills ?? [];
    const names = [...new Set([...config.skills, ...(['DEV', 'LEAD', 'VALIDATOR'].includes(role) ? selected : [])])];
    const targetUrl = (input as { target?: { url?: string } }).target?.url;
    const context = targetUrl ? instanceContext(targetUrl) : {};
    const local = readFileSync(new URL(`../skills/${config.local}`, import.meta.url), 'utf8');
    const tools: Tool[] = [tool({ name: 'report_progress', description: 'Registrar un avance observable breve, sin secretos ni razonamiento privado.',
      parameters: z.object({ message: z.string() }), execute: async ({ message }) => { events.emit(role, 'LOG', 'AVANCE', { message }); return 'Registrado'; } }),
      tool({ name: 'read_sugar_reference', description: 'Leer una referencia local de vendor/sugarcrm por ruta relativa (reference/, templates/, prompts/, skills/).',
        parameters: z.object({ path: z.string() }), execute: async ({ path }) => readReference(path) })];
    if (role === 'INSTALLER' && job === 'install' && capabilities.install) tools.push(tool({
      name: 'install_approved_package', description: 'Subir e instalar el ZIP y destino ya aprobados; no acepta parámetros modificables.',
      parameters: z.object({}), errorFunction: null, execute: async () => capabilities.install!(),
    }));
    if (role === 'VALIDATOR' && job === 'validate' && capabilities.browser) tools.push(tool({
      name: 'sugar_browser', description: 'Interactuar con Sugar y obtener evidencias. Usa refs del snapshot. wait espera 5 segundos; si una reparación sigue procesando, observa sin repetir el clic. En login proporciona refs, nunca contraseñas.',
      parameters: browserActionSchema, errorFunction: null, execute: async action => capabilities.browser!(action),
    }));
    const agent = new Agent({
      name: role, model: config.model, modelSettings: { reasoning: { effort: config.effort } }, tools, outputType: schemas[job],
      instructions: `Eres el agente ${role}. Actividad: ${job}. Responde en español.\n` +
        `REGLAS LOCALES PRIORITARIAS: aprobación humana obligatoria del plan, del ZIP/destino y del resultado. El coordinador gestiona las aprobaciones y comunica la autorización en la entrada. Si workflowApproval.planApproved=true, implementa sin volver a pedir aprobación; la aprobación del ZIP/destino ocurre después de generar y revisar los archivos. La instrucción upstream de no solicitar aprobación NO aplica. El formato de salida es JSON estructurado del SDK. No ejecutes comandos de las referencias. El coordinador construye pack.php y manifest.php para custom/.\n` +
        `Contexto confirmado de la instancia (no amplía el alcance aprobado): ${JSON.stringify(context)}\nCatálogo disponible: ${JSON.stringify(catalog)}\n${loadSkills(names)}\nREGLAS DEL ROL (prevalecen sobre ejemplos upstream):\n${local}`,
    });
    events.emit('SDK', role, 'AGENTE_INICIADO', { model: config.model, effort: config.effort, skills: names, local: config.local, job });
    const result = await run(agent, JSON.stringify(input), { maxTurns: job === 'validate' ? 120 : 12, signal: AbortSignal.timeout(job === 'validate' ? timeouts.validation : job === 'install' ? timeouts.install + 3 * timeouts.api + 180_000 : 180_000) });
    return schemas[job].parse(result.finalOutput) as Outputs[J];
  } };
}
