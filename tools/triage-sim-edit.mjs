#!/usr/bin/env node
/**
 * Edit sessions, TNB against stock. Eight files, each opened in a server of its
 * own and changed 25 times; after every change comes the request an editor sends
 * there:
 *   `name.`        typed as a new statement: the completions behind the dot
 *   `name(`        typed as a new statement: the signature help
 *   `const x = 1;` a new declaration: the errors, warnings and hints of the file
 *   a deletion     of the newest insertion: the hover of a name of the file
 * At the end the original text is put back and a name is hovered once more.
 * The changes come from a seed, so every run makes the same ones.
 *
 * It fails when an answer is not stock's, and when stock itself has answers for
 * fewer requests than ANSWERED: places without an answer compare nothing.
 *
 * Usage: node tools/triage-sim-edit.mjs
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveVolarRoot } from './volar-root.mjs';
import { tnbHarnessEnv, withTsserver } from './tsserver-harness.mjs';

const volarRoot = resolveVolarRoot();
const stockPath = process.env.STOCK_TSSERVER_PATH ?? '/tmp/stock-ts-p3/package/lib/tsserver.js';
const tnbPath = path.join(volarRoot, 'node_modules/typescript/lib/tsserver.js');
const workspace = path.join(volarRoot, 'test-workspace');
const STEPS = 25;
const FILES = [
	'component-meta/#4577/main.vue',
	'component-meta/#5546/main.vue',
	'component-meta/generic/main.vue',
	'component-meta/options-api/component.ts',
	'tsc/#3732/main.ts',
	'tsc/#3164/main.vue',
	'tsc/directives/main.vue',
	'tsc/#2472/main.vue',
];
// TypeScript 7 words the hover or the signature of these otherwise: the members
// of a union in another order, an import by what was exported, no count of the
// other overloads. sim-nav compares those texts; here an answer has to be the same.
const WORDED_OTHERWISE = new Set(['T', 'Row', 'ref', 'Child', 'Generic', 'SubmitPayload', 'defineProps', 'defineModel', 'defineEmits', 'defineComponent']);
// Of 208 requests; stock answers 41, 29, 57 and 30 of these.
const ANSWERED = { completionInfo: 35, signatureHelp: 25, geterr: 50, quickinfo: 27 };

function mulberry32(seed) {
	let a = seed >>> 0;
	return function next() {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const matches = (text, re) => [...text.matchAll(re)];
const names = (text, re) => matches(text, re).flatMap((m) => m[1].split(',')).map((n) => n.trim()).filter(Boolean);

function place(text, offset) {
	const lines = text.slice(0, offset).split('\n');
	return { line: lines.length, offset: lines.at(-1).length + 1 };
}

/** The changes and requests of one file. */
function session(rel, seed) {
	const random = mulberry32(seed);
	const pick = (list) => list[Math.floor(random() * list.length)];
	const file = path.join(workspace, rel);
	const original = fs.readFileSync(file, 'utf8');
	// The first script block of a .vue file, all of a .ts file.
	const script = (text) => {
		const start = rel.endsWith('.vue') ? /<script[^>]*>\n/.exec(text) : null;
		return start ? { from: start.index + start[0].length, to: text.indexOf('</script>') } : { from: 0, to: text.length };
	};
	const values = [...names(original, /^(?:export )?(?:const|let) (\w+)/gm), ...names(original, /^import (\w+) from/gm), ...names(original, /^import \{([^}]*)\}/gm), 'JSON'];
	const functions = [...new Set([...names(original, /(?<![.\w])((?!if|for|switch|while|function|super|default)[a-zA-Z_]\w*)(?:<[^()]*>)?\(/g), 'parseInt'])].filter((name) => !WORDED_OTHERWISE.has(name));

	let text = original;
	let inserted = []; // { at, text }, the newest last
	const steps = [];
	const change = (at, remove, add) => {
		const edit = { start: place(text, at), end: place(text, at + remove), newText: add };
		text = text.slice(0, at) + add + text.slice(at + remove);
		inserted = inserted.map((i) => i.at >= at + remove ? { ...i, at: i.at + add.length - remove } : i);
		return edit;
	};
	const hover = () => {
		const { from, to } = script(text);
		const at = pick(matches(text, /[A-Za-z_$][\w$]*/g).filter((m) => !WORDED_OTHERWISE.has(m[0]) && (values.includes(m[0]) || (m.index >= from && m.index < to)))).index;
		return { command: 'quickinfo', arguments: { file, ...place(text, at) } };
	};
	for (let step = 1; step <= STEPS; step++) {
		const kind = pick(inserted.length ? ['dot', 'paren', 'const', 'delete'] : ['dot', 'paren', 'const']);
		if (kind === 'delete') {
			const last = inserted.pop();
			steps.push({ edit: change(last.at, last.text.length, ''), ...hover() });
			continue;
		}
		// Between two statements of the script: a line that starts one, or the end.
		const { from, to } = script(text);
		const starts = matches(text, /^(?:import|export|const|let|declare|type|interface|define|exactType|_tmp)/gm).map((m) => m.index).filter((i) => i >= from && i < to);
		const at = pick([...starts, to]);
		const declared = inserted.flatMap((i) => names(i.text, /^const (\w+)/g));
		const add = kind === 'dot' ? `${pick([...values, ...declared])}.\n` : kind === 'paren' ? `${pick(functions)}(\n` : `const _tmp${step} = ${pick(['1', "'a'", '[1]', '{ a: 1 }'])};\n`;
		const edit = change(at, 0, add);
		inserted.push({ at, text: add });
		steps.push(kind === 'const'
			? { edit, command: 'geterr', arguments: { delay: 0, files: [file] } }
			: { edit, command: kind === 'dot' ? 'completionInfo' : 'signatureHelp', arguments: { file, ...place(text, at + add.length - 1) } });
	}
	const edit = { start: { line: 1, offset: 1 }, end: place(text, text.length), newText: original };
	text = original;
	steps.push({ edit, ...hover() });
	return { rel, file, original, steps };
}

