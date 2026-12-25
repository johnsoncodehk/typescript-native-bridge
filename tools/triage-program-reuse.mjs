#!/usr/bin/env node
/**
 * When a language service outside tsserver takes a new program from its host:
 * not across unchanged getProgram() calls, and before every request.
 *
 * Reuse.
 *
 * Stock's LanguageService.getProgram() runs isProgramUptoDate before deciding
 * whether to re-create the program. The thin tsgo program's SourceFile.version
 * used to report the Go content hash, which never matches
 * host.getScriptVersion, so isProgramUptoDate always returned false and every
 * getProgram() rebuilt the whole thin program.
 *
 * This witness pins the createLanguageService path (a LanguageServiceHost with
 * NO projectService): SourceFile.version reports a frozen snapshot of
 * host.getScriptVersion captured at createTsgoProgram time, so an unchanged
 * host yields the same program object across getProgram() calls.
 *
 * Exit 0: two getProgram() calls with no host change return the same program
 * object. Exit 1: the program was rebuilt (the divergence).
 *
 * Root names. A program's getRootFileNames() are the names it was created with.
 * They used to be the host's present list for a language service: the list
 * never differed from the program's, so a file added to it was missing until
 * another change made a new program, and an earlier program named files that it
 * does not have. Nor does an earlier program find a file that it has looked for,
 * when that came later and a later program has it.
 *
 * Requests. A service has no program until something synchronizes it with its
 * host, and an outdated one after the host changed. Every method that answers
 * from the program is asked (1) as the first request of a service and (2) as
 * the first request after the host changed a file's text, added a file and
 * changed its compiler options; the same request asked again after getProgram()
 * has to give the same answer. Five methods read the program before
 * synchronizing: they threw in (1), and in (2) four of them answered with the
 * old options. The table names every method of the service, so a new one has to
 * be placed.
 *
 * Earlier programs. tsgo holds one state per config, so a later program or
 * service of the same config can change what an earlier program's checker and
 * diagnostics are answered from: the texts, the options, the root files. The
 * earlier one still has to give its own answer, and where that is gone, an
 * error that says so; never the answer for the later one's inputs. Its own
 * answer is required where nothing changed, from the program a service holds,
 * whose host has the texts, and from one that read files on disk that are as
 * they were: a bundler plugin makes a program per entry and goes back and
 * forth between them.
 *
 * Extra roots. A host may name saved files that the tsconfig does not cover
 * (svelte2tsx names its global declarations that way): there from the start,
 * added, rewritten, taken off the list and put back. tsgo gets the host's list
 * as such; a relative name is in the host's directory, not in the process's.
 * Only a file whose text is not on disk is open in it: every open file costs a
 * search for its project on every change, and all of a project's files used to
 * be opened.
 *
 * Usage: node tools/triage-program-reuse.mjs [path/to/typescript.js]
 */
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = require(path.resolve(process.argv[2] ?? path.join(repoRoot, 'lib', 'typescript.js')));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnb-program-reuse-'));
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'esnext' }, include: ['*.ts'] }));

const mainPath = path.join(dir, 'main.ts');
let scriptVersion = '1';
let mainText = 'export const x: number = 1;\n';

// Each project is new to the bridge, whose state is per process: its own config.
function createProject() {
    const root = fs.mkdtempSync(path.join(dir, 'project-'));
    const configFilePath = path.join(root, 'tsconfig.json');
    fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, target: 'esnext', module: 'esnext', moduleResolution: 'bundler', types: [], paths: { shapes: ['./main.ts'] } }, include: ['*.ts'] }));
    const file = name => path.join(root, name);
    const scripts = new Map();
    const write = (name, text) => scripts.set(file(name), { text, version: (scripts.get(file(name))?.version ?? 0) + 1 });
    const main = `export interface Shape { area(): number }
export class Square implements Shape { area() { return 4; } }
export function measure(shape: Shape, scale: number) { return shape.area() * scale; }
// TODO later
export const total = measure(new Square(), 2);
function idle(count: number) { const wrong: string = count; }
`;
    const user = "import { measure, Square, Shape } from 'shapes';\nexport const three = measure(new Square(), 3);\n";
    write('main.ts', main);
    write('user.ts', user);
    write('broken.ts', 'export const = 1;\n');
    // what 'shapes' means after the change of options
    write('other.ts', 'export class Square { side = 1; }\nexport function measure(shape: Square, label: string) { return label + shape.side; }\n');
    for (const [fileName, { text }] of scripts) fs.writeFileSync(fileName, text);
    let options = { strict: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [], paths: { shapes: ['./main.ts'] }, pathsBasePath: root, outDir: file('out'), configFilePath };
    const ls = ts.createLanguageService({
        getScriptFileNames: () => [...scripts.keys()],
        getScriptVersion: f => String(scripts.get(f)?.version ?? 1),
        getScriptSnapshot: f => {
            const text = scripts.get(f)?.text ?? ts.sys.readFile(f);
            return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
        },
        getCurrentDirectory: () => root,
        getCompilationSettings: () => options,
        getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
        fileExists: f => scripts.has(f) || ts.sys.fileExists(f),
        readFile: f => scripts.get(f)?.text ?? ts.sys.readFile(f),
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories,
        useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
        getNewLine: () => '\n',
    });
    return {
        ls,
        file,
        at: (name, text, word = text) => {
            const index = scripts.get(file(name)).text.indexOf(text);
            if (index < 0) throw new Error(`fixture ${name} has no ${JSON.stringify(text)}`);
            return index + text.indexOf(word);
        },
        length: name => scripts.get(file(name)).text.length,
        edit: () => {
            write('main.ts', 'export const added = 1;\n' + main);
            write('broken.ts', '\nexport const = 1;\n');
            write('added.ts', user.replace('three', 'four').replace("'shapes'", "'./main'"));
            options = { ...options, paths: { shapes: ['./other.ts'] } };
        },
    };
}

