// Two builds of the bridge in turn on one machine: medians, and the median of the pairs (new against base in the same round).
const { spawnSync, spawn } = require('child_process'), fs = require('fs');
const med = exports.med = a => { const s = a.slice().sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const STATES = exports.STATES = ['base', 'new'];
exports.lib = s => '/tmp/' + s + '/lib';
exports.timed = (args, opts = {}) => { const r = spawnSync('/usr/bin/time', ['-f', 'TIME %e %U %S %M', ...args], { encoding: 'utf8', maxBuffer: 1 << 29, ...opts }), m = /TIME ([\d.]+) ([\d.]+) ([\d.]+) (\d+)/.exec(r.stderr); return { m: { 'CPU s': +m[2] + +m[3], 'wall s': +m[1], 'peak MB': m[4] / 1024 }, out: r.stdout, err: r.stderr, status: r.status }; };
exports.use = s => { fs.rmSync('/tmp/tools/node_modules/typescript', { recursive: true, force: true }); fs.symlinkSync('/tmp/' + s, '/tmp/tools/node_modules/typescript'); };
// run(state) gives { m: { metric: number }, answer }; the first round warms the disk cache and does not count
exports.compare = async (title, rounds, run) => {
	const res = { base: [], new: [] };
	for (let i = -1; i < rounds; i++) for (const s of i % 2 ? STATES.slice().reverse() : STATES) { const r = await run(s); if (i >= 0) res[s].push(r); }
	console.log(`\nRESULT ## ${title} (${rounds} rounds)`);
	for (const k of Object.keys(res.base[0].m)) {
		const [b, n] = STATES.map(s => res[s].map(x => x.m[k])), d = n.map((x, i) => (x / b[i] - 1) * 100).sort((x, y) => x - y), f = x => x.toFixed(x < 100 ? 2 : 0);
		console.log('RESULT', k.padEnd(34), 'base', f(med(b)).padStart(8), ' new', f(med(n)).padStart(8), '  medians', ((med(n) / med(b) - 1) * 100).toFixed(1).padStart(6), '%  pairs', med(d).toFixed(1).padStart(6), `% (${d[d.length >> 2].toFixed(1)} … ${d[(d.length * 3) >> 2].toFixed(1)})`, '  each', b.map(f).join(' '), '|', n.map(f).join(' '));
	}
	const answers = STATES.map(s => [...new Set(res[s].map(x => x.answer))]);
	console.log('RESULT answers', answers.map(a => a.map(x => String(x).slice(0, 200)).join(' || ')).join('  <>  '), JSON.stringify(answers[0]) === JSON.stringify(answers[1]) ? 'THE SAME' : 'DIFFERENT');
};
