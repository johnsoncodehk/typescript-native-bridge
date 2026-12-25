# Notes for authors of tools

TNB has the API of TypeScript 6.0.3: `createProgram`, `createWatchProgram`, `createLanguageService`, the type
checker, `tsserver` and its plugins. The syntax trees are TypeScript 6's. The answers of the type checker come from
TypeScript 7.1.2, which runs in the same process. This page has what is worth knowing if your tool calls this API.

## Which programs TypeScript 7 checks

A program is checked by TypeScript 7 when its options come from a config file. The sign is `options.configFilePath`.
`ts.getParsedCommandLineOfConfigFile` sets it. `ts.parseJsonConfigFileContent` and
`ts.convertCompilerOptionsFromJson` set it when you give them the name of the config file.

| | Checked by |
|---|---|
| `tsc -p`, `tsc -b`, and `tsc` in a folder with a `tsconfig.json` | TypeScript 7 |
| `createProgram`, `createWatchProgram` and `createLanguageService` with the options of a config file | TypeScript 7 |
| In the editor, a file of a project with a `tsconfig.json` or `jsconfig.json` | TypeScript 7 |
| `tsc a.ts` and `tsc --ignoreConfig` | TypeScript 6 |
| The API with options that you wrote yourself | TypeScript 6 |
| In the editor, a file that no config file includes, and a project that the editor describes itself (`openExternalProject`) | TypeScript 6 |

What TypeScript 6 checks has its errors and its speed. `transpileModule`, `transpileDeclaration` and
`createSourceFile` do not check types, and work as in TypeScript 6.

## Speed

A request that has a whole file or a whole program checked is much faster than with TypeScript 6. A question
about one expression, such as `checker.getTypeAtLocation`, has to go to TypeScript 7 and back, which takes some
microseconds. A tool that asks millions of them can be slower than with TypeScript 6.

## Files that are not TypeScript

Files such as `.vue`, `.svelte`, `.astro`, `.mdx` and `.gts` work through `extraFileExtensions` and the text that your
host gives, as in TypeScript 6. An import leads to such a file only when the module resolution of your host says so.
When it does, `allowArbitraryExtensions` counts as `true` if the config does not set it.

typescript-eslint does not resolve such imports. There, `X` in `import X from './X.vue'` has the type that your
`declare module '*.vue'` gives it, and is `any` without one.

## Syntax trees

To save memory, a source file gives up its syntax tree after 5 seconds, and parses its text again when somebody
reads the tree. It keeps the tree as long as somebody holds a node of it, or a program that was asked for the file by
its name (`program.getSourceFile`). If your tool walks over `program.getSourceFiles()`, this matters:

- A property that you put on a node, and an entry of a `WeakMap` that has a node as its key, are gone when the file
  has given up its tree.
- So is a change of `statements`. What you put on the source file itself stays.

In a program of a `tsconfig.json`, a declaration in a package that the checker gives can be in a second tree of the same
file: `declaration.getSourceFile() === program.getSourceFile(fileName)` is `false` until somebody has read the tree of
the program's file, and `true` for the declarations that you ask for after that. Compare the `fileName`, or read
`program.getSourceFile(fileName).statements` first.

## Small differences

- **Build information.** `tsc -b` writes the `.tsbuildinfo` file of TypeScript 7. `tsc -p` and the builder programs of
  the API (`createIncrementalProgram`, `createWatchProgram`) write that of TypeScript 6, and cannot read the other.
  The first one that comes after `tsc -b` does not check the project again, but writes all of its output once more, and
  then leaves its own file, which `tsc -b` accepts. The answers are the same. You meet this when one step runs
  `tsc -b`, and another runs `tsc -p` or a plugin of a bundler that checks types with a builder program, on the same
  `.tsbuildinfo` file.
- **`program.emit()` without a builder** writes no `.tsbuildinfo`, also with `incremental` or `composite`. TypeScript 6
  writes one that has only its version in it, and then `tsc -b` calls the project up to date even when it has errors.
  The builder programs above write the whole file. With `createAbstractBuilder` only a solution builder writes it.
- **`sourceFile.imports`** (internal) has the imports that are written in the file. TypeScript 6 also puts those there
  that the compiler adds, such as `react/jsx-runtime`.
- **`program.emit().sourceMaps`** (internal) is empty. The source maps are in the `.map` files that `emit` writes.
- **Completions with `includeSymbol`**: an auto-import has no `symbol`. Its `data` names the file and the export.
- **Half of a surrogate pair**, such as in the type `"\ud83d"`: `type.value` and the name of such a property have
  U+FFFD in its place, as in the API of TypeScript 7. Asking for a property with such a name does not find it.

## Not supported

- `resolveModuleNames` or `resolveModuleNameLiterals` that lead an import to another file than the usual resolution
  does. TypeScript 7 resolves imports itself and does not use the answer of your function.
- `customTransformers` in `program.emit`, for a program that TypeScript 7 checks. It writes the output itself and
  cannot run a transformer that is written in JavaScript, so the call throws.
- Two different versions of TNB in one process. The second one fails with a message that names both.

In a program that TypeScript 7 checks, these answers of your host are not used either. Without `configFilePath` in the
options, TypeScript 6 checks the program and uses all of them.

- `fileExists` that hides a file on the disk: an import still leads to that file. For an import of a package, name the
  file that you want in `paths`. A root file that is not on the disk is hidden as in TypeScript 6.
- `fileExists` that shows a file which only your host has: an import of it is error TS2307. Add the file to the root
  files as well.
  `fork-ts-checker-webpack-plugin` with `build: true` is such a host in its modes `readonly` and `write-tsbuildinfo`,
  which do not write the output of your projects. It reports errors TS6305 and TS2307 when the output was never built:
  run `tsc -b` once before.
- `resolveTypeReferenceDirectives` and `resolveTypeReferenceDirectiveReferences`, and with them the option
  `resolveTypeReferenceDirective` of ts-loader: `/// <reference types="x" />` leads to the file that the usual
  resolution finds, and is error TS2688 when it finds none. Set `typeRoots` to the folder in which `x` is.
- `getDefaultLibFileName` and `getDefaultLibLocation` that lead to library files of your own: the program has the
  libraries of TypeScript, so a global that only your file declares is error TS2304. Set `noLib` and add your file to
  the root files.
- `getParsedCommandLine` that returns `undefined` for a project reference: imports still lead to the declaration files
  of that project, and there is no error TS6053. Leave the reference out of the project references of the program.
- `useCaseSensitiveFileNames` that returns `false` on Linux: an import that writes the name of a file with other upper
  and lower case letters is error TS2307. Write the name as it is on the disk.
- `createHash`, and a `version` that you set on a source file: a builder program does not use them, so another hash does
  not make it check a file again. To have every file checked again, create the builder program without the old one.

A host with a `resolveModuleNames` or `resolveModuleNameLiterals` of its own is asked about imports as in TypeScript 6,
so a tool can keep which file imports which. That is every file with imports when the first program is made, and later
each file that is new, has another text, or has an import that leads to another file now. The names of a file come in the
order of the alphabet, each once, and a literal among them has its text but no position. Only a host that you give to the
API is asked. The hosts that the `tsc` command line makes for itself are not, also when you have changed its code so
that they have such a function.

Such a host is also asked about its root files that are not on the disk: whether
`./<name of the file>`, imported in the same folder, leads there. The answer counts for imports in every folder, and is
asked for again when another file changes.