const format = ts.getDefaultFormatCodeSettings('\n');
/** How to ask each method that answers from the program. */
const requests = {
    getSyntacticDiagnostics: ({ ls, file }) => ls.getSyntacticDiagnostics(file('broken.ts')),
    getSemanticDiagnostics: ({ ls, file }) => ls.getSemanticDiagnostics(file('main.ts')),
    getRegionSemanticDiagnostics: ({ ls, file }) => ls.getRegionSemanticDiagnostics(file('main.ts'), [{ pos: 0, end: 10 }]) ?? 'small file',
    getSuggestionDiagnostics: ({ ls, file }) => ls.getSuggestionDiagnostics(file('main.ts')),
    getCompilerOptionsDiagnostics: ({ ls }) => ['none expected', ...ls.getCompilerOptionsDiagnostics()],
    getProgram: ({ ls }) => ls.getProgram().getRootFileNames(),
    getSemanticClassifications: ({ ls, file, length }) => ls.getSemanticClassifications(file('main.ts'), ts.createTextSpan(0, length('main.ts'))),
    getEncodedSemanticClassifications: ({ ls, file, length }) => ls.getEncodedSemanticClassifications(file('main.ts'), ts.createTextSpan(0, length('main.ts')), ts.SemanticClassificationFormat.TwentyTwenty),
    getCompletionsAtPosition: ({ ls, file, at }) => ls.getCompletionsAtPosition(file('main.ts'), at('main.ts', 'area() * scale'), {}),
    getCompletionEntryDetails: ({ ls, file, at }) => ls.getCompletionEntryDetails(file('main.ts'), at('main.ts', 'area() * scale'), 'area', format, undefined, {}, undefined),
    getCompletionEntrySymbol: ({ ls, file, at }) => ls.getCompletionEntrySymbol(file('main.ts'), at('main.ts', 'area() * scale'), 'area', undefined)?.name,
    getQuickInfoAtPosition: ({ ls, file, at }) => ls.getQuickInfoAtPosition(file('user.ts'), at('user.ts', 'measure(')),
    getSignatureHelpItems: ({ ls, file, at }) => ls.getSignatureHelpItems(file('user.ts'), at('user.ts', 'new Square(), 3'), {}),
    getRenameInfo: ({ ls, file, at }) => ls.getRenameInfo(file('user.ts'), at('user.ts', 'measure('), {}),
    findRenameLocations: ({ ls, file, at }) => ls.findRenameLocations(file('main.ts'), at('main.ts', 'measure'), false, false, {}),
    getDefinitionAtPosition: ({ ls, file, at }) => ls.getDefinitionAtPosition(file('user.ts'), at('user.ts', 'measure(')),
    getDefinitionAndBoundSpan: ({ ls, file, at }) => ls.getDefinitionAndBoundSpan(file('user.ts'), at('user.ts', 'measure(')),
    getTypeDefinitionAtPosition: ({ ls, file, at }) => ls.getTypeDefinitionAtPosition(file('main.ts'), at('main.ts', 'shape.area')),
    getImplementationAtPosition: ({ ls, file, at }) => ls.getImplementationAtPosition(file('main.ts'), at('main.ts', 'Shape {')),
    getReferencesAtPosition: ({ ls, file, at }) => ls.getReferencesAtPosition(file('main.ts'), at('main.ts', 'measure')),
    findReferences: ({ ls, file, at }) => ls.findReferences(file('main.ts'), at('main.ts', 'measure')),
    getFileReferences: ({ ls, file }) => ls.getFileReferences(file('main.ts')),
    getDocumentHighlights: ({ ls, file, at }) => ls.getDocumentHighlights(file('main.ts'), at('main.ts', 'measure'), [file('main.ts'), file('user.ts')]),
    getNavigateToItems: ({ ls }) => ls.getNavigateToItems('measure'),
    prepareCallHierarchy: ({ ls, file, at }) => ls.prepareCallHierarchy(file('main.ts'), at('main.ts', 'measure')),
    provideCallHierarchyIncomingCalls: ({ ls, file, at }) => ls.provideCallHierarchyIncomingCalls(file('main.ts'), at('main.ts', 'measure')),
    provideCallHierarchyOutgoingCalls: ({ ls, file, at }) => ls.provideCallHierarchyOutgoingCalls(file('main.ts'), at('main.ts', 'measure')),
    provideInlayHints: ({ ls, file, length }) => ls.provideInlayHints(file('main.ts'), ts.createTextSpan(0, length('main.ts')), { includeInlayFunctionLikeReturnTypeHints: true }),
    getTodoComments: ({ ls, file }) => ls.getTodoComments(file('main.ts'), [{ text: 'TODO', priority: 0 }]),
    getCodeFixesAtPosition: ({ ls, file, at }) => ls.getCodeFixesAtPosition(file('main.ts'), at('main.ts', 'idle'), at('main.ts', 'idle') + 4, [6133], format, {}),
    getCombinedCodeFix: ({ ls, file }) => ls.getCombinedCodeFix({ type: 'file', fileName: file('main.ts') }, 'unusedIdentifier_delete', format, {}),
    getApplicableRefactors: ({ ls, file, at }) => ls.getApplicableRefactors(file('main.ts'), { pos: at('main.ts', 'shape.area()'), end: at('main.ts', 'shape.area()') + 12 }, {}),
    getEditsForRefactor: ({ ls, file, at }) => ls.getEditsForRefactor(file('main.ts'), format, { pos: at('main.ts', 'shape.area()'), end: at('main.ts', 'shape.area()') + 12 }, 'Extract Symbol', 'constant_scope_0', {}),
    getMoveToRefactoringFileSuggestions: ({ ls, file, at }) => ls.getMoveToRefactoringFileSuggestions(file('main.ts'), at('main.ts', 'measure'), {}),
    organizeImports: ({ ls, file }) => ls.organizeImports({ type: 'file', fileName: file('user.ts') }, format, {}),
    getEditsForFileRename: ({ ls, file }) => ls.getEditsForFileRename(file('main.ts'), file('renamed.ts'), format, {}),
    getEmitOutput: ({ ls, file }) => ls.getEmitOutput(file('main.ts')),
    preparePasteEditsForFile: ({ ls, file, at }) => ls.preparePasteEditsForFile(file('main.ts'), [{ pos: at('main.ts', 'export const total'), end: at('main.ts', 'function idle') }]),
};
/** The rest: one file's syntax, or no question about the host's state. */
const withoutProgram = [
    'applyCodeActionCommand', 'cleanupSemanticCache', 'clearSourceMapperCache', 'commentSelection', 'dispose', 'getAutoImportProvider',
    'getBraceMatchingAtPosition', 'getBreakpointStatementAtPosition', 'getCurrentProgram', 'getDocCommentTemplateAtPosition',
    'getEncodedSyntacticClassifications', 'getFormattingEditsAfterKeystroke', 'getFormattingEditsForDocument', 'getFormattingEditsForRange',
    'getIndentationAtPosition', 'getJsxClosingTagAtPosition', 'getLinkedEditingRangeAtPosition', 'getNameOrDottedNameSpan', 'getNavigationBarItems',
    'getNavigationTree', 'getNonBoundSourceFile', 'getOutliningSpans', 'getSmartSelectionRange', 'getSourceMapper', 'getSpanOfEnclosingComment',
    'getSupportedCodeFixes', 'getSyntacticClassifications', 'isValidBraceCompletionAtPosition', 'mapCode', 'toLineColumnOffset', 'toggleLineComment',
    'toggleMultilineComment', 'uncommentSelection',
    // works on the answer of findReferences, and tsserver calls it only after that
    'updateIsDefinitionOfReferencedSymbols',
    // needs runWithTemporaryFileUpdate, which only tsserver's project has
    'getPasteEdits',
];

