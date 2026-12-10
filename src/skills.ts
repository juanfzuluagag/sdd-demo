import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const vendorRoot = fileURLToPath(new URL('../vendor/sugarcrm/', import.meta.url));
export const catalog = readdirSync(resolve(vendorRoot, 'skills')).sort().map(name => {
  const text = readFileSync(resolve(vendorRoot, 'skills', name, 'SKILL.md'), 'utf8');
  return { name, description: text.match(/^description: (.+)$/m)?.[1] ?? name };
});
export function loadSkills(names: string[]) {
  return [...new Set(names)].map(name => {
    if (!catalog.some(skill => skill.name === name)) throw new Error(`Skill desconocida: ${name}`);
    return `\n## ${name}\n${readFileSync(resolve(vendorRoot, 'skills', name, 'SKILL.md'), 'utf8')}`;
  }).join('\n');
}
// Los recursos de una skill se consultan bajo demanda, conservando sus rutas upstream.
export function readReference(path: string) {
  const full = realpathSync(resolve(vendorRoot, path));
  if (!full.startsWith(realpathSync(vendorRoot) + sep) || !/\.(md|php|json)$/.test(full)) throw new Error('Referencia fuera del catálogo');
  return readFileSync(full, 'utf8').slice(0, 60_000);
}
