// nav.cjs <lib folder> <project> <file> <profile folder/prefix> [idle ms]: tsserver; a search, idle, an edit, idle, the search again; a CPU profile of each search
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process');
const [, , lib, dir, rel, out, idle = 60000] = process.argv, VUE = process.env.VUE;
const plug = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-')), pd = path.join(plug, 'node_modules/prof-plugin'); fs.mkdirSync(pd, { recursive: true }); fs.writeFileSync(pd + '/package.json', '{"name":"prof-plugin","version":"1.0.0"}');
fs.writeFileSync(pd + '/index.js', `const {Session}=require('inspector'),fs=require('fs');let s;module.exports=()=>({create:i=>{const x=i.session;if(x&&!x.asked){x.asked=1;x.addProtocolHandler('prof',r=>{const a=r.arguments;if(a.start){s=new Session();s.connect();s.post('Profiler.enable');s.post('Profiler.setSamplingInterval',{interval:200});s.post('Profiler.start')}else s.post('Profiler.stop',(e,p)=>{fs.writeFileSync(a.out,JSON.stringify(p.profile));s.disconnect()});return{response:{},responseRequired:true}})}return i.languageService}})`);
const p = spawn('node', ['--max-old-space-size=8000', lib + '/tsserver.js', '--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents', '--globalPlugins', VUE ? 'prof-plugin,@vue/typescript-plugin' : 'prof-plugin', '--pluginProbeLocations', plug + (VUE ? ',' + VUE : '')], { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] });
let rest = [], seq = 0; const w = new Map(); p.stdout.on('data', d => { rest.push(d); if (d.at(-1) !== 10) return; const L = Buffer.concat(rest).toString().split('\n'); rest = []; for (const l of L) if (l.startsWith('{')) { const m = JSON.parse(l); if (m.type === 'response') w.get(m.request_seq)?.(m); } });
const send = (command, args) => { p.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n'); return seq; }, req = (c, a) => new Promise(r => w.set(send(c, a), r)), wait = ms => new Promise(r => setTimeout(r, ms));
const cpu = () => { const s = fs.readFileSync(`/proc/${p.pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+s[11] + +s[12]) * 10; };
(async () => {
	send('configure', { extraFileExtensions: VUE ? [{ extension: '.vue', isMixedContent: true, scriptKind: 7 }] : [] });
	const file = path.join(dir, rel); send('open', { file }); await req('quickinfo', { file, line: 1, offset: 1 });
	for (const n of ['first', 'again']) {
		await req('prof', { start: true }); let line = n;
		for (const q of ['cre', 'crea', 'creat', 'create']) { const c = cpu(), t = performance.now(), b = (await req('navto', { file, searchValue: q, maxResultCount: 1000 })).body?.length; line += ` | ${q} ${b}: wait ${Math.round(performance.now() - t)} CPU ${cpu() - c}`; }
		await req('prof', { out: `${out}-${n}.cpuprofile` }); console.log('RESULT', path.basename(out), line);
		if (n === 'first') { await wait(7000); send('change', { file, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: ' ' }); await req('quickinfo', { file, line: 1, offset: 1 }); await wait(+idle); }
	}
	p.kill(); fs.rmSync(plug, { recursive: true, force: true }); process.exit(0);
})();