/** A program names the files it was created with, and a file the host adds is in the next one. */
function checkRootNames() {
    // how to make a program of `names`, a later one from the earlier
    const programs = {
        'a language service': ({ root, options, state }) => {
            const ls = ts.createLanguageService({
                ...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
                getCompilationSettings: () => options, getScriptFileNames: () => state.names, getScriptVersion: () => '1',
                getScriptSnapshot: f => { const text = ts.sys.readFile(f); return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text); },
                getCurrentDirectory: () => root, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
            });
            return () => ls.getProgram();
        },
        'createProgram': ({ options, state }) => oldProgram => ts.createProgram({ rootNames: state.names, options, oldProgram }),
        'createProgram with relative names': ({ options, state }) => {
            state.nameOf = f => path.relative(process.cwd(), f);
            return oldProgram => ts.createProgram({ rootNames: state.names, options, oldProgram });
        },
    };
    const failures = [];
    for (const [name, create] of Object.entries(programs)) {
        const root = fs.mkdtempSync(path.join(dir, 'roots-'));
        fs.mkdirSync(path.join(root, 'src'));
        const configFilePath = path.join(root, 'tsconfig.json');
        fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, include: ['src'] }));
        fs.writeFileSync(path.join(root, 'src/main.ts'), "import './late';\naddedLater;\n");
        fs.writeFileSync(path.join(root, 'added.d.ts'), 'declare const addedLater: 1;\n');
        const { options } = ts.getParsedCommandLineOfConfigFile(configFilePath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
        const state = { names: [], nameOf: f => f };
        const programOf = create({ root, options, state });
        const [main, late, added] = ['src/main.ts', 'src/late.ts', 'added.d.ts'].map(f => state.nameOf(path.join(root, f)));
        const expect = (what, actual, expected) => {
            if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${name}, ${what}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`);
        };
        const errors = program => program.getSemanticDiagnostics().map(d => d.code);

        state.names = [main];
        const earlier = programOf();
        expect('errors before', errors(earlier), [2882, 2304]);
        fs.writeFileSync(path.join(root, 'src/late.ts'), 'export {};\n');
        state.names = [main, late, added];
        expect('names of the program after the host added a file', earlier.getRootFileNames(), [main]);
        const later = programOf(earlier);
        expect('errors after', errors(later), []);
        expect('names of the later program', later.getRootFileNames(), [main, late, added]);
        expect('names of the earlier program', earlier.getRootFileNames(), [main]);
        expect('errors of the earlier program', errors(earlier), [2882, 2304]);
        expect('reasons for the added file', later.getFileIncludeReasons().get(later.getSourceFile(added)?.resolvedPath)?.length, 1);
    }
    if (failures.length) throw new Error(`the root names are not the program's own:\n  ${failures.join('\n  ')}`);
}

function answerOf(request, project) {
    try {
        return JSON.stringify(request(project), (key, value) => key === 'file' ? value.fileName ?? value : value)?.replaceAll(path.dirname(project.file('x')), '') ?? 'nothing';
    }
    catch (e) {
        return `threw ${e.message}`;
    }
}

function checkRequests() {
    const failures = [];
    const named = [...Object.keys(requests), ...withoutProgram];
    const methods = Object.keys(createProject().ls);
    for (const method of methods) if (!named.includes(method)) failures.push(`${method}: not in the table`);
    for (const method of named) if (!methods.includes(method)) failures.push(`${method}: in the table, not a method`);
    const brief = answer => answer.length > 300 ? `${answer.slice(0, 300)}… (${answer.length})` : answer;
    for (const [method, request] of Object.entries(requests)) {
        const project = createProject();
        const compare = when => {
            const first = answerOf(request, project);
            project.ls.getProgram();
            const again = answerOf(request, project);
            if (/^(threw .*|nothing|\[\]|\{\})$/s.test(again)) failures.push(`${method}: no answer to compare ${when}: ${again}`);
            else if (first !== again) failures.push(`${method} ${when}\n    first: ${brief(first)}\n    again: ${brief(again)}`);
        };
        compare('as the first request');
        project.edit();
        compare('after the host changed');
        project.ls.dispose();
    }
    if (failures.length) throw new Error(`${failures.length} of the requests did not answer from the host's state:\n  ${failures.join('\n  ')}`);
    return Object.keys(requests).length;
}

/** Each case returns the programs to ask, in order: whose texts they have, and whether the answer may be the error instead. */
const earlierPrograms = {
    'a service after an edit': ({ service, edit }) => {
        const ls = service(), earlier = ls.getProgram();
        edit('later');
        const later = ls.getProgram();
        return [[() => earlier, 'earlier'], [() => later, 'later']];
    },
    'createProgram with an old program after a change on disk': ({ program, rewrite }) => {
        const earlier = program();
        rewrite('later');
        const later = program(earlier);
        return [[() => earlier, 'earlier'], [() => later, 'later']];
    },
    'createProgram without one after a change on disk': ({ program, rewrite }) => {
        const earlier = program();
        rewrite('later');
        const later = program();
        return [[() => earlier, 'earlier'], [() => later, 'later']];
    },
    'a watch program after a change on disk': ({ watch, rewrite }) => {
        const watching = watch(), earlier = watching.program();
        rewrite('later');
        watching.changed();
        const later = watching.program();
        return [[() => earlier, 'earlier'], [() => later, 'later']];
    },
    'createProgram twice, nothing changed': ({ program }) => {
        const first = program(), second = program(first), third = program();
        return [[() => first, 'earlier'], [() => second, 'earlier'], [() => third, 'earlier']];
    },
    'a service and createProgram, nothing changed': ({ service, program }) => {
        const ls = service(), held = ls.getProgram(), other = program();
        return [[() => held, 'earlier'], [() => other, 'earlier'], [() => ls.getProgram(), 'earlier'], [() => other, 'earlier']];
    },
    'a service with unsaved text and createProgram': ({ service, edit, program }) => {
        const ls = service();
        edit('later');
        const held = ls.getProgram(), other = program();
        return [[() => other, 'earlier'], [() => held, 'later'], [() => other, 'earlier'], [() => held, 'later'], [() => ls.getProgram(), 'later']];
    },
    'a service that has not been asked since an edit, and createProgram': ({ service, edit, program }) => {
        const ls = service(), held = ls.getProgram();
        edit('later');
        const other = program();
        return [[() => other, 'earlier'], [() => held, 'earlier'], [() => ls.getProgram(), 'later'], [() => held, 'earlier']];
    },
    'a service and createProgram with a text of its own host': ({ service, program, use }) => {
        const held = service().getProgram();
        use(held);
        const other = program(undefined, { text: 'later' });
        return [[() => other, 'later'], [() => held, 'earlier'], [() => other, 'later'], [() => held, 'earlier']];
    },
    'two services with other options': ({ service }) => {
        const strict = service().getProgram(), loose = service({ strict: false }).getProgram();
        return [[() => loose, 'earlier'], [() => strict, 'earlier'], [() => loose, 'earlier'], [() => strict, 'earlier']];
    },
    'createProgram twice with other options': ({ program }) => {
        const strict = program(), loose = program(undefined, { strict: false });
        return [[() => strict, 'earlier'], [() => loose, 'earlier'], [() => strict, 'earlier'], [() => loose, 'earlier']];
    },
    'createProgram twice, the later one with another root': ({ program }) => {
        const first = program(), more = program(undefined, { extraRoot: true });
        return [[() => first, 'earlier'], [() => more, 'earlier'], [() => first, 'earlier'], [() => more, 'earlier']];
    },
    'createProgram twice, a root that only the earlier one has changes on disk': ({ program, rewriteExtraRoot }) => {
        program();
        const more = program(undefined, { extraRoot: true }), later = program();
        rewriteExtraRoot();
        return [[() => more, 'earlier'], [() => later, 'earlier']];
    },
    'createProgram, and a change on disk that tsgo hears of with a request of a service': ({ program, service, watch, rewrite, b }) => {
        const first = program(), watching = watch(), ls = service();
        ls.getQuickInfoAtPosition(b, 0);
        rewrite('changed');
        watching.changed();
        ls.getQuickInfoAtPosition(b, 0);
        return [[() => first, 'earlier']];
    },
    'createProgram twice, the later one with a text of its own host': ({ program, use }) => {
        const first = program();
        use(first);
        const other = program(undefined, { text: 'later' });
        return [[() => first, 'earlier'], [() => other, 'later'], [() => first, 'earlier']];
    },
    'createProgram twice, a file changes on disk under a text of the later one': ({ program, rewrite }) => {
        const first = program(), other = program(undefined, { text: 'later' });
        rewrite('changed');
        return [[() => other, 'later'], [() => first, 'earlier'], [() => other, 'later']];
    },
    // The time stamps of some file systems have whole seconds, so that a change can leave the stamp as it was.
    'createProgram twice, a change on disk that the time stamp does not show under a text of the later one': ({ program, rewrite, use }) => {
        rewrite('earlier', { coarseTime: true });
        const first = program();
        use(first);
        use(program(undefined, { text: 'later' }));
        rewrite('changed', { coarseTime: true });
        return [[() => first, 'earlier']];
    },
    'createProgram twice, the later one a while after such a change and with a text of its own': ({ program, rewrite, use, wait }) => {
        rewrite('earlier', { coarseTime: true });
        const first = program();
        use(first);
        rewrite('changed', { coarseTime: true });
        wait();
        use(program(undefined, { text: 'later' }));
        return [[() => first, 'earlier']];
    },
    'createProgram twice, the later one with a text of its own host, over a file written just now': ({ program, rewrite }) => {
        rewrite('earlier', { coarseTime: true });
        const first = program(), other = program(undefined, { text: 'later' });
        return [[() => first, 'earlier'], [() => other, 'later'], [() => first, 'earlier']];
    },
    // tsgo keeps a file that was once opened as a root
    'two services, the later one with another root': ({ service }) => {
        const held = service().getProgram(), more = service({ extraRoot: true }).getProgram();
        return [[() => more, 'earlier'], [() => held, 'earlier'], [() => held, 'earlier']];
    },
    // Nothing changes: files that were written just now have no time stamp to go by
    'a watch program, then a service': ({ watch, service }) => {
        const watching = watch(), held = watching.program(), other = service().getProgram();
        return [[() => other, 'earlier'], [() => held, 'earlier'], [() => watching.program(), 'earlier']];
    },
    'createProgram, then a service, then createProgram': ({ program, service }) => {
        const first = program(), other = service().getProgram(), last = program();
        return [[() => other, 'earlier'], [() => first, 'earlier'], [() => last, 'earlier'], [() => other, 'earlier']];
    },
    'a disposed service': ({ service, edit }) => {
        const ls = service(), earlier = ls.getProgram();
        ls.dispose();
        edit('later');
        const other = service().getProgram();
        return [[() => earlier, 'earlier'], [() => other, 'later']];
    },
};

function checkEarlierPrograms() {
    const failures = [];
    for (const [name, run] of Object.entries(earlierPrograms)) {
        const root = fs.mkdtempSync(path.join(dir, 'earlier-'));
        const a = path.join(root, 'a.ts'), b = path.join(root, 'b.ts'), configFilePath = path.join(root, 'tsconfig.json');
        const textOf = version => (version === 'later' ? '// another first line\n' : '') + `export function f(): { ${version}: true } { return null!; }\n`;
        fs.writeFileSync(a, textOf('earlier'));
        fs.writeFileSync(b, "import { f } from './a';\nexport const value = f();\nexport const wrong: number = value;\nexport type Root = InExtraRoot;\n");
        const extraRoot = path.join(root, 'extra', 'root.ts');
        fs.mkdirSync(path.dirname(extraRoot));
        fs.writeFileSync(extraRoot, 'type InExtraRoot = 1;\n');
        fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, include: ['*.ts'] }));
        const { fileNames, options: configOptions } = ts.getParsedCommandLineOfConfigFile(configFilePath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
        const unsaved = new Map();
        // Tools keep what they know of a file under its SourceFile, which a program never replaces.
        const sourceFiles = new Map(), sourceFilesOf = program => [a, b].map(f => program.getSourceFile(f));
        const made = program => {
            if (!sourceFiles.has(program)) sourceFiles.set(program, sourceFilesOf(program));
            return program;
        };
        const { now } = Date, justNow = Math.ceil(now() / 1000) + 30; // however long the case takes
        const asked = run({
            b,
            use: program => program.getTypeChecker().getTypeAtLocation(program.getSourceFile(a).statements[0].name),
            wait: () => { Date.now = () => now() + 60_000; },
            rewrite: (version, { coarseTime } = {}) => {
                fs.writeFileSync(a, textOf(version));
                if (coarseTime) fs.utimesSync(a, justNow, justNow);
            },
            rewriteExtraRoot: () => fs.writeFileSync(extraRoot, 'type InExtraRootNoMore = 1;\n'),
            edit: version => unsaved.set(a, { text: textOf(version), version: (unsaved.get(a)?.version ?? 0) + 1 }),
            program: (oldProgram, { text, extraRoot: withExtraRoot, ...changed } = {}) => {
                const options = { ...configOptions, ...changed }, host = ts.createCompilerHost(options), { readFile, getSourceFile } = host;
                if (text) {
                    host.readFile = f => f === a ? textOf(text) : readFile.call(host, f);
                    host.getSourceFile = (f, ...rest) => f === a ? ts.createSourceFile(f, textOf(text), ...rest) : getSourceFile.call(host, f, ...rest);
                }
                return made(ts.createProgram({ rootNames: withExtraRoot ? [...fileNames, extraRoot] : fileNames, options, host, oldProgram }));
            },
            service: ({ extraRoot: withExtraRoot, ...changed } = {}) => {
                const service = ts.createLanguageService({
                    ...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
                    getCompilationSettings: () => ({ ...configOptions, ...changed }), getScriptFileNames: () => withExtraRoot ? [...fileNames, extraRoot] : fileNames,
                    getScriptVersion: f => String(unsaved.get(f)?.version ?? 0),
                    getScriptSnapshot: f => { const text = unsaved.get(f)?.text ?? ts.sys.readFile(f); return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text); },
                    getCurrentDirectory: () => root, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
                });
                const { getProgram } = service;
                service.getProgram = () => made(getProgram.call(service));
                return service;
            },
            watch: () => {
                const callbacks = new Map();
                const sys = { ...ts.sys, watchFile: (f, callback) => (callbacks.set(path.basename(f), () => callback(f, ts.FileWatcherEventKind.Changed)), { close() {} }), watchDirectory: () => ({ close() {} }), setTimeout: undefined, clearTimeout: undefined };
                const watching = ts.createWatchProgram(ts.createWatchCompilerHost(configFilePath, {}, sys, ts.createSemanticDiagnosticsBuilderProgram, () => {}, () => {}));
                return { program: () => made(watching.getProgram().getProgram()), changed: () => callbacks.get('a.ts')() };
            },
        });
        for (const [index, [programOf, version]] of asked.entries()) {
            const program = programOf();
            const file = program.getSourceFile(b);
            const { name: value } = file.statements[1].declarationList.declarations[0];
            const own = {
                text: `{ ${version}: true; }`,
                strict: program.getCompilerOptions().strict,
                extraRoot: program.getRootFileNames().includes(extraRoot),
            };
            const questions = {
                checker: () => {
                    const checker = program.getTypeChecker();
                    return { ...own, text: checker.typeToString(checker.getTypeAtLocation(value)), strict: !checker.isTypeAssignableTo(checker.getNullType(), checker.getStringType()) };
                },
                'checker, in the file with the text': () => {
                    const checker = program.getTypeChecker(), { name } = program.getSourceFile(a).statements[0];
                    return { ...own, text: checker.typeToString(checker.getTypeAtLocation(name)).replace('() => ', '') };
                },
                diagnostics: () => {
                    const diagnostics = program.getSemanticDiagnostics(file);
                    return { ...own, text: ts.flattenDiagnosticMessageText(diagnostics.find(d => d.code === 2322)?.messageText, '\n').match(/'(.*?)' is not/)?.[1], extraRoot: !diagnostics.some(d => d.code === 2304) };
                },
                emit: () => {
                    let text;
                    program.emit(file, (_, content) => { text = content; }, /*cancellationToken*/ undefined, /*emitOnlyDtsFiles*/ true, /*customTransformers*/ undefined, /*forceDtsEmit*/ true);
                    return { ...own, text: text.match(/value: (\{[^}]*\})/)?.[1].replace(/\s+/g, ' ') };
                },
            };
            const hasExtraRoot = [!!program.getSourceFile(extraRoot), program.getSourceFiles().some(f => path.basename(f.fileName) === 'root.ts')];
            if (hasExtraRoot.some(has => has !== own.extraRoot)) failures.push(`${name}: program ${index + 1} has the files of another one`);
            for (const [question, ask] of Object.entries(questions)) {
                let answer;
                try { answer = JSON.stringify(ask()); }
                catch (e) { answer = `throws ${e.message}`; }
                if (answer !== JSON.stringify(own)) failures.push(`${name}: program ${index + 1}, ${question}: ${answer} instead of ${JSON.stringify(own)}`);
            }
            const kept = sourceFiles.get(program);
            for (const [i, file] of sourceFilesOf(program).entries()) if (file !== kept[i]) failures.push(`${name}: program ${index + 1} has another SourceFile object for ${path.basename(file.fileName)} than before`);
        }
        Date.now = now;
    }
    if (failures.length) throw new Error(`${failures.length} answers of a program that are not its own:\n  ${failures.join('\n  ')}`);
    return Object.keys(earlierPrograms).length;
}

