// node heap.cjs <typescript lib folder> <project folder> <file:text to find|> ... : what tsserver holds after searches of the whole project
const fs = require('fs'), path = require('path'), os = require('os'), { spawn, execSync } = require('child_process');
const [,, lib, dir, first, ...names] = process.argv, VUE = process.env.VUE;
const plug = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-')), pd = path.join(plug, 'node_modules/heap-plugin'); fs.mkdirSync(pd, { recursive: true }); fs.writeFileSync(pd + '/package.json', '{"name":"heap-plugin","version":"1.0.0"}');
fs.writeFileSync(pd + '/index.js', `module.exports=()=>({create:i=>{const s=i.session;if(s&&!s.heapAsked){s.heapAsked=1;s.addProtocolHandler('heap',()=>{if(!process.env.NOGC)for(let k=0;k<4;k++)gc();const m=process.memoryUsage();return{response:{heap:m.heapUsed,total:m.heapTotal,rss:m.rss,external:m.external+m.arrayBuffers},responseRequired:true}})}return i.languageService}})`);
const p = spawn('node', ['--expose-gc', '--max-old-space-size=8000', lib + '/tsserver.js', '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--globalPlugins', VUE ? 'heap-plugin,@vue/typescript-plugin' : 'heap-plugin', '--pluginProbeLocations', plug + (VUE ? ',' + VUE : '')], { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '', seq = 0; const w = new Map(); p.stdout.on('data', d => { buf += d; const L = buf.split('\n'); buf = L.pop(); for (const l of L) if (l.startsWith('{')) { const m = JSON.parse(l); if (m.type === 'response') w.get(m.request_seq)?.(m); } });
const send = (command, args) => { p.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n'); return seq; }, req = (c, a) => new Promise(r => w.set(send(c, a), r)), wait = ms => new Promise(r => setTimeout(r, ms));
const kids = () => { try { return execSync(`ps -o pid= --ppid ${p.pid}`, { encoding: 'utf8' }).trim().split(/\s+/).map(Number); } catch { return []; } }, stat = (pid, k) => { try { return Math.round(+new RegExp(k + ':\\s+(\\d+)').exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1] / 1024); } catch { return 0; } };
const cpu1 = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+s[11] + +s[12]) / 100; } catch { return 0; } }, cpu = () => [p.pid, ...kids()].reduce((a, x) => a + cpu1(x), 0);
const out = {}; const hold = async n => { const { body, message } = await req('heap', {}); if (!body) throw new Error(message); out[n] = { heap: Math.round(body.heap / 1048576), total: Math.round(body.total / 1048576), node: Math.round(body.rss / 1048576), go: kids().reduce((a, x) => a + stat(x, 'VmRSS'), 0) }; };
const step = async (n, f) => { const c = cpu(); const r = await f(); out[n + ' cpu'] = +(cpu() - c).toFixed(2); if (r !== undefined) out[n] = r; };
(async () => {
	const [rel, text] = first.split('::'), file = path.join(dir, rel), src = fs.readFileSync(file, 'utf8'), at = t => { const i = src.indexOf(t); if (i < 0) throw new Error('no ' + t); const b = src.slice(0, i).split('\n'); return { file, line: b.length, offset: b.at(-1).length + 1 }; };
	send('configure', { preferences: {}, extraFileExtensions: VUE ? [{ extension: '.vue', isMixedContent: true, scriptKind: 7 }] : [] }); send('open', { file });
	await step('open', async () => { await req('quickinfo', at(text)); }); await hold('opened');
	const refs = async () => { let n = 0; for (const x of [text, ...names]) n += (await req('references', at(x))).body?.refs?.length ?? 0; return n; };
	await step('references', refs); await hold('after references');
	await step('navto', async () => { let n = 0; for (const q of ['cre', 'crea', 'creat', 'create']) n += (await req('navto', { file, searchValue: q, maxResultCount: 1000 })).body?.length ?? 0; return n; });
	await hold('after navto'); await wait(7000); await hold('idle 7 s'); await wait(60000); await hold('idle 67 s');
	send('change', { file, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: ' ' }); await step('edit', async () => { await req('quickinfo', at(text)); }); await wait(7000); await hold('idle after an edit'); await wait(60000); await hold('idle 67 s after an edit');
	await step('navto again', async () => (await req('navto', { file, searchValue: 'create', maxResultCount: 1000 })).body?.length ?? 0); await step('references again', refs); await hold('after both again');
	out.peak = stat(p.pid, 'VmHWM') + kids().reduce((a, x) => a + stat(x, 'VmHWM'), 0); console.log(JSON.stringify(out)); p.kill(); fs.rmSync(plug, { recursive: true, force: true }); process.exit(0);
})().catch(e => { console.error(e); p.kill(); process.exit(1); });
