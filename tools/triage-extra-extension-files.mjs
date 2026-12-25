#!/usr/bin/env node
/**
 * Witness: whether a `.vue` file is in the program, and with which errors, has
 * the same answer as in stock.
 *
 * - One that is only imported is in it where the host's own module resolution
 *   takes the import to it. tsgo resolves only extensions it is given, and those
 *   came from the root files or from `getSupportedExtensions` (vue-tsc): a tool
 *   that calls Volar's `proxyCreateProgram` itself with `.ts` root files got
 *   TS2307 for every component, and unplugin-dts (`vite-plugin-dts`) failed the
 *   build.
 * - As a root file or in a `/// <reference path>` it is TS6054 without
 *   `allowNonTsExtensions`, and in the program only if an import reaches it too.
 *   TNB took it, and `tsc` read a component as TypeScript.
 *
 * The hosts do what Volar's do: they serve the script of a `.vue` file and
 * resolve its imports through the `.d.vue.ts` that they say is there. Each
 * project is compared with stock: errors and files. The `.vue` files that
 * nothing imports stay out, though the config includes their folder. The
 * programs with `.vue` root files are made first: tsgo reads every later config
 * of the process with the extensions of the ones before.
 *
 * What it costs is counted in requests to tsgo: nothing for a program without
 * such an import or with a host that has no resolution of its own. A program
 * that has one takes three snapshots, for the config, the extension and the
 * texts, and the next program of the config none.
 *
 * Usage: STOCK_TSSERVER_PATH=... node tools/triage-extra-extension-files.mjs
 * Exit: 0 = PASS, 1 = FAIL.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

/** `` ` `` opens a string that hides the script from whoever reads the file as TypeScript. */
const component = script => `<template><p>\`</p></template>\n<script lang="ts">\n${script}const n: number = "1";\nexport default n;\n</script>\n`;
const config = input => JSON.stringify({
	compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [], lib: ['es2022'], paths: { '@/*': ['./*'] } },
	...input,
});
const IMPORT = "import App from './App.vue';\nexport { App };\n";
const PROJECTS = {
	'imported': { 'main.ts': IMPORT },
	'imported by a .vue file': { 'main.ts': IMPORT, 'App.vue': component("import Child from './Child.vue';\nexport { Child };\n"), 'Child.vue': component('') },
	'imported from a package': {
		'main.ts': "import Button from 'pkg';\nexport { Button };\n",
		'node_modules/pkg/package.json': '{ "name": "pkg", "version": "1.0.0", "exports": "./src/Button.vue" }',
		'node_modules/pkg/src/Button.vue': component("import Icon from './Icon.vue';\nexport { Icon };\n"),
		'node_modules/pkg/src/Icon.vue': component(''),
	},
	'imported through `paths`': { 'main.ts': "import App from '@/App.vue';\nexport { App };\n" },
	'imported, with a shim': { 'main.ts': IMPORT, 'shim.d.ts': 'declare module "*.vue" {\n\tconst component: string;\n\texport default component;\n}\n' },
	'of a kind that the host does not resolve': { 'main.ts': "import text from './notes.txt';\nexport { text };\n", 'notes.txt': 'text\n' },
	'referenced': { 'main.ts': '/// <reference path="./App.vue" />\nexport {};\n' },
	'a root file, imported': { 'main.ts': IMPORT, roots: true },
	'a root file, not imported': { 'main.ts': 'export {};\n', roots: true },
	'a root file, named in `files`': { 'main.ts': 'export {};\n', 'tsconfig.json': config({ files: ['main.ts', 'App.vue'] }), roots: true },
};

