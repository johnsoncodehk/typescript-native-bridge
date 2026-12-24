// Two builds of the bridge in turn on one machine: medians, and the median of the pairs (new against base in the same round).
const { spawnSync, spawn } = require('child_process'), fs = require('fs');
const med = exports.med = a => { const s = a.slice().sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length, spread = a => 1.96 * Math.sqrt(a.reduce((x, y) => x + (y - mean(a)) ** 2, 0) / (a.length - 1) / a.length);
const turn = (a, i) => a.map((_, k) => a[(k + Math.max(i, 0)) % a.length]);
exports.lib = s => '/tmp/' + s + '/lib';
exports.timed = (args, opts = {}) => { const r = spawnSync('/usr/bin/time', ['-f', 'TIME %e %U %S %M', ...args], { encoding: 'utf8', maxBuffer: 1 << 29, ...opts }), m = /TIME ([\d.]+) ([\d.]+) ([\d.]+) (\d+)/.exec(r.stderr); return { m: { 'CPU s': +m[2] + +m[3], 'wall s': +m[1], 'peak MB': m[4] / 1024 }, out: r.stdout, err: r.stderr, status: r.status }; };
exports.use = s => { fs.rmSync('/tmp/tools/node_modules/typescript', { recursive: true, force: true }); fs.symlinkSync('/tmp/' + s, '/tmp/tools/node_modules/typescript'); };
// run(state) gives { m: { metric: number }, answer }; the first round warms the disk cache and does not count
exports.compare = async (title, rounds, run, STATES = ['base', 'new']) => {
	const res = Object.fromEntries(STATES.map(s => [s, []]));
	for (let i = -1; i < rounds; i++) for (const s of i % 2 ? turn(STATES, i).reverse() : turn(STATES, i)) { const r = await run(s); if (i >= 0) res[s].push(r); }
	console.log(`\nRESULT ## ${title} (${rounds} rounds)`);
	for (const k of Object.keys(res.base[0].m)) for (const s of STATES.slice(1)) {
		const b = res.base.map(x => x.m[k]), n = res[s].map(x => x.m[k]), d = n.map((x, i) => (x / b[i] - 1) * 100), f = x => x.toFixed(x < 100 ? 2 : 0);
		console.log('RESULT', k.padEnd(34), 'base', f(med(b)).padStart(8), '', s, f(med(n)).padStart(8), '  medians', ((med(n) / med(b) - 1) * 100).toFixed(1).padStart(6), '%  means', ((mean(n) / mean(b) - 1) * 100).toFixed(1).padStart(6), '%  pairs', med(d).toFixed(1).padStart(6), `%, mean ${mean(d).toFixed(1)} ± ${spread(d).toFixed(1)}`, '  each', b.map(f).join(' '), '|', n.map(f).join(' '));
	}
	const answers = STATES.map(s => [...new Set(res[s].map(x => x.answer))]);
	console.log('RESULT answers', answers.map(a => a.map(x => String(x).slice(0, 200)).join(' || ')).join('  <>  '), answers.every(a => JSON.stringify(a) === JSON.stringify(answers[0])) ? 'THE SAME' : 'DIFFERENT');
};
