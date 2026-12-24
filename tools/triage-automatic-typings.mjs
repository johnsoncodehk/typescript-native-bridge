#!/usr/bin/env node
/**
 * A JavaScript project gets the types of the packages that it imports, as in
 * stock 6.0.3 (automatic type acquisition).
 *
 * tsserver tells its typings installer which imports have no types; what the
 * installer puts into its cache is then a part of the project, and imports
 * resolve to it. TNB always told it that there are none, and tsgo did not look
 * into the cache. Projects with a jsconfig.json, or with "typeAcquisition" in
 * their tsconfig.json, had no types for such a package (a file without a config
 * is served by stock's own program and was right).
 *
 * An installer that writes the types it is asked for from a table stands in for
 * the one that calls npm.
 *
 * Usage: node tools/triage-automatic-typings.mjs
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const sides = {
	stock: require(path.join(path.dirname(process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js'), 'typescript.js')),
	tnb: require(path.resolve(import.meta.dirname, '../lib/typescript.js')),
};
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-typings-'))).replace(/\\/g, '/');
const write = (name, text) => {
	fs.mkdirSync(path.dirname(name), { recursive: true });
	fs.writeFileSync(name, text);
};
const published = {
	lodash: { 'index.d.ts': 'declare const _: { map(x: any): 5 };\nexport default _;\n', 'fp.d.ts': 'declare const _: { map(x: any): "fp" };\nexport default _;\n' },
	scope__pkg: { 'index.d.ts': 'export const scoped: 6;\n' },
	untyped: { 'index.d.ts': 'export const typed: 7;\n' },
	late: { 'index.d.ts': 'export const late: 8;\n' },
};
const text = [
	'import _ from "lodash/fp";',
	'import { scoped } from "@scope/pkg/deep";',
	'import { typed } from "untyped";',
	'import { declared } from "declared";',
	'import nowhere from "nowhere";',
	'import "./gone";',
	'import * as fs from "fs";',
	'export const r1 = _.map([1]);',
	'export const r2 = typed;',
	'export const r3 = declared;',
	'export const r4 = nowhere;',
	'',
].join('\n');

function run(ts, config, configText) {
	const dir = fs.mkdtempSync(`${root}/`), cache = `${dir}/cache`, file = `${dir}/project/a.js`;
	const out = [];
	write(file, text);
	write(`${dir}/project/declared.d.ts`, 'declare module "declared" { export const declared: 9; }\n');
	write(`${dir}/project/${config}`, configText);
	write(`${dir}/project/node_modules/untyped/package.json`, '{ "name": "untyped", "version": "1.0.0", "main": "index.js" }');
	write(`${dir}/project/node_modules/untyped/index.js`, 'export const typed = "from JavaScript";\n');
	fs.mkdirSync(cache, { recursive: true });
	let service;
	const typingsInstaller = {
		globalTypingsCacheLocation: cache,
		attach() {},
		onProjectClosed() {},
		installPackage() {},
		isKnownTypesPackageName: () => false,
		enqueueInstallTypingsRequest(project, typeAcquisition, unresolvedImports) {
			out.push(['asked for', [...unresolvedImports]]);
			const installed = `${cache}/node_modules/@types`;
			for (const name of unresolvedImports) {
				const folder = name.replace(/^@(.*)\//, '$1__'), types = published[folder];
				if (!types) continue;
				write(`${installed}/${folder}/package.json`, JSON.stringify({ name: `@types/${folder}`, version: '1.0.0', types: 'index.d.ts' }));
				for (const [name, text] of Object.entries(types)) write(`${installed}/${folder}/${name}`, text);
			}
			const typings = fs.existsSync(installed) ? fs.readdirSync(installed).sort().map(name => `${installed}/${name}/index.d.ts`) : [];
			service.updateTypingsForProject({ kind: 'action::set', projectName: project.getProjectName(), typeAcquisition, compilerOptions: project.getCompilationSettings(), typings, unresolvedImports });
		},
	};
	const watcher = () => ({ close() {} });
	service = new ts.server.ProjectService({
		host: { ...ts.sys, setTimeout() {}, clearTimeout() {}, setImmediate() {}, clearImmediate() {}, watchFile: watcher, watchDirectory: watcher },
		logger: { close() {}, hasLevel: () => false, loggingEnabled: () => false, perftrc() {}, info() {}, startGroup() {}, endGroup() {}, msg() {}, getLogFileName() {} },
		cancellationToken: ts.server.nullCancellationToken,
		useSingleInferredProject: false,
		useInferredProjectPerProjectRoot: false,
		typingsInstaller,
	});
	service.openClientFile(file);
	const show = step => {
		const languageService = service.getDefaultProjectForFile(file, true).getLanguageService(true), program = languageService.getProgram();
		const { text } = program.getSourceFile(file);
		out.push([
			step,
			[...text.matchAll(/const (r\d)/g)].map(({ index }) => ts.displayPartsToString(languageService.getQuickInfoAtPosition(file, index + 'const '.length).displayParts)),
			languageService.getSemanticDiagnostics(file).map(error => `${error.code} ${text.substr(error.start, error.length)}`),
			program.getSourceFiles().map(({ fileName }) => fileName).filter(name => name.startsWith(cache)).map(name => name.slice(cache.length)).sort(),
		]);
	};
	show('opened');
	service.applyChangesInOpenFiles(undefined, [{ fileName: file, changes: [{ span: { start: 0, length: 0 }, newText: 'import { late } from "late";\nexport const r5 = late;\n' }] }]);
	show('with one more import');
	service.closeClientFile(file);
	return out;
}

try {
	const options = '"compilerOptions": { "checkJs": true, "allowJs": true, "noEmit": true, "module": "esnext", "moduleResolution": "bundler", "target": "esnext", "lib": ["es5"], "types": [] }, "include": ["*.js", "*.d.ts"]';
	for (const [config, text, acquires] of [
		['jsconfig.json', `{ ${options} }`, true],
		['tsconfig.json', `{ ${options}, "typeAcquisition": { "enable": true } }`, true],
		['tsconfig.json', `{ ${options} }`, false],
		['jsconfig.json', `{ ${options}, "typeAcquisition": { "enable": false } }`, false],
	]) {
		const stock = run(sides.stock, config, text);
		assert.strictEqual(stock.some(([step]) => step === 'asked for'), acquires, `stock asks for types: ${config} ${text}`);
		assert.deepStrictEqual(run(sides.tnb, config, text), stock, `${config} ${text}`);
		console.log(`${config}: ${acquires ? `asked for ${stock[0][1].join(', ')}; the types are used, also those of an import that an edit adds` : 'nothing is acquired'}`);
	}
}
finally {
	fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
