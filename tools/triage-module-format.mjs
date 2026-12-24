#!/usr/bin/env node
/**
 * The module format of a program's files, and what an edit asks for it: TNB
 * against stock 6.0.3.
 *
 * Format. `impliedNodeFormat` of every file of the project, from
 * getSourceFiles() and from getSourceFile(): of a program, a language service
 * and tsserver, with `nodenext` and with `bundler`, before and after the
 * project's package.json becomes `"type": "module"`. No file is edited then,
 * so nothing but the package.json says that their format is another one: the
 * files kept the old one, getSourceFile() had none at all, and with `bundler`
 * a file outside of node_modules had one. And whether a file is a module, which
 * the format, `moduleDetection` and `jsx` decide for one without an import or an
 * export (`externalModuleIndicator`). And what the program itself says about each file
 * and each of its imports: the format, the format it is emitted in, and the mode in which
 * an import is resolved and written. (A second `createProgram` tells TypeScript 7 of a
 * package.json only together with a file that changed, so the program's own answers are
 * compared after an edit.)
 *
 * Edit. An edit and a hover do not ask TypeScript 7 for the graph of the whole
 * program (`getBuilderFileGraph`): it resolves every import and hashes every
 * file, and an editor reads neither. It was asked for on every edit.
 *
 * Program. A language service still takes a new program when a file is deleted
 * or added, and when its host says that a resolution is no longer valid.
 *
 * Usage: node tools/triage-module-format.mjs
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-module-format-')));
const requestLog = path.join(root, 'requests.log');
Object.assign(process.env, { TNB_TRACE_RPC: '1', TNB_TRACE_RPC_FILE: requestLog });
const sides = {
	stock: require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js')),
	tnb: require(path.resolve(import.meta.dirname, '../lib/typescript.js')),
};

const files = {
	'package.json': '{ "name": "p" }',
	'src/a.ts': 'import { b } from "./b.js";\nimport { dep } from "dep";\nexport const a = [b, dep];\n',
	'src/b.ts': 'export const b = 1;\n',
	'src/esm.mts': 'export const esm = 1;\n',
	'src/common.cts': 'export const common = 1;\n',
	'src/nested/package.json': '{ "type": "module" }',
	'src/nested/n.ts': 'export const n = 1;\n',
	'src/script.ts': 'const inScript = 1;\n',
	'src/scriptEsm.mts': 'const inEsm = 1;\n',
	'src/scriptCommon.cts': 'const inCommon = 1;\n',
	'src/scriptView.tsx': 'declare namespace JSX { interface IntrinsicElements { div: {} } }\nconst view = <div />;\n',
	'src/nested/script.ts': 'const inNested = 1;\n',
	'node_modules/dep/package.json': '{ "name": "dep", "version": "1.0.0", "type": "module", "types": "index.d.ts" }',
	'node_modules/dep/index.d.ts': 'export declare const dep: number;\n',
};
let projects = 0;
function project(compilerOptions) {
	const dir = path.join(root, String(projects++));
	const all = { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'], ...compilerOptions }, include: ['src'] }) };
	for (const [name, text] of Object.entries(all)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
	}
	return dir;
}
const configOf = (ts, dir) => ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); } });
const moduleFromNowOn = dir => fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "p", "type": "module" }');
const membersOf = (program, file) => [
	...['getImpliedNodeFormatForEmit', 'getEmitModuleFormatOfFile', 'getDefaultResolutionModeForFile'].map(member => [member, program[member](file)]),
	...file.imports.filter(usage => usage.pos >= 0).flatMap(usage => ['getModeForUsageLocation', 'getEmitSyntaxForUsageLocation'].map(member => [`${member} ${usage.text}`, program[member](file, usage)])),
];
const indicatorOf = ({ externalModuleIndicator: indicator }) => typeof indicator === 'object' ? `${indicator.kind} at ${indicator.pos}` : indicator;
const formats = (program, dir, members = true) => Object.fromEntries(program.getSourceFiles().filter(file => file.fileName.startsWith(dir.replace(/\\/g, '/') + '/'))
	.map(file => [path.relative(dir, file.fileName).replace(/\\/g, '/'), [file.impliedNodeFormat, program.getSourceFile(file.fileName).impliedNodeFormat, indicatorOf(file), members && membersOf(program, file)]])
	.sort(([a], [b]) => a < b ? -1 : 1));
const graphRequests = () => fs.existsSync(requestLog) ? fs.readFileSync(requestLog, 'utf8').match(/ENTER .*getBuilderFileGraph/g)?.length ?? 0 : 0;

function service(ts, dir, { fileNames, options }) {
	const texts = new Map(), versions = new Map();
	const textOf = file => texts.get(file) ?? (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
	const host = {
		...ts.sys,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		fileNames,
		getScriptFileNames: () => host.fileNames,
		getScriptVersion: file => String(versions.get(file) ?? 0),
		getScriptSnapshot: file => textOf(file) === undefined ? undefined : ts.ScriptSnapshot.fromString(textOf(file)),
		getCurrentDirectory: () => dir,
		getCompilationSettings: () => options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		edit(file, text) {
			texts.set(file, text);
			versions.set(file, (versions.get(file) ?? 0) + 1);
		},
	};
	return { host, textOf, languageService: ts.createLanguageService(host) };
}

/** tsserver's own project, in this process: a file of the project is open, and its watchers are called by hand. */
function server(ts, dir) {
	const watchers = new Map();
	const host = {
		...ts.sys,
		setTimeout, clearTimeout, setImmediate, clearImmediate,
		watchFile(file, callback) {
			watchers.set(file, [...watchers.get(file) ?? [], callback]);
			return { close: () => watchers.set(file, watchers.get(file).filter(other => other !== callback)) };
		},
		watchDirectory: () => ({ close() {} }),
	};
	const projectService = new ts.server.ProjectService({
		host,
		logger: { close() {}, hasLevel: () => false, loggingEnabled: () => false, perftrc() {}, info() {}, startGroup() {}, endGroup() {}, msg() {}, getLogFileName: () => undefined },
		cancellationToken: ts.server.nullCancellationToken,
		useSingleInferredProject: false,
		useInferredProjectPerProjectRoot: false,
		typingsInstaller: ts.server.nullTypingsInstaller,
	});
	const file = ts.server.toNormalizedPath(path.join(dir, 'src/a.ts'));
	projectService.openClientFile(file);
	return {
		file,
		scriptInfo: projectService.getScriptInfo(file),
		languageService: () => projectService.getScriptInfo(file).getDefaultProject().getLanguageService(),
		changed(name) {
			for (const callback of watchers.get(ts.server.toNormalizedPath(path.join(dir, name))) ?? []) callback(name, ts.FileWatcherEventKind.Changed);
		},
	};
}

