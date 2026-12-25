#!/usr/bin/env node
/**
 * A program does not keep the file objects that a host gave for its files, with their syntax trees.
 *
 * TypeScript 7 takes only the text of such a file and makes a tree of its own. The program kept the object to know whether the
 * host gives the same one again. `vue-tsc` gives an object for every .vue file: on a project of 3,000 files that was 60 MB
 * which nobody read, and one more full garbage collection in every run.
 *
 * It must still know the same object again. A host that gives it once more says that the file is as it was, so the program does
 * takes no other text for it; and a watch hears of each object that its program does not have any more.
 * What the programs answer is compared with stock TypeScript. The number of trees is not: a program of stock is made of them.
 *
 * Usage: STOCK_TSSERVER_PATH=<typescript@6 lib/tsserver.js> node tools/triage-host-trees-freed.mjs [lib directory]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--child') {
	const [libDir, dir] = process.argv.slice(3);
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const COUNT = 40, root = dir.replace(/\\/g, '/'), nameOf = i => `${root}/f${i}.ts`;
	const textOf = (i, type = 'number') => `${i ? `import { v${i - 1} } from "./f${i - 1}";\nexport const before: number = v${i - 1};\n` : ''}export const v${i}: ${type} = ${type === 'number' ? i : `"${i}"`};\n`;
	for (let i = 0; i < COUNT; i++) fs.writeFileSync(nameOf(i), '');
	fs.writeFileSync(`${root}/tsconfig.json`, JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler', noEmit: true }, include: ['*.ts'] }));
	const { options, fileNames: rootNames } = ts.getParsedCommandLineOfConfigFile(`${root}/tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
	const errorsOf = program => program.getSourceFiles().filter(f => f.fileName.startsWith(root)).flatMap(f => program.getSemanticDiagnostics(f)).map(d => `${path.basename(d.file.fileName)} TS${d.code}`);

	// A host as vue-tsc has one: its text is not the one on disk. It keeps nothing.
	const given = [], texts = new Map(rootNames.map((_, i) => [nameOf(i), textOf(i)]));
	const virtual = ts.createCompilerHost(options);
	const { getSourceFile } = virtual;
	virtual.getSourceFile = (name, ...rest) => {
		if (!texts.has(name)) return getSourceFile(name, ...rest);
		const file = ts.createSourceFile(name, texts.get(name), ts.ScriptTarget.ESNext, /*setParentNodes*/ true);
		given.push(new WeakRef(file));
		return file;
	};
	// One that knows its files again until it is told of an edit.
	const files = new Map(), keeping = { ...virtual, getSourceFile: (name, ...rest) => files.get(name) ?? files.set(name, virtual.getSourceFile(name, ...rest)).get(name) };
	const edits = {
		'nothing': () => {},
		'f0 is another file': () => { texts.set(nameOf(0), textOf(0, 'string')); files.delete(nameOf(0)); },
		'f0 is as it was, for this host': () => texts.set(nameOf(0), textOf(0)),
		'f0 is as it was': () => files.delete(nameOf(0)),
	};
	(async () => {
		const answers = {};
		let program = ts.createProgram({ rootNames, options, host: virtual });
		answers['one program'] = errorsOf(program);
		// What a WeakRef leads to stays until the job that made it is done.
		await new Promise(done => setTimeout(done, 10));
		global.gc();
		const kept = given.filter(file => file.deref()).length;
		if (program.getSourceFiles().length < COUNT) throw new Error('the program has lost its files');

		program = undefined;
		for (const [edit, make] of Object.entries(edits)) {
			make();
			program = ts.createProgram({ rootNames, options, host: keeping, oldProgram: program });
			answers[edit] = errorsOf(program);
		}
		// A host that is told of each file that the next program does not have, as the one of a watch.
		const released = [];
		keeping.onReleaseOldSourceFile = file => released.push(`${path.basename(file.fileName)}, ${files.get(file.fileName) === file ? 'the object' : 'another object'}`);
		program = ts.createProgram({ rootNames, options, host: keeping, oldProgram: program });
		ts.createProgram({ rootNames: [nameOf(0), nameOf(1)], options, host: keeping, oldProgram: program });
		answers['files that the last program does not have'] = released.sort();
		fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify({ given: given.length, kept, answers }));
	})();
}
else {
	const run = libDir => {
		const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-host-trees-')));
		const { status, stderr } = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child', libDir, dir], { encoding: 'utf8' });
		if (status !== 0 || !fs.existsSync(path.join(dir, 'answers.json'))) throw new Error(`${libDir}: exit ${status}\n${stderr}`);
		const result = JSON.parse(fs.readFileSync(path.join(dir, 'answers.json'), 'utf8'));
		fs.rmSync(dir, { recursive: true, force: true });
		return result;
	};
	const stock = run(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'));
	const ours = run(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../lib')));
	let failed = 0;
	const row = (name, same, detail) => { failed += same ? 0 : 1; console.log(`${same ? 'ok  ' : 'FAIL'} ${name}${same ? '' : `: ${detail}`}`); };
	row(`none of the ${ours.given} files that the host gave is kept (stock: ${stock.kept} of ${stock.given})`, ours.given > 0 && ours.kept === 0, `${ours.kept} are`);
	for (const [name, theirs] of Object.entries(stock.answers)) row(name, JSON.stringify(ours.answers[name]) === JSON.stringify(theirs), `\n   TNB   ${JSON.stringify(ours.answers[name])}\n   stock ${JSON.stringify(theirs)}`);
	console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
	process.exit(failed ? 1 : 0);
}