const joined = (parts) => (parts ?? []).map((p) => p.text).join('');
const describe = {
	completionInfo: (r) => (r.body?.entries ?? []).map((e) => `${e.name} ${e.kind} ${e.kindModifiers ?? ''}`).sort(),
	signatureHelp: (r) => (r.body?.items ?? []).map((i) => joined(i.prefixDisplayParts) + i.parameters.map((p) => joined(p.displayParts)).join(joined(i.separatorDisplayParts)) + joined(i.suffixDisplayParts)),
	quickinfo: (r) => r.body ? [`${r.body.kind} ${r.body.displayString}`] : [],
	geterr: (events) => events.flatMap((e) => e.body.diagnostics.map((d) => `${e.event} ${d.code} ${d.start.line}:${d.start.offset}-${d.end.line}:${d.end.offset}`)).sort(),
};

async function replay(tsserverPath, env, { file, original, steps }) {
	let events = [];
	return withTsserver({
		tsserverPath,
		env,
		args: [
			'--disableAutomaticTypingAcquisition',
			'--globalPlugins', '@vue/typescript-plugin',
			'--pluginProbeLocations', path.join(volarRoot, 'packages/language-server'),
		],
		onEvent: (e) => events.push(e),
	}, async ({ send }) => {
		await send('configure', { preferences: { includeCompletionsWithInsertText: true } });
		await send('updateOpen', { openFiles: [{ file, fileContent: original, projectRootPath: workspace }] });
		const answers = [];
		for (const step of steps) {
			await send('updateOpen', { changedFiles: [{ fileName: file, textChanges: [step.edit] }] });
			try {
				events = [];
				// For geterr the harness returns at `requestCompleted`, after the events.
				let r = await send(step.command, step.arguments);
				if (step.command === 'geterr') r = events.filter((e) => e.event.endsWith('Diag'));
				// "No content available." is an answer; any other failure is an error.
				if (r.success === false && r.message !== 'No content available.') throw new Error(r.message.split('\n')[0]);
				answers.push(describe[step.command](r));
			} catch (e) {
				answers.push([`ERROR ${e.message}`]);
			}
		}
		return answers;
	});
}

const answered = { completionInfo: 0, signatureHelp: 0, geterr: 0, quickinfo: 0 };
let compared = 0, failed = 0;
for (const [i, rel] of FILES.entries()) {
	const s = session(rel, i + 1);
	const stock = await replay(stockPath, process.env, s);
	const tnb = await replay(tnbPath, tnbHarnessEnv(), s);
	for (const [n, step] of s.steps.entries()) {
		compared++;
		if (stock[n].length && !stock[n][0].startsWith('ERROR')) answered[step.command]++;
		if (JSON.stringify(stock[n]) === JSON.stringify(tnb[n])) continue;
		failed++;
		console.log(`FAIL ${rel} step ${n + 1}: ${JSON.stringify(step.edit)} then ${step.command} ${JSON.stringify(step.arguments)}`);
		console.log(`  only stock ${JSON.stringify(stock[n].filter((x) => !tnb[n].includes(x))).slice(0, 600)}`);
		console.log(`  only tnb   ${JSON.stringify(tnb[n].filter((x) => !stock[n].includes(x))).slice(0, 600)}`);
	}
}
const empty = Object.keys(ANSWERED).filter((command) => answered[command] < ANSWERED[command]);
console.log(`${compared} requests compared, ${failed} differ; stock answered ${JSON.stringify(answered)}`);
if (empty.length) console.log(`FAIL stock answered too few of ${empty.join(', ')}; at least ${JSON.stringify(ANSWERED)}`);
process.exit(failed || empty.length ? 1 : 0);