const cases = {
	program(ts, options) {
		const dir = project(options), config = configOf(ts, dir);
		const create = () => ts.createProgram({ rootNames: config.fileNames, options: config.options });
		const before = formats(create(), dir);
		moduleFromNowOn(dir);
		const after = formats(create(), dir, /*members*/ false);
		fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 2;\n');
		return [before, after, formats(create(), dir)];
	},
	'language service'(ts, options) {
		const dir = project(options), { host, languageService } = service(ts, dir, configOf(ts, dir));
		const before = formats(languageService.getProgram(), dir);
		moduleFromNowOn(dir);
		host.edit(ts.sys.resolvePath(path.join(dir, 'src/b.ts')), 'export const b = 2;\n');
		return [before, formats(languageService.getProgram(), dir)];
	},
	tsserver(ts, options) {
		const dir = project(options), { languageService, changed } = server(ts, dir);
		const before = formats(languageService().getProgram(), dir);
		moduleFromNowOn(dir);
		changed('package.json');
		return [before, formats(languageService().getProgram(), dir)];
	},
};

try {
	for (const [name, run] of Object.entries(cases)) {
		const bundler = { module: 'esnext', moduleResolution: 'bundler' };
		for (const options of [{ module: 'nodenext' }, bundler, { ...bundler, moduleDetection: 'force' }, { ...bundler, jsx: 'react-jsx' }, { module: 'nodenext', moduleDetection: 'legacy' }]) {
			const stock = run(sides.stock, options);
			assert.ok(options.module !== 'nodenext' || stock[0]['src/b.ts'][0] !== stock[1]['src/b.ts'][0], 'the format of a file has to change in stock');
			assert.deepStrictEqual(run(sides.tnb, options), stock, `the formats of a ${name}, ${JSON.stringify(options)}`);
		}
	}
	console.log(`the module format of the files, and whether they are modules, is stock's: ${Object.keys(cases).join(', ')}, before and after an edit of package.json`);

	const ts = sides.tnb;
	{
		const { file, scriptInfo, languageService } = server(ts, project({ module: 'nodenext' }));
		const hover = () => languageService().getQuickInfoAtPosition(file, scriptInfo.getSnapshot().getText(0, scriptInfo.getSnapshot().getLength()).indexOf('a = ['));
		assert.ok(hover());
		const before = graphRequests();
		for (let i = 0; i < 3; i++) {
			scriptInfo.editContent(0, 0, ' ');
			assert.ok(hover());
		}
		assert.strictEqual(graphRequests() - before, 0, 'requests for the graph of the program in three edits of tsserver');
	}
	{
		const dir = project({ module: 'nodenext' }), { host, textOf, languageService } = service(ts, dir, configOf(ts, dir));
		const file = path.join(dir, 'src/a.ts').replace(/\\/g, '/');
		const hover = () => languageService.getQuickInfoAtPosition(file, textOf(file).indexOf('a = ['));
		assert.ok(hover());
		const before = graphRequests();
		for (let i = 1; i < 4; i++) {
			host.edit(file, ' '.repeat(i) + files['src/a.ts']);
			assert.ok(hover());
		}
		assert.ok(languageService.getProgram().getSourceFiles().every(source => source.version));
		assert.strictEqual(graphRequests() - before, 0, 'requests for the graph of the program in three edits of a language service, and for the versions of its files');
		// The log is what the count reads: a request has to be in it.
		ts.createSemanticDiagnosticsBuilderProgram(languageService.getProgram(), {});
		assert.strictEqual(graphRequests() - before, 1, 'a builder program asks for the graph, once');
	}
	console.log('an edit and a hover do not ask for the graph of the program');

	const programs = ts => {
		const dir = project({ module: 'nodenext' }), config = configOf(ts, dir), { host, languageService } = service(ts, dir, config);
		const [a, b, late] = ['src/a.ts', 'src/b.ts', 'src/late.ts'].map(name => ts.sys.resolvePath(path.join(dir, name)));
		let last;
		const isNew = () => last !== (last = languageService.getProgram());
		const answers = { first: isNew(), unchanged: isNew() };
		fs.rmSync(b);
		host.fileNames = config.fileNames.filter(name => name !== b);
		answers.deleted = isNew();
		fs.writeFileSync(late, 'export const late = 1;\n');
		host.fileNames = [...host.fileNames, late];
		answers.added = isNew();
		// No version and no name changes: only the host knows that the import of b.ts has to be looked up again.
		const { path: invalid } = languageService.getProgram().getSourceFile(a);
		host.hasInvalidatedResolutions = file => file === invalid;
		answers['invalid resolution'] = isNew();
		return answers;
	};
	const stock = programs(sides.stock);
	assert.deepStrictEqual(stock, { first: true, unchanged: false, deleted: true, added: true, 'invalid resolution': true });
	assert.deepStrictEqual(programs(ts), stock, 'when a language service takes a new program');
	console.log('a deleted file, an added file and an invalid resolution make a new program');
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
