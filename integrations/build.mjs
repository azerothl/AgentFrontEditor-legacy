import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = import.meta.dirname;
const guest = join(root, 'guest');
const target = 'wasm32-unknown-unknown';
const cargo = resolve(process.env.CARGO_HOME || join(homedir(), '.cargo'));
const flags = ['--remap-path-prefix=' + cargo + '=/cargo', '--remap-path-prefix=' + guest + '=/guest'];
execFileSync('cargo', ['build', '--locked', '--release', '--target', target, '--target-dir', 'target'], {
  cwd: guest, stdio: 'inherit', env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') }
});
const wasm = readFileSync(join(guest, 'target', target, 'release', 'fronteditor_handoff.wasm'));
const module = new WebAssembly.Module(wasm);
if (WebAssembly.Module.imports(module).length) throw new Error('Le module doit rester sans import.');
const os = join(root, 'akasha-os', 'fronteditor.aospkg');
const manifestPath = join(os, 'manifest.yaml');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.hash = createHash('sha256').update(wasm).digest('hex');
writeFileSync(join(root, 'akasha', 'fronteditor', 'plugin.wasm'), wasm);
writeFileSync(join(os, 'module.wasm'), wasm);
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(manifest.hash);