const libDir = process.argv[2];
if (libDir) {
	const ts = createRequire(import.meta.url)(path.join(libDir, 'typescript.js'));
	const trace = process.env.TNB_TRACE_RPC_FILE;
	const requests = () => (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '').split('\n').filter(line => line.includes(' ENTER '));
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tnb-extra-extension-files-')).replace(/\\/g, '/');
	process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
	let count = 0;
	const createProject = ({ roots, ...files }) => {
		const dir = `${root}/${count++}`;
		const all = {
			'App.vue': component(''),
			'Unused.vue': component(''),
			'tsconfig.json': config({ include: ['.'] }),
			...files,
		};
		for (const [name, text] of Object.entries(all)) {
			fs.mkdirSync(path.dirname(`${dir}/${name}`), { recursive: true });
			fs.writeFileSync(`${dir}/${name}`, text);
		}
		return dir;
	};
	const answers = {};
	const compare = roots => {
		for (const [name, project] of Object.entries(PROJECTS).filter(([, project]) => !!project.roots === roots)) {
			for (const kind of ['watch', 'createProgram', 'language service']) {
				for (const allowNonTsExtensions of [true, undefined]) {
					const dir = createProject(project);
					answers[`${name} / ${kind}${allowNonTsExtensions ? ' with allowNonTsExtensions' : ''}`] = answer(() => hosts(ts, dir, roots)[kind]({ allowNonTsExtensions }), dir);
				}
			}
		}
	};
	compare(true);
	compare(false);
	const named = createProject(PROJECTS['a root file, named in `files`']);
	answers['a root file, named in `files` / tsc'] = spawnSync(process.execPath, [path.join(libDir, 'tsc.js'), '-p', named, '--listFiles', '--pretty', 'false'], { cwd: named, encoding: 'utf8' }).stdout
		.split('\n').filter(line => !/[\\/]lib\.[\w.]+\.d\.ts$|TNB ACTIVE/.test(line)).join('\n').replaceAll(named, '');

	// An edit of the component in a language service.
	const dir = createProject({ ...PROJECTS['imported by a .vue file'], 'App.vue': component('') });
	const edited = {};
	const service = hosts(ts, dir, false, edited)['language service']({}, true);
	const seen = [answer(() => service.getProgram(), dir)];
	edited[`${dir}/App.vue`] = "import Child from './Child.vue';\nexport { Child };\nexport default 1;\n";
	seen.push(answer(() => service.getProgram(), dir));
	edited[`${dir}/main.ts`] = 'export {};\n';
	edited[`${dir}/App.vue`] = 'export default 2;\n';
	seen.push(answer(() => service.getProgram(), dir));
	answers['edits in a language service'] = JSON.stringify(seen);

	// What a second program of the same config costs, and one that has no such file.
	const cost = (text, plain, more) => {
		const dir = createProject({ 'main.ts': text, 'style.css': 'p {}\n', 'part.ts': 'export {};\n', ...more });
		return [1, 2].map(() => {
			const before = requests().length;
			hosts(ts, dir, false, {}, plain).createProgram({}).getSourceFiles();
			const sent = requests().slice(before);
			return `${sent.filter(line => line.endsWith(' getCurrentLanguageServerSnapshot')).length} of ${sent.length}`;
		});
	};
	const costs = {
		'no other extension': cost("import './part';\n"),
		'no resolution of its own': cost("import './App.vue';\nimport './style.css';\n", /*plain*/ true),
		'a file that the host does not resolve': cost("import './style.css';\n"),
		// The first program is made in several requests, and both configs are the same for the second one.
		'a component': cost("import './App.vue';\n", false, { 'tsconfig.json': config({ extends: './base.json', include: ['.'] }), 'base.json': '{}\n' }),
	};
	fs.writeFileSync(1, JSON.stringify({ answers, costs }));
	process.exit();
}