function checkExtraRoots() {
    const root = fs.mkdtempSync(path.join(dir, 'extra-'));
    const file = name => path.join(root, name);
    fs.mkdirSync(file('src'));
    fs.mkdirSync(file('shim'));
    const main = file('src/main.ts'), configFilePath = file('tsconfig.json');
    const mainText = 'first;\nsecond;\n';
    fs.writeFileSync(main, mainText);
    for (const name of ['first', 'second']) fs.writeFileSync(file(`shim/${name}.d.ts`), `declare const ${name}: '${name}';\n`);
    for (let i = 0; i < 20; i++) fs.writeFileSync(file(`src/other${i}.ts`), 'export {};\n');
    fs.writeFileSync(configFilePath, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es5'] }, include: ['src'] }));
    const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(configFilePath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
    let names = fileNames, unsaved, rewritten = false;
    const ls = ts.createLanguageService({
        ...ts.sys, useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
        getCompilationSettings: () => options, getScriptFileNames: () => names,
        getScriptVersion: f => f === main && unsaved || f === file('shim/first.d.ts') && rewritten ? '2' : '1',
        getScriptSnapshot: f => { const text = f === main && unsaved || ts.sys.readFile(f); return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text); },
        getCurrentDirectory: () => root, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
    });
    const failures = [];
    const expect = (when, shims, position = 0) => {
        names = [...fileNames, ...shims.map(name => file(`shim/${name}.d.ts`))];
        const answer = {
            unknown: ls.getSemanticDiagnostics(main).filter(d => d.code === 2304).map(d => d.messageText.match(/'(.*)'/)[1]),
            first: ls.getDefinitionAtPosition(main, position)?.map(d => path.basename(d.fileName)) ?? [],
        };
        const wanted = { unknown: ['first', 'second'].filter(name => !shims.includes(name)), first: shims.includes('first') ? ['first.d.ts'] : [] };
        if (JSON.stringify(answer) !== JSON.stringify(wanted)) failures.push(`${when}: ${JSON.stringify(answer)} instead of ${JSON.stringify(wanted)}`);
    };
    expect('from the start', ['first']);
    // how many texts each request from here on sends to tsgo
    const sent = [];
    const { client } = globalThis[Symbol.for('typescript-native-bridge.bridgeState')], { apiRequest } = client;
    client.apiRequest = function (method, params, ...rest) {
        if (method === 'updateSnapshot' || method === 'createSnapshot') sent.push(Object.keys((params.changes ?? params).fileSystem?.files ?? {}).length);
        return apiRequest.call(this, method, params, ...rest);
    };
    expect('one more', ['first', 'second']);
    fs.writeFileSync(file('shim/first.d.ts'), `\ndeclare const first: 'rewritten';\n`);
    rewritten = true;
    expect('rewritten', ['first', 'second']);
    const type = ls.getQuickInfoAtPosition(main, 0)?.displayParts.map(part => part.text).join('');
    if (type !== `const first: "rewritten"`) failures.push(`rewritten: the type is ${type}`);
    expect('one less', ['second']);
    expect('put back', ['second', 'first']);
    if (!sent.length || sent.some(count => count > 0)) failures.push(`with every text on disk, the requests send ${JSON.stringify(sent)} texts to tsgo instead of none`);
    sent.length = 0;
    unsaved = `\n${mainText}`;
    expect('with unsaved text', ['second', 'first'], 1);
    if (Math.max(...sent) !== 1) failures.push(`with one unsaved text, the requests send ${JSON.stringify(sent)} texts to tsgo instead of one`);
    client.apiRequest = apiRequest;
    ls.dispose();
    const relative = ts.createProgram({ rootNames: ['src/main.ts', 'shim/first.d.ts', 'shim/second.d.ts'], options, host: { ...ts.createCompilerHost(options), getCurrentDirectory: () => root } });
    const errors = relative.getSemanticDiagnostics(relative.getSourceFile('src/main.ts')).map(d => d.messageText);
    if (errors.length) failures.push(`relative root names: ${JSON.stringify(errors)}`);
    if (failures.length) throw new Error(`extra roots:\n  ${failures.join('\n  ')}`);
}

const host = {
    getScriptFileNames: () => [mainPath],
    getScriptVersion: () => scriptVersion,
    getScriptSnapshot: f => (f === mainPath ? ts.ScriptSnapshot.fromString(mainText) : undefined),
    getCurrentDirectory: () => dir,
    getCompilationSettings: () => ({ strict: true, noEmit: true, target: ts.ScriptTarget.ESNext, configFilePath: path.join(dir, 'tsconfig.json') }),
    getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => '\n',
};

try {
    const ls = ts.createLanguageService(host);
    const program1 = ls.getProgram();
    const program2 = ls.getProgram();
    if (program1 !== program2) {
        throw new Error('program was rebuilt across unchanged getProgram() calls — program reuse did not hold');
    }

    // A content-only edit (host version + snapshot change) must rebuild.
    scriptVersion = '2';
    mainText = 'export const x: number = 2;\n';
    const program3 = ls.getProgram();
    if (program1 === program3) {
        throw new Error('program was reused after a content change — change detection did not hold');
    }
    checkRootNames();

    const asked = checkRequests();
    const cases = checkEarlierPrograms();
    checkExtraRoots();
    console.log(`check:program-reuse ok (reuse on unchanged host; rebuild on content change; ${asked} requests answer from the host's state; an earlier program gives its own answer, ${cases} cases)`);
}
finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
