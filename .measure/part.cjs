// part.cjs <vue|build|lint|core|ep>
const { lib, timed, compare, use } = require('./lib.cjs'), fs = require('fs'), path = require('path'), crypto = require('crypto'), { execSync, spawnSync } = require('child_process');
const hash = t => crypto.createHash('sha1').update(t).digest('hex').slice(0, 10), errors = r => `exit ${r.status}, ${(r.out.match(/error TS\d+/g) ?? []).length} errors, ${hash(r.out)}`;
const vueTsc = (s, ...args) => { use(s); const r = timed(['node', '--max-old-space-size=8000', '/tmp/tools/node_modules/vue-tsc/bin/vue-tsc.js', ...args, '--pretty', 'false'], { cwd: '/tmp/ep' }); return { m: r.m, answer: errors(r) }; };
const tsc = (s, cwd, ...args) => { const r = timed(['node', lib(s) + '/tsc.js', ...args, '--pretty', 'false'], { cwd }); return { m: r.m, answer: errors(r) }; };
const lint = (s, rules) => { const out = '/tmp/lint-' + s + '.txt', r = timed(['node', '--max-old-space-size=8000', __dirname + '/lint.cjs', lib(s) + '/typescript.js', '/tmp/core', out], { env: { ...process.env, RULES: rules } }); return { m: r.m, answer: r.status + ' ' + (JSON.parse(r.out.trim().split('\n').at(-1) || '{}').what ?? r.err.slice(-300)) + ' ' + hash(fs.readFileSync(out, 'utf8')) }; };
const editor = (s, ...args) => { use(s); const r = spawnSync('node', [__dirname + '/editor.cjs', lib(s), ...args], { encoding: 'utf8', maxBuffer: 1 << 28 }); const l = r.stdout.trim().split('\n').at(-1); try { return JSON.parse(l); } catch { throw new Error(s + ' ' + r.stdout.slice(-800) + r.stderr.slice(-2000)); } };
const parts = {
	async vue() {
		const configs = v => execSync(`node ${__dirname}/configs.cjs /tmp/ep '${v}'`);
		configs('one project, clean options'); await compare('vue-tsc --noEmit, element-plus', 11, s => vueTsc(s, '-p', 'tsconfig.json', '--noEmit'));
		configs('references, clean options'); await compare('vue-tsc -b, element-plus (projects with references)', 9, s => { execSync('git clean -fdxq -e node_modules', { cwd: '/tmp/ep' }); return vueTsc(s, '-b', 'tsconfig.json'); });
	},
	async again() { execSync(`node ${__dirname}/configs.cjs /tmp/ep 'one project, clean options'`); await compare('vue-tsc --noEmit, element-plus', 40, s => vueTsc(s, '-p', 'tsconfig.json', '--noEmit'), ['base', 'new', 'same']); },
	async lintA() { await compare('typescript-eslint, all type rules, vuejs/core', 20, s => lint(s, ''), ['base', 'new', 'same']); },
	async lintB() { await parts.lintA(); },
	async prof() {
		for (const [dir, file, vue] of [['/tmp/ep', 'packages/utils/vue/props/runtime.ts', '/tmp/tools'], ['/tmp/core', 'packages/reactivity/src/ref.ts', '']]) {
			const name = path.basename(dir), all = { base: [], new: [] };
			for (let i = 0; i < 4; i++) for (const s of i % 2 ? ['new', 'base'] : ['base', 'new']) { use(s); const out = `/tmp/${name}-${s}-${i}`, r = spawnSync('node', [__dirname + '/nav.cjs', lib(s), dir, file, out], { encoding: 'utf8', env: { ...process.env, VUE: vue } }); console.log(r.stdout.trim(), r.status ? r.stderr : ''); if (i) all[s].push(out); }
			for (const n of ['first', 'again']) { console.log(`RESULT ## ${name}, ${n} search`); console.log(execSync(`node ${__dirname}/self.cjs ${all.base.map(o => `${o}-${n}.cpuprofile`)} ${all.new.map(o => `${o}-${n}.cpuprofile`)}`, { encoding: 'utf8' })); }
		}
	},
	async build() {
		const b = (s, d) => { fs.rmSync('/tmp/ts/built', { recursive: true, force: true }); return tsc(s, '/tmp/ts', '-b', d); };
		await compare("tsc -b, TypeScript's src (projects with references)", 11, s => b(s, 'src'));
		await compare('tsc -p, vuejs/core', 11, s => tsc(s, '/tmp/core', '-p', '.', '--noEmit', '--composite', 'false', '--isolatedDeclarations', 'false', '--incremental', 'false'));
	},
	async lint() {
		await compare('typescript-eslint, all type rules, vuejs/core', 9, s => lint(s, ''));
		await compare('typescript-eslint, no-deprecated alone, vuejs/core', 9, s => lint(s, 'no-deprecated'));
	},
	async core() { await compare('tsserver, vuejs/core', 9, s => editor(s, '/tmp/core', 'packages/reactivity/src/ref.ts::isRef', 'unref', 'ShallowRef')); },
	async ep() { process.env.VUE = '/tmp/tools'; await compare('tsserver with the Vue plugin, element-plus', 9, s => editor(s, '/tmp/ep', 'packages/utils/vue/props/runtime.ts::buildProps', 'buildProp', 'definePropType')); },
};
parts[process.argv[2]]().catch(e => { console.error(e); process.exit(1); });
