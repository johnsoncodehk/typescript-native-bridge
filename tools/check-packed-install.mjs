#!/usr/bin/env node
/**
 * Installs the packages of a release from their tarballs into an empty project,
 * as `npm install typescript@npm:typescript-native-bridge` does, and uses them.
 * Everywhere else CI runs the checkout, where the bridge is native/bridge.node;
 * users get it from a package that npm chooses for their platform.
 *
 * Usage: node tools/check-packed-install.mjs <stagingDir> <subPackagesDir>
 *        (the arguments and the output of pack-platform-packages.mjs; linux-x64,
 *        needs Go for check-bridge-runtime.mjs)
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const [stagingDir, subPackagesDir] = process.argv.slice(2).map((dir) => path.resolve(dir));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-packed-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

function run(cwd, command, ...args) {
	const r = spawnSync(command, args, { cwd, encoding: 'utf8' });
	return { status: r.status, output: `${r.stdout}${r.stderr}` };
}
let failed = 0;
function check(label, ok, output) {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n${output}`}`);
	if (!ok) failed++;
}
function pack(dir) {
	const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
	const r = run(tmp, 'npm', 'pack', dir, '--silent');
	if (r.status) throw new Error(`npm pack ${dir}\n${r.output}`);
	return [name, `file:${path.join(tmp, `${name.replace('@', '').replace('/', '-')}-${version}.tgz`)}`];
}

const [mainName, main] = pack(stagingDir);
// The packages of this version are not on npm yet: the names lead to the tarballs.
const platformPackages = Object.fromEntries(fs.readdirSync(subPackagesDir).map((dir) => pack(path.join(subPackagesDir, dir))));

function install(name, ...flags) {
	const project = path.join(tmp, name);
	fs.mkdirSync(project);
	fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ private: true, devDependencies: { typescript: main }, overrides: platformPackages }));
	fs.writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }));
	fs.writeFileSync(path.join(project, 'a.ts'), "const [first] = ['a'].map((s) => s.length);\nexport const text: string = first;\n");
	const r = run(project, 'npm', 'install', '--no-audit', '--no-fund', ...flags);
	check(`${name}: npm install`, r.status === 0, r.output);
	const scope = path.join(project, 'node_modules/@typescript-native-bridge');
	return { project, scope, installed: fs.existsSync(scope) ? fs.readdirSync(scope).join() : '' };
}

{
	const { project, scope, installed } = install('glibc');
	check('npm installs the package of this platform only', installed === `${process.platform}-${process.arch}`, installed);
	const tsc = run(project, 'npx', '--no-install', 'tsc', '--pretty', 'false');
	check(`${mainName}: tsc reports the one type error`, tsc.status === 2 && tsc.output.match(/error TS\d+/g)?.length === 1 && tsc.output.includes("a.ts(2,14): error TS2322: Type 'number' is not assignable to type 'string'."), tsc.output);
	const runtime = run(project, process.execPath, path.join(import.meta.dirname, 'check-bridge-runtime.mjs'), path.join(scope, installed, 'native/bridge.node'));
	check('check-bridge-runtime on the installed bridge', runtime.status === 0, runtime.output);
}
{
	// Alpine: the bridge needs glibc and ends the process at load on musl.
	const { project, installed } = install('musl', '--libc=musl');
	check('npm installs no bridge on musl', installed === '', installed);
	const tsc = run(project, 'npx', '--no-install', 'tsc');
	check('tsc then says that the platform is not supported', tsc.status === 1 && tsc.output.includes('bridge shared library not found') && tsc.output.includes('Unsupported platform'), tsc.output);
}
process.exit(failed ? 1 : 0);
