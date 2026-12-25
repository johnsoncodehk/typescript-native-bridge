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

`program.getSourceFiles()` lists a `lib.*.d.ts` as one object, and `program.getSourceFile()` gives another one, which
takes its place in the list from then on. In TypeScript 6 they are the same.

## Not supported

- `resolveModuleNames` or `resolveModuleNameLiterals` that lead an import to another file than the usual resolution
  does. TypeScript 7 resolves imports itself and cannot ask your function.
- `customTransformers` in `program.emit`, for a program that TypeScript 7 checks. It writes the output itself and
  cannot run a transformer that is written in JavaScript, so the call throws.
- Two different versions of TNB in one process. The second one fails with a message that names both.
