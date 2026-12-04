// TEMPORARY (watch-9 macOS diagnosis): removed before the PR leaves draft.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const libs = { tnb: path.join(repoRoot, 'lib', 'typescript.js'), stock: path.join(process.env.STOCK_LIB_DIR, 'typescript.js') };
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'diag9-'));
console.log('tmpdir', os.tmpdir(), 'realpath', fs.realpathSync(os.tmpdir()), 'native', fs.realpathSync.native(os.tmpdir()));
const run = (file, args) => { try { return execFileSync('node', [file, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }); } catch (e) { return (e.stdout ?? '') + (e.stderr ?? '') + `\n[exit ${e.status ?? e.signal}]`; } };

// 1. The witness's own driver, with the directory watchers listed.
const src = fs.readFileSync(path.join(repoRoot, 'tools', 'triage-external-edits.mjs'), 'utf8');
let d = eval('`' + src.match(/const WATCHREUSE_DRIVER = `([\s\S]*?)\n`;/)[1] + '\n`');
d = d.replace("stage('created-outside-import');", "console.log('dirWatchers', JSON.stringify(dirWatchers.map(w => [w[0], w[2]])));\nstage('created-outside-import');");
fs.writeFileSync(path.join(work, 'wr.mjs'), d);
for (const [k, lib] of Object.entries(libs)) console.log(`== watchreuse ${k}\n` + run(path.join(work, 'wr.mjs'), [lib, 'all']).split('\n').filter(l => !l.startsWith('view')).join('\n'));

// 2. The same project under the real ts.sys watchers: does the created outside import reach the program, and when?
fs.writeFileSync(path.join(work, 'real.mjs'), `
import { createRequire } from 'node:module';
import * as fs from 'node:fs'; import * as os from 'node:os'; import * as path from 'node:path';
const ts = createRequire(import.meta.url)(process.argv[2]);
const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'Diag-Real-'))), 'w', 'app');
fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.mkdirSync(path.join(dir, '..', 'lib'));
fs.writeFileSync(path.join(dir, 'src', 'out.ts'), "import { o } from '../../lib/o';\\nexport const m: number = o;\\n");
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['src'] }));
const watched = [];
const sys = { ...ts.sys, watchDirectory(p, cb, r, o) { watched.push([p, !!r]); return ts.sys.watchDirectory(p, cb, r, o); } };
let codes = [], reports = 0;
const host = ts.createWatchCompilerHost(path.join(dir, 'tsconfig.json'), {}, sys, ts.createEmitAndSemanticDiagnosticsBuilderProgram, d => codes.push(d.code), (d) => { if (d.code === 6194 || d.code === 6193) reports++; });
const w = ts.createWatchProgram(host);
console.log('initial', JSON.stringify(codes), 'watched', JSON.stringify(watched));
await new Promise(r => setTimeout(r, 1500));
codes = []; const t0 = Date.now(); const r0 = reports;
fs.writeFileSync(path.join(dir, '..', 'lib', 'o.ts'), 'export const o = 1;\\n');
while (Date.now() - t0 < 15000 && reports === r0) await new Promise(r => setTimeout(r, 100));
console.log(reports === r0 ? 'no rebuild in 15 s' : 'rebuilt after ' + (Date.now() - t0) + ' ms', JSON.stringify(codes));
w.close(); process.exit(0);
`);
for (const [k, lib] of Object.entries(libs)) console.log(`== real ${k}\n` + run(path.join(work, 'real.mjs'), [lib]));

// 3. Raw fs.watch on a case-folded spelling of an existing mixed-case directory.
const mixed = path.join(fs.realpathSync(work), 'MixedCase');
fs.mkdirSync(mixed);
for (const recursive of [false, true]) {
	for (const spelled of [mixed, mixed.toLowerCase()]) {
		const events = [];
		let w;
		try { w = fs.watch(spelled, { recursive }, (e, f) => events.push(e + ':' + f)); }
		catch (e) { console.log(`fs.watch recursive=${recursive} ${spelled}: ${e.code}`); continue; }
		await new Promise(r => setTimeout(r, 300));
		fs.writeFileSync(path.join(mixed, `f-${recursive}-${spelled === mixed}.txt`), 'x');
		await new Promise(r => setTimeout(r, 2000));
		w.close();
		console.log(`fs.watch recursive=${recursive} ${spelled === mixed ? 'as-spelled' : 'lowercased'}: ${JSON.stringify(events)}`);
	}
}
