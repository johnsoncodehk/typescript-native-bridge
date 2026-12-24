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
 * does not have.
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
        fs.writeFileSync(path.join(root, 'src/main.ts'), 'addedLater;\n');
        fs.writeFileSync(path.join(root, 'added.d.ts'), 'declare const addedLater: 1;\n');
        const { options } = ts.getParsedCommandLineOfConfigFile(configFilePath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
        const state = { names: [], nameOf: f => f };
        const programOf = create({ root, options, state });
        const [main, added] = ['src/main.ts', 'added.d.ts'].map(f => state.nameOf(path.join(root, f)));
        const expect = (what, actual, expected) => {
            if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${name}, ${what}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`);
        };
        const errors = program => program.getSemanticDiagnostics().map(d => d.code);

        state.names = [main];
        const earlier = programOf();
        expect('errors before', errors(earlier), [2304]);
        state.names = [main, added];
        expect('names of the program after the host added a file', earlier.getRootFileNames(), [main]);
        const later = programOf(earlier);
        expect('errors after', errors(later), []);
        expect('names of the later program', later.getRootFileNames(), [main, added]);
        expect('names of the earlier program', earlier.getRootFileNames(), [main]);
        expect('reasons for the added file', later.getFileIncludeReasons().get(later.getSourceFile(added)?.resolvedPath)?.length, 1);
    }
    if (failures.length) throw new Error(`the root names are not the program's own:\n  ${failures.join('\n  ')}`);
}

function answerOf(request, project) {
    try {
        return JSON.stringify(request(project))?.replaceAll(path.dirname(project.file('x')), '') ?? 'nothing';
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
    console.log(`check:program-reuse ok (reuse on unchanged host; rebuild on content change; ${asked} requests answer from the host's state)`);
}
finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
