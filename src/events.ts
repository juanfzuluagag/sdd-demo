import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Un único escritor conserva el orden causal. El JSONL guarda el payload completo.
export class Events {
  constructor(readonly dir: string, private quiet = false) { mkdirSync(dir, { recursive: true }); }
  redact(text: string) {
    for (const key of ['OPENAI_API_KEY', 'SUGAR_USERNAME', 'SUGAR_PASSWORD', 'SUGAR_ACCESS_TOKEN']) {
      const secret = process.env[key];
      if (secret) text = text.split(secret).join('[REDACTADO]');
    }
    return text;
  }
  emit(from: string, to: string, type: string, data: unknown, replyTo?: string) {
    data = JSON.parse(JSON.stringify(data, (key, value) => /^(password|access_token|refresh_token|client_secret|authorization|OAuth-Token)$/i.test(key) ? '[REDACTADO]' : typeof value === 'string' ? this.redact(value) : value));
    const id = randomUUID();
    const event = { id, runId: this.dir, at: new Date().toISOString(), from, to, type, replyTo, data };
    const line = `${event.at} [${from} → ${to}] ${type} [${id.slice(0, 8)}]${replyTo ? ` responde=${replyTo.slice(0, 8)}` : ''}\n${JSON.stringify(data, null, 2)}\n`;
    appendFileSync(join(this.dir, 'events.jsonl'), JSON.stringify(event) + '\n');
    appendFileSync(join(this.dir, 'demo.log'), line);
    if (!this.quiet) process.stdout.write(line);
    return id;
  }
}
