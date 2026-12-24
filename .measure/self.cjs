// self.cjs <profiles of base, comma separated> <of new>: mean ms by function, on its own and with what it calls; the largest differences
const fs = require('fs'), read = f => {
	const p = JSON.parse(fs.readFileSync(f, 'utf8')), by = new Map(p.nodes.map(n => [n.id, n])), up = new Map(), own = {}, all = {}, keys = new Map();
	for (const n of p.nodes) for (const c of n.children ?? []) up.set(c, n.id);
	const key = n => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber < 0 ? '' : n.callFrame.functionName ? '' : n.callFrame.lineNumber}`;
	const stack = id => { let s = keys.get(id); if (!s) { s = new Set(up.has(id) ? stack(up.get(id)) : []); s.add(key(by.get(id))); keys.set(id, s); } return s; };
	p.samples.forEach((id, i) => { const d = p.timeDeltas[i] / 1000, k = key(by.get(id)); own[k] = (own[k] ?? 0) + d; for (const s of stack(id)) all[s] = (all[s] ?? 0) + d; });
	return { own, all };
}, sides = process.argv.slice(2, 4).map(l => l.split(',').map(read));
for (const kind of ['own', 'all']) {
	const [a, b] = sides.map(runs => { const m = {}; for (const r of runs) for (const k in r[kind]) m[k] = (m[k] ?? 0) + r[kind][k] / runs.length; return m; });
	console.log(`RESULT -- ${kind}: new - base, base, new (ms)`);
	for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort((x, y) => Math.abs((b[y] ?? 0) - (a[y] ?? 0)) - Math.abs((b[x] ?? 0) - (a[x] ?? 0))).slice(0, kind === 'own' ? 24 : 40)) console.log('RESULT', ((b[k] ?? 0) - (a[k] ?? 0)).toFixed(0).padStart(6), (a[k] ?? 0).toFixed(0).padStart(6), (b[k] ?? 0).toFixed(0).padStart(6), k);
}
