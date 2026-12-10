import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';
import PhpParser from 'php-parser';
import { strToU8, strFromU8, unzipSync, zipSync } from 'fflate';
import type { Artifact, Delivery, Target } from './contracts.js';

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const php = new PhpParser.Engine({ parser: { version: '8.3', suppressErrors: false } });
const phpValue = (value: unknown): string => {
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (Array.isArray(value)) return `[${value.map(phpValue).join(', ')}]`;
  if (value && typeof value === 'object') return `[${Object.entries(value).map(([key, v]) => `${phpValue(key)} => ${phpValue(v)}`).join(', ')}]`;
  return JSON.stringify(value);
};

// Verificación estática, no ejecución de PHP generado ni sustituto del Package Scanner.
export function validateFiles(files: Delivery['files']) {
  if (!files.length || files.length > 40) throw new Error('La entrega debe contener de 1 a 40 archivos');
  if (new Set(files.map(f => f.path)).size !== files.length) throw new Error('Rutas duplicadas');
  for (const file of files) {
    if (!/^src\/custom\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(php|js|hbs|css|json)$/.test(file.path) || file.path.includes('..')) throw new Error(`Ruta no permitida: ${file.path}`);
    if (Buffer.byteLength(file.content) > 200_000) throw new Error('Archivo demasiado grande');
    if (file.path.endsWith('.php')) {
      if (!file.content.trimStart().startsWith('<?php')) throw new Error(`Falta apertura PHP: ${file.path}`);
      php.parseCode(file.content, file.path);
    }
    if (file.path.endsWith('.js')) new Script(file.content, { filename: file.path });
    if (file.path.endsWith('.json')) JSON.parse(file.content);
  }
}

// Se genera un builder por paquete; no se ejecutan scripts aportados por un modelo.
const packScript = `<?php
/** Construye un MLP de personalizaciones custom/, sin modificar core. */
chdir(__DIR__);
$metadata = json_decode(file_get_contents('package.json'), true, 512, JSON_THROW_ON_ERROR);
$version = $argv[1] ?? trim(file_get_contents('version'));
if (!preg_match('/^\\d+\\.\\d+\\.\\d+$/', $version)) { throw new RuntimeException('Versión inválida'); }
if (!is_dir('releases')) { mkdir('releases'); }
$destination = 'releases/' . $metadata['id'] . '-' . $version . '.zip';
if (file_exists($destination)) { throw new RuntimeException('El ZIP ya existe'); }
$manifest = $metadata; $manifest['version'] = $version;
$installdefs = ['id' => $metadata['id'], 'copy' => []];
$zip = new ZipArchive();
if ($zip->open($destination, ZipArchive::CREATE | ZipArchive::EXCL) !== true) { throw new RuntimeException('No se pudo crear ZIP'); }
$files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator('src/custom', FilesystemIterator::SKIP_DOTS));
foreach ($files as $file) {
    if ($file->isLink()) { throw new RuntimeException('Enlace simbólico no permitido'); }
    if (!$file->isFile()) { continue; }
    $path = str_replace(DIRECTORY_SEPARATOR, '/', $file->getPathname());
    $zip->addFile($path, $path);
    $installdefs['copy'][] = ['from' => '<basepath>/' . $path, 'to' => substr($path, 4)];
}
$zip->addFromString('manifest.php', "<?php\\n\\$manifest = " . var_export($manifest, true) . ";\\n\\$installdefs = " . var_export($installdefs, true) . ";\\n");
$zip->close();
echo $destination . PHP_EOL;
`;

export function buildPackage(dir: string, packageId: string, version: string, target: Target, delivery: Delivery): Artifact {
  validateFiles(delivery.files);
  const root = join(dir, 'packages', version);
  mkdirSync(root, { recursive: true });
  const manifest = { id: packageId, name: packageId, description: delivery.summary, version, author: 'SDD Demo',
    type: 'module', is_uninstallable: 'true', published_date: new Date().toISOString().slice(0, 19).replace('T', ' '),
    acceptable_sugar_versions: { exact_matches: [target.version], regex_matches: [] }, acceptable_sugar_flavors: [target.flavor] };
  const installdefs = { id: packageId, copy: delivery.files.map(f => ({ from: `<basepath>/${f.path}`, to: f.path.slice(4) })) };
  const manifestCode = `<?php\n$manifest = ${phpValue(manifest)};\n$installdefs = ${phpValue(installdefs)};\n`;
  php.parseCode(manifestCode, 'manifest.php'); php.parseCode(packScript, 'pack.php');
  const entries: Record<string, Uint8Array> = { 'manifest.php': strToU8(manifestCode) };
  for (const file of delivery.files) {
    const path = join(root, file.path); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.content);
    entries[file.path] = strToU8(file.content);
  }
  writeFileSync(join(root, 'manifest.php'), manifestCode);
  writeFileSync(join(root, 'pack.php'), packScript);
  writeFileSync(join(root, 'version'), version + '\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest, null, 2));
  const bytes = zipSync(entries, { level: 6 });
  const path = join(root, `${packageId}-${version}.zip`);
  writeFileSync(path, bytes);
  return { path, sha256: sha256(bytes), packageId, version, files: Object.keys(entries) };
}
export function verifyArtifact(artifact: Artifact) {
  if (sha256(readFileSync(artifact.path)) !== artifact.sha256) throw new Error('El ZIP cambió después de su aprobación');
}

// Lee el ZIP real y coteja su contenido con la entrega antes de la revisión.
export function inspectArtifact(artifact: Artifact, delivery: Delivery) {
  verifyArtifact(artifact);
  const entries = unzipSync(readFileSync(artifact.path));
  const expected = ['manifest.php', ...delivery.files.map(file => file.path)].sort();
  if (JSON.stringify(Object.keys(entries).sort()) !== JSON.stringify(expected)) throw new Error('Inventario ZIP distinto de la entrega');
  for (const file of delivery.files) {
    if (strFromU8(entries[file.path]) !== file.content) throw new Error('Contenido ZIP distinto de la entrega: ' + file.path);
  }
  return { sha256Verified: true, sourcesMatch: true, files: expected, manifest: strFromU8(entries['manifest.php']) };
}
