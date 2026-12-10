import { z } from 'zod';

// Contratos v2: el plan contiene también el protocolo de validación web aprobado.
export const taskSchema = z.object({ id: z.string().min(1), description: z.string(), acceptance: z.array(z.string().min(1)).min(1) });
export const requestSchema = z.object({ objective: z.string().min(1), tasks: z.array(taskSchema).optional() });
export const checkSchema = z.object({
  id: z.string().min(1), taskId: z.string(), criterion: z.string(),
  route: z.string().regex(/^#[A-Za-z0-9_/?=&.-]*$/), steps: z.array(z.string()).min(1), expected: z.string(),
});
export const planSchema = z.object({
  objective: z.string(), summary: z.string(), tasks: z.array(taskSchema).min(1).max(6),
  skills: z.array(z.string()).min(1), checks: z.array(checkSchema).min(1),
});
export const reviewSchema = z.object({ approved: z.boolean(), needsReplan: z.boolean(), summary: z.string(), findings: z.array(z.string()) });
export const fileSchema = z.object({ path: z.string(), content: z.string() });
export const deliverySchema = z.object({ summary: z.string(), needsReplan: z.boolean(), files: z.array(fileSchema) });
export const validationSchema = z.object({ summary: z.string(), checks: z.array(z.object({
  id: z.string(), status: z.enum(['passed', 'failed', 'blocked']), details: z.string(), evidenceIds: z.array(z.string()),
})) });
export const schemas = { plan: planSchema, review: reviewSchema, implement: deliverySchema, install: z.object({ summary: z.string() }), validate: validationSchema };
export type Job = keyof typeof schemas;
export type Outputs = { [J in Job]: z.infer<(typeof schemas)[J]> };
export type Plan = Outputs['plan'];
export type Review = Outputs['review'];
export type Delivery = Outputs['implement'];
export type Role = 'LEAD' | 'DEV' | 'INSTALLER' | 'VALIDATOR';
export const browserActionSchema = z.object({
  checkId: z.string(), action: z.enum(['open', 'snapshot', 'click', 'fill', 'select', 'press', 'screenshot', 'login', 'wait', 'frame']),
  route: z.string().nullable(), ref: z.string().nullable(), value: z.string().nullable(),
  usernameRef: z.string().nullable(), passwordRef: z.string().nullable(), submitRef: z.string().nullable(),
});
export type BrowserAction = z.infer<typeof browserActionSchema>;
export type Observation = { id: string; checkId: string; action: string; result: string };
export type Capabilities = {
  install?: () => Promise<InstallReceipt>;
  browser?: (action: BrowserAction) => Promise<Observation>;
};
export interface Engine { call<J extends Job>(role: Role, job: J, input: unknown, capabilities?: Capabilities): Promise<Outputs[J]>; }
export type Target = { url: string; version: string; flavor: string; apiVersion: string; authOrigins?: string[] };
export type Artifact = { path: string; sha256: string; packageId: string; version: string; files: string[] };
export type InstallReceipt = { id: string; sha256: string; target: string; simulated: boolean };
export type VideoEvidence = { checkId: string; path: string; bytes: number; sha256: string; simulated: boolean };
export interface Integrations {
  preflightInstall?(): Promise<void>;
  install(artifact: Artifact, target: Target): Promise<InstallReceipt>;
  browse(action: BrowserAction, target: Target): Promise<string>;
  finishVideos(): Promise<VideoEvidence[]>;
  close(): Promise<void>;
}