/** `edited`: scripts that the editor holds, by file name. `plain`: a host without Volar. */
function hosts(ts, dir, roots, edited = {}, plain = false) {
	const config = `${dir}/tsconfig.json`;
	const extraFileExtensions = roots ? [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }] : undefined;
	const scriptOf = fileName => edited[fileName] ?? (fileName.endsWith('.vue') ? /<script lang="ts">\n([^]*)<\/script>/.exec(fs.readFileSync(fileName, 'utf8'))[1] : ts.sys.readFile(fileName));
	const asComponent = fileName => fileName.replace(/\.d\.vue\.ts$/, '.vue');
	const resolutionHost = { ...ts.sys, fileExists: fileName => ts.sys.fileExists(asComponent(fileName)) };
	const resolveModuleNameLiterals = (literals, containingFile, redirected, options) => literals.map(({ text }) => {
		const { resolvedModule } = ts.resolveModuleName(text, containingFile, { ...options, allowArbitraryExtensions: true }, resolutionHost, undefined, redirected);
		const resolvedFileName = resolvedModule && asComponent(resolvedModule.resolvedFileName);
		return { resolvedModule: resolvedFileName === resolvedModule?.resolvedFileName ? resolvedModule : { ...resolvedModule, resolvedFileName, extension: '.ts', resolvedUsingTsExtension: false } };
	});
	const parse = added => ts.getParsedCommandLineOfConfigFile(config, added, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} }, undefined, undefined, extraFileExtensions);
	const serve = host => {
		if (plain) return host;
		const { getSourceFile } = host;
		host.getSourceFile = (fileName, target, ...rest) => {
			const file = getSourceFile(fileName, target, ...rest);
			return file && fileName.endsWith('.vue')
				? Object.assign(ts.createSourceFile(fileName, scriptOf(fileName), target, /*setParentNodes*/ true, ts.ScriptKind.TS), { version: file.version })
				: file;
		};
		return Object.assign(host, { resolveModuleNameLiterals });
	};
	return {
		watch(added) {
			const none = () => ({ close() {} });
			const system = { ...ts.sys, watchFile: none, watchDirectory: none, setTimeout() {}, clearTimeout() {} };
			const host = ts.createWatchCompilerHost(config, added, system, (rootNames, options, compilerHost, ...rest) =>
				ts.createEmitAndSemanticDiagnosticsBuilderProgram(rootNames, options, serve(compilerHost), ...rest), () => {}, () => {}, undefined, extraFileExtensions);
			return ts.createWatchProgram(host).getCurrentProgram().getProgram();
		},
		createProgram(added) {
			const { options, fileNames } = parse(added);
			return ts.createProgram(fileNames, options, serve(ts.createCompilerHost(options)));
		},
		'language service'(added, asService) {
			const { options, fileNames } = parse(added);
			const service = ts.createLanguageService({
				getCompilationSettings: () => options,
				getScriptFileNames: () => fileNames,
				getScriptVersion: fileName => edited[fileName] ?? '1',
				getScriptKind: fileName => fileName.endsWith('.vue') ? ts.ScriptKind.TS : ts.ScriptKind.Unknown,
				getScriptSnapshot: fileName => ts.sys.fileExists(fileName) ? ts.ScriptSnapshot.fromString(scriptOf(fileName)) : undefined,
				getCurrentDirectory: () => dir,
				getDefaultLibFileName: ts.getDefaultLibFilePath,
				fileExists: ts.sys.fileExists,
				readFile: ts.sys.readFile,
				resolveModuleNameLiterals,
			});
			return asService ? service : service.getProgram();
		},
	};
}

function flatten(message) {
	return typeof message === 'string' ? message : [message.messageText, ...(message.next ?? []).map(flatten)].join(' ');
}

/** The files, and the errors. */
function answer(create, dir) {
	try {
		const program = create();
		const own = program.getSourceFiles().filter(file => file.fileName.startsWith(dir));
		const text = d => `${path.basename(d.file?.fileName ?? '')} TS${d.code} ${flatten(d.messageText)}`
			// TypeScript 7 names a reference as it is written.
			.replace("File './", "File '/");
		return JSON.stringify([
			own.map(file => file.fileName).sort(),
			[...program.getOptionsDiagnostics(), ...own.flatMap(file => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)])].map(text).sort(),
		]).replaceAll(dir, '');
	} catch (error) {
		return `throws ${error.message}`.replaceAll(dir, '');
	}
}

function run(directory) {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-extra-extension-trace-'));
	try {
		const child = spawnSync(process.execPath, [import.meta.filename, directory], {
			encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: path.join(scratch, 'trace') },
		});
		if (!child.stdout.startsWith('{')) throw new Error(`${directory}: ${child.stderr}`);
		return JSON.parse(child.stdout);
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}
const stock = run(path.dirname(process.env.STOCK_TSSERVER_PATH));
const tnb = run(path.resolve(import.meta.dirname, '..', 'lib'));
let failed = 0;
for (const name of Object.keys(stock.answers)) {
	if (stock.answers[name] === tnb.answers[name] && !stock.answers[name].includes('throws ')) continue;
	failed++;
	console.log(`FAIL ${name}\n  stock ${stock.answers[name]}\n  tnb   ${tnb.answers[name]}`);
}
const { 'a component': withComponent, ...without } = tnb.costs;
const plain = without['no other extension'][0];
const wrong = [
	...Object.entries(without).filter(([, [first]]) => first !== plain || !plain.startsWith('1 of ')),
	...Object.entries(tnb.costs).filter(([, [, second]]) => !second.startsWith('0 of ')),
	...withComponent[0].startsWith('3 of ') ? [] : [['a component', withComponent]],
];
for (const [name, [first, second]] of wrong) {
	failed++;
	console.log(`FAIL snapshots of all requests, ${name}: ${first}, then ${second}`);
}
console.log(`${Object.keys(stock.answers).length} programs, ${failed} wrong; snapshots of all requests, two programs of a config: ${JSON.stringify(tnb.costs)}`);
console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: PASS');
process.exit(failed ? 1 : 0);
