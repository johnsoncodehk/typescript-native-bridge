#!/usr/bin/env node
/**
 * A program that nobody has any more is collected, with its host, while other
 * programs with the same files live on. No API tells that a program is done
 * with: a tool that makes one for each package of a repository only drops it.
 *
 * TNB gives two programs the same SourceFile where the text and the options are
 * the same, as a document registry does. If such a file leads to the program
 * that it was made for, the longest living program keeps all the others.
 *
 * Also the trees: a dropped program's nodes must go with it. The heap is
 * compared with what it was before the packages.
 *
 * And the programs of a watch that an edit replaces, when one edit follows the
 * other (a linter that fixes, a test): what a WeakRef leads to stays until the
 * job ends, so a program that looks at each one before it keeps them all. The
 * collection is in the job of the edit, and counts the edited file's objects.
 *
 * Usage: node tools/triage-dropped-programs.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

if (!global.gc) process.exit(spawnSync(process.execPath, ['--expose-gc', import.meta.filename], { stdio: 'inherit' }).status ?? 1);

const ts = createRequire(import.meta.url)('../lib/typescript.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-dropped-programs-')));
const PACKAGES = 6, FILES = 40;
const write = (name, text) => {
	fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
	fs.writeFileSync(path.join(root, name), text);
};
write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es5'], module: 'esnext', moduleResolution: 'bundler' }, include: ['*/*'] }));
const body = Array.from({ length: 60 }, (_, i) => `export function g${i}(a: number, b: string) { const c = { a, b, k: [a, 1, 2, 3] }; return c.k.map(x => x + b.length + ${i}); }\n`).join('');
for (let p = 0; p < PACKAGES; p++) {
	write(`p${p}/tsconfig.json`, JSON.stringify({ extends: '../tsconfig.json', include: ['.'] }));
	for (let f = 0; f < FILES; f++) write(`p${p}/f${f}.ts`, body);
}
const programOf = config => {
	const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(root, config), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const host = ts.createCompilerHost(options);
	return { host, program: ts.createProgram(fileNames, options, host) };
};
const collect = async () => {
	for (let i = 0; i < 3; i++) {
		global.gc();
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	return process.memoryUsage().heapUsed / 1e6;
};
/** Like a linter: a checker, and every node of every file. Nothing of it is left on the stack. */
function visit(config) {
	const { host, program } = programOf(config);
	const checker = program.getTypeChecker();
	for (const name of program.getRootFileNames()) {
		const file = program.getSourceFile(name), walk = node => ts.forEachChild(node, walk);
		walk(file);
		checker.getTypeAtLocation(file.statements[0].name);
	}
	return [new WeakRef(host), new WeakRef(program)];
}

/** The most objects of the edited file that are there after an edit. */
async function type(edits) {
	const main = path.join(root, 'p0/f0.ts'), nothing = () => ({ close() {} });
	let text = body, changed, gone = 0, most = 0;
	const nameOf = file => ts.sys.useCaseSensitiveFileNames ? path.resolve(file) : path.resolve(file).toLowerCase(), isMain = file => nameOf(file) === nameOf(main);
	const system = { ...ts.sys, watchDirectory: nothing, setTimeout: undefined, clearTimeout: undefined, watchFile: (file, callback) => (isMain(file) && (changed = callback), nothing()) };
	const host = ts.createWatchCompilerHost(path.join(root, 'p0/tsconfig.json'), { noEmit: true }, system, ts.createAbstractBuilder, () => {}, () => {});
	const { readFile } = host;
	host.readFile = (file, ...rest) => isMain(file) ? text : readFile(file, ...rest);
	host.afterProgramCreate = () => {};
	const watch = ts.createWatchProgram(host), registry = new FinalizationRegistry(() => gone++);
	const edit = i => {
		text = `${body}export const own${i} = ${i};\n`;
		changed(main, ts.FileWatcherEventKind.Changed);
		const file = watch.getProgram().getProgram().getSourceFile(main);
		if (!file.text.includes(`own${i}`)) throw new Error('the program is not of the last edit');
		registry.register(file, i);
	};
	for (let i = 1; i <= edits; i++) {
		edit(i);
		global.gc();
		await new Promise(resolve => setImmediate(resolve));
		most = Math.max(most, i - gone);
	}
	watch.close();
	return most;
}

let failed = 0;
const check = (name, ok, got) => {
	if (!ok) failed++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got}`);
};
try {
	const whole = programOf('tsconfig.json').program;
	const files = whole.getSourceFiles().length, before = await collect();
	const dropped = [];
	let peak = 0;
	for (let p = 0; p < PACKAGES; p++) {
		dropped.push(visit(`p${p}/tsconfig.json`));
		peak = Math.max(peak, process.memoryUsage().heapUsed / 1e6);
	}
	await collect();
	// The trees of a finished scan go after a pause.
	await new Promise(resolve => setTimeout(resolve, 5500));
	const after = await collect();
	const alive = index => dropped.filter(refs => refs[index].deref()).length;
	// The last one may be what the next program of its config goes on from.
	check(`hosts of ${PACKAGES} dropped programs that are still there`, alive(0) <= 1, alive(0));
	check(`dropped programs that are still there`, alive(1) <= 1, alive(1));
	check('heap that they leave, of what they took', after - before < (peak - before) / 3, `${Math.round(after - before)} of ${Math.round(peak - before)} MB`);
	check('the files of the program that stayed', whole.getSourceFiles().length === files, files);
	const most = await type(60);
	check('programs of 60 edits that are there at once', most < 10, most);
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
