import { timeouts } from './timeouts.js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Artifact, InstallReceipt, Target } from './contracts.js';
import { verifyArtifact } from './workspace.js';
import type { Events } from './events.js';

export function normalizeTarget(target: Target): Target {
  const url = new URL(target.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search) throw new Error('Sugar requiere una URL HTTPS sin credenciales ni query');
  if (!/^\d+\.\d+\.\d+$/.test(target.version)) throw new Error('Versión Sugar inválida');
  if (!['ENT', 'ULT', 'PRO', 'TEAM'].includes(target.flavor)) throw new Error('Edición Sugar inválida');
  if (!/^v11_(?:[89]|[1-9]\d)$/.test(target.apiVersion)) throw new Error('Se requiere API v11_8 o posterior');
  for (const origin of target.authOrigins ?? []) {
    const auth = new URL(origin);
    if (auth.protocol !== 'https:' || auth.origin !== origin) throw new Error('Origen de autenticación inválido');
  }
  url.hash = ''; target = { ...target, url: url.href.replace(/\/$/, '') };
  return target;
}
export type ApiOptions = { accessToken?: string; username?: string; password?: string; platform?: string };

// El token y las credenciales permanecen en este adaptador, fuera del contexto de GPT.
export class SugarApi {
  private token?: string;
  constructor(private target: Target, private credentials: ApiOptions, private request: typeof fetch = fetch) {
    this.target = normalizeTarget(target); this.token = credentials.accessToken;
  }
  async authenticate() {
    if (!this.token) {
      if (!this.credentials.username || !this.credentials.password) throw new Error('Define SUGAR_ACCESS_TOKEN o SUGAR_USERNAME y SUGAR_PASSWORD');
      const result = await this.call('oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        grant_type: 'password', client_id: 'sugar', client_secret: '', username: this.credentials.username,
        password: this.credentials.password, platform: this.credentials.platform || 'sdd_demo',
      }) }, false);
      if (typeof result.access_token !== 'string') throw new Error('Sugar no devolvió un access_token');
      this.token = result.access_token;
    }
  }
  private async call(path: string, init: RequestInit = {}, auth = true, timeout = timeouts.api): Promise<Record<string, unknown>> {
    if (auth) await this.authenticate();
    const headers = new Headers(init.headers); if (auth) headers.set('OAuth-Token', this.token!);
    let response: Response;
    try { response = await this.request(`${this.target.url}/rest/${this.target.apiVersion}/${path}`, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(timeout) }); }
    catch { throw new Error(`Sin respuesta concluyente de Sugar en ${path}; revisar el estado remoto antes de reintentar`); }
    let data: Record<string, unknown>;
    try { data = await response.json() as Record<string, unknown>; }
    catch { throw new Error(`Sugar HTTP ${response.status}: respuesta no JSON en ${path}; no se confirmó la operación`); }
    if (data.error_message === 'Invalid platform specified.') throw new Error('Sugar rechazó SUGAR_PLATFORM: registra la plataforma configurada en Admin > API Platforms. No se subió ni instaló el paquete.');
    if (!response.ok || data.error) throw new Error(`Sugar HTTP ${response.status}: ${String(data.error ?? 'error')} ${String(data.error_message ?? '')}`);
    return data;
  }
  async install(artifact: Artifact, dir: string, events: Events): Promise<InstallReceipt> {
    verifyArtifact(artifact);
    const journalPath = join(dir, `installation-${artifact.sha256}.json`);
    type Journal = { status: string; target: string; fileInstall?: string; id?: string };
    let journal: Journal = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')) : { status: 'new', target: this.target.url };
    const save = () => writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    if (journal.target !== this.target.url) throw new Error('El destino no coincide con el journal de instalación');
    if (journal.status === 'installed' && journal.id) return { id: journal.id, target: this.target.url, sha256: artifact.sha256, simulated: false };
    // Reconciliar por lectura: nunca repetir la instalación para averiguar su resultado.
    const reconcile = async () => {
      if (!journal.fileInstall) return undefined;
      const result = await this.call('Administration/packages/installed');
      const matches = Object.values(result.packages ?? {}).filter((p: any) =>
        p.id === journal.fileInstall && p.name === artifact.packageId && p.version === artifact.version && p.status === 'installed') as Array<{ id: string }>;
      if (matches.length !== 1) return undefined;
      journal.status = 'installed'; journal.id = matches[0].id; save();
      events.emit('SUGAR_API', 'COORDINADOR', 'INSTALACIÓN_RECONCILIADA', { id: journal.id, version: artifact.version });
      return { id: journal.id, target: this.target.url, sha256: artifact.sha256, simulated: false };
    };
    if (journal.status === 'installing') {
      const receipt = await reconcile().catch(() => undefined);
      if (receipt) return receipt;
    }
    // Tras un corte no repetimos operaciones mutables: el humano debe reconciliar Module Loader.
    if (['uploading', 'installing'].includes(journal.status)) throw new Error('Instalación interrumpida o incierta: revisar Module Loader; no se repetirá automáticamente');
    // Verificar credenciales antes de registrar una operación potencialmente mutable.
    await this.authenticate();
    if (!journal.fileInstall) {
      const form = new FormData(); form.set('upgrade_zip', new Blob([new Uint8Array(readFileSync(artifact.path))], { type: 'application/zip' }), basename(artifact.path));
      journal.status = 'uploading'; save();
      events.emit('INSTALLER', 'SUGAR_API', 'SUBIR_PAQUETE', { sha256: artifact.sha256, target: this.target.url });
      const uploaded = await this.call('Administration/packages', { method: 'POST', body: form });
      if (typeof uploaded.file_install !== 'string' || !uploaded.file_install) throw new Error('La subida no devolvió file_install');
      journal = { ...journal, status: 'uploaded', fileInstall: uploaded.file_install }; save();
    }
    journal.status = 'installing'; save();
    events.emit('INSTALLER', 'SUGAR_API', 'INSTALAR_PAQUETE', { fileInstall: journal.fileInstall, sha256: artifact.sha256 });
    let installed: Record<string, unknown>;
    try { installed = await this.call(`Administration/packages/${encodeURIComponent(journal.fileInstall!)}/install`, { method: 'GET' }, true, timeouts.install); }
    catch (error) {
      if ((error as Error).message.includes('Sin respuesta concluyente')) {
        const receipt = await reconcile().catch(() => undefined);
        if (receipt) return receipt;
      }
      throw error;
    }
    if (typeof installed.id !== 'string' || !installed.id) throw new Error('Instalación sin ID confirmado');
    journal.status = 'installed'; journal.id = installed.id; save();
    return { id: installed.id, target: this.target.url, sha256: artifact.sha256, simulated: false };
  }
}
