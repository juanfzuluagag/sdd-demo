import { timeouts } from './timeouts.js';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256 } from './workspace.js';
import type { BrowserAction, Target, VideoEvidence } from './contracts.js';

export type BrowserOptions = { username?: string; password?: string; stateFile?: string; executable?: string };
// CLI con argumentos separados: el modelo nunca construye comandos shell ni recibe secretos.
export class SugarBrowser {
  private started = false;
  private recording?: { checkId: string; path: string };
  private videos: VideoEvidence[] = [];

  // La grabación la gobierna el adaptador, no una decisión opcional del modelo.
  private async recordCheck(checkId: string) {
    if (this.recording?.checkId === checkId) return;
    await this.stopRecording();
    const folder = join(this.dir, 'evidence', 'videos'); mkdirSync(folder, { recursive: true });
    const path = join(folder, `${checkId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${randomUUID().slice(0, 8)}.mp4`);
    await this.command(['record', 'start', path, '--cursor']);
    this.recording = { checkId, path };
  }
  private async stopRecording() {
    if (this.recording) {
      await this.command(['record', 'stop']);
      const { checkId, path } = this.recording;
      const bytes = readFileSync(path);
      if (!bytes.length) throw new Error('El video de validación está vacío');
      this.videos.push({ checkId, path, bytes: bytes.length, sha256: sha256(bytes), simulated: false });
      this.recording = undefined;
    }
  }
  async finishVideos(): Promise<VideoEvidence[]> {
    await this.stopRecording();
    // Entregar solo los videos de esta ronda, nunca reutilizar evidencia anterior.
    return this.videos.splice(0);
  }
  private refs = new Set<string>();
  private readonly session = `sdd-${randomUUID().slice(0, 12)}`;
  constructor(private dir: string, private options: BrowserOptions = {}) {}
  private async command(args: string[]): Promise<Record<string, unknown>> {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG, AGENT_BROWSER_DEFAULT_TIMEOUT: String(timeouts.browser) };
    return new Promise((resolve, reject) => {
      execFile(this.options.executable || 'agent-browser', ['--session', this.session, '--json', ...args],
        { env, timeout: timeouts.browser, maxBuffer: 256 * 1024 }, (error, stdout) => {
          // Error.message de execFile incluye argv: no propagar contraseñas colocadas con fill.
          if (error) { reject(new Error('Falló agent-browser; revisar sesión, autenticación o instalación del navegador')); return; }
          try {
            const value = JSON.parse(stdout);
            if (value.success === false) throw new Error('Comando de navegador rechazado');
            resolve(value.data ?? value);
          } catch { reject(new Error('Respuesta inválida de agent-browser')); }
        });
    });
  }
  private ref(value: string | null) {
    if (value && /^e\d+$/.test(value)) value = '@' + value;
    if (!value || !this.refs.has(value)) throw new Error('Usa una ref @eN del último snapshot');
    return value;
  }
  async act(action: BrowserAction, target: Target): Promise<string> {
    if (!this.started && action.action !== 'open') throw new Error('Abre primero la ruta aprobada');
    const expected = new URL(target.url);
    const permitted = (url: URL) => url.origin === expected.origin || (target.authOrigins ?? []).includes(url.origin);
    if (this.started && action.action !== 'open') {
      const before = new URL(String((await this.command(['get', 'url'])).url ?? ''));
      if (!permitted(before)) throw new Error('Origen no autorizado; no se introducirán credenciales');
      if (before.origin !== expected.origin && ['click', 'fill', 'select', 'press'].includes(action.action)) throw new Error('En el servicio de identidad usa login o solicita intervención humana');
    }
    if (this.started) await this.recordCheck(action.checkId);
    let result: unknown;
    if (action.action === 'open') {
      if (!action.route || !/^#[A-Za-z0-9_/?=&.-]*$/.test(action.route)) throw new Error('Ruta Sugar inválida');
      const args = !this.started && this.options.stateFile ? ['--state', this.options.stateFile] : [];
      if (!this.started) {
        await this.command([...args, 'open', 'about:blank']);
        this.started = true;
      }
      await this.command(['frame', 'main']);
      // Grabar antes de navegar para incluir la apertura y carga del check.
      await this.recordCheck(action.checkId);
      result = await this.command(['open', `${target.url}/${action.route}`]);
    } else if (action.action === 'frame') {
      result = await this.command(['frame', action.value === 'main' ? 'main' : this.ref(action.ref)]);
    } else if (action.action === 'login') {
      const usernameRef = this.ref(action.usernameRef), passwordRef = this.ref(action.passwordRef), submitRef = this.ref(action.submitRef);
      if (!this.options.username || !this.options.password) throw new Error('Faltan SUGAR_USERNAME/SUGAR_PASSWORD; para SSO utiliza SUGAR_BROWSER_STATE');
      // El usuario es visible en video; la contraseña solo se introduce en un campo enmascarado.
      const passwordType = await this.command(['get', 'attr', passwordRef, 'type']);
      if (passwordType.value !== 'password') throw new Error('Login detenido: el campo de contraseña no está enmascarado');
      // Los valores no se envían al modelo ni al log.
      await this.command(['fill', usernameRef, this.options.username]);
      await this.command(['fill', passwordRef, this.options.password]);
      await this.command(['wait', '1000']);
      await this.command(['click', submitRef]);
      result = { loginSubmitted: true, note: 'Confirma el resultado con un nuevo snapshot; MFA/SSO puede requerir al humano.' };
    } else if (action.action === 'wait') {
      result = await this.command(['wait', '5000']);
    } else if (action.action === 'snapshot') {
      result = await this.command(['snapshot']);
      this.refs = new Set([...JSON.stringify(result).matchAll(/(?:@|"|\b)(e\d+)\b/g)].map(match => `@${match[1]}`));
    } else if (action.action === 'screenshot') {
      const folder = join(this.dir, 'evidence'); mkdirSync(folder, { recursive: true });
      const path = join(folder, `${randomUUID()}.png`);
      await this.command(['screenshot', path]); result = { screenshot: path };
    } else if (action.action === 'press') {
      if (!['Enter', 'Tab', 'Escape'].includes(action.value ?? '')) throw new Error('Tecla no permitida');
      result = await this.command(['press', action.value!]);
    } else {
      const ref = this.ref(action.ref);
      if (action.action === 'click') result = await this.command(['click', ref]);
      else {
        if (action.value === null || action.value.length > 2000) throw new Error('Valor inválido');
        result = await this.command([action.action, ref, action.value]);
      }
    }
    const location = await this.command(['get', 'url']);
    const current = new URL(String(location.url ?? ''));
    if (!permitted(current) || (current.origin === expected.origin && !current.pathname.startsWith(expected.pathname))) throw new Error('La navegación salió del destino aprobado; requiere intervención humana');
    if (!['snapshot', 'screenshot'].includes(action.action)) this.refs.clear();
    return JSON.stringify({ url: current.origin === expected.origin ? current.href : current.origin + current.pathname, authenticationPage: current.origin !== expected.origin, result });
  }
  async close() {
    if (this.started) {
      try { await this.finishVideos(); }
      finally { try { await this.command(['close']); } finally { this.started = false; } }
    }
  }
}
