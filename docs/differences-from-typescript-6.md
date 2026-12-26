# Differences from TypeScript 6

TNB checks types with TypeScript 7, so its errors are those of TypeScript 7. Microsoft describes what
changed in the [announcement of TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)
and in a [list of details](https://github.com/microsoft/TypeScript/blob/main/tsc/CHANGES.md).

This page has the other differences that we know of. TypeScript 7 itself does the same in all of them, so
TNB does not change them. If you find one that is not here, compare it with `typescript@7`: if that does
not do it either, please [open an issue](https://github.com/johnsoncodehk/typescript-native-bridge/issues).

## In the editor

### Hovers
<!-- Ledger: ts7-hover-text -->

- An imported name shows what was exported: `(alias) function add(a: number): number`. TypeScript 6 shows
  `(alias) add(a: number): number` and a second line, `import add`.
- A variable that is called shows its signature: `const c: (x: string) => number`. TypeScript 6 shows the
  name of its type first: `const c: Callable`.
- The members of a union can stand in another order than in the source: `Pick<T, "label" | "value">` for
  `Pick<T, "value" | "label">`.
- The hover of a parameter shows the text of its `@param` without the tag. The word `@param` itself has no
  hover and no definition. In TypeScript 6 it leads to the parameter.

### Completions with an import

<!-- Ledger: ts7-auto-import-re-exports -->
- A name is offered once for every file that exports it. If `index.ts` has `export * from './origin'`, you see
  two entries. TypeScript 6 shows one.
<!-- Ledger: ts7-deprecated-default-export -->
- A deprecated `export default` is struck through and stands among the other entries. TypeScript 6 puts it at
  the end and does not strike it through.
<!-- Ledger: ts7-autoimport-exports -->
- With `moduleResolution: node10` or `resolvePackageJsonExports: false`, you are also offered what a package
  names only in its `exports`. With the second setting, such an import can then be an error (TS2307), and it
  shows no type before you accept it.
- The properties of an `export =` value are not offered. For `export = box` you see `box`, but not what is in it.
- From a package, you are offered what is in the files that you can import. The names in its other files are not
  offered, nor are those of a `declare module` there: with Astro, `getSecret` of `astro:env/server`.
- A file of a package that exports something of a module that is not installed offers nothing at all.
- An export that is called `_default` is not offered. TypeScript 6 has one entry with this name for each locale of
  `zod`.
- When you complete a member of an interface that your class implements, its type can come without the import.
  This happens when the type is from a package that `package.json` does not list and a listed package exports
  it again, as `vue` does with `Ref` of `@vue/reactivity`. The quick fix at the name adds the import.

### The quick fix that adds a missing import
<!-- Ledger: ts7-import-fix-list -->

It offers more than TypeScript 6:

- a package that another file of the project imports, but that `package.json` does not list
- a package that no file imports yet, also when `dependencies` has more than 10 packages. TypeScript 6 then
  offers it only with `includePackageJsonAutoImports: "on"`. The completion list has such a package only if it
  is linked from your workspace.
- `fs` after `node:fs`, in a project that writes `node:`
- a package that a file of the project adds to with `declare module "…"`, also when `package.json` does not list it

And it does not offer:

- a file of a package that only the package itself imports
- the source of another package by its path
- the properties of `export = { a, b }`
- a default export by the name of its file, when the exported value has a name: for
  `const store = …; export default store` in `useStore.ts`, there is a fix at `store` but none at `useStore`

`node:path` stands before `path`; in TypeScript 6 it is the other way round.

### Other
<!-- Ledger: ts7-signature-help-in-jsx-tag -->
- **Parameter hints in JSX.** At `<Row` in `rows.map(r => <Row r={r} />)`, the hint is about `map(…)`. In
  TypeScript 6 it is about `Row`.
<!-- Ledger: ts7-rename-package-path -->
- **Renaming the name of a package** in an import is refused, as in TypeScript 6, but with another message.
<!-- Ledger: ts7-unsaved-file-project -->
- **A new file that is not saved yet** belongs to your project at once if `include` takes it. In TypeScript 6 it
  has no project until you save it.

## On the command line

<!-- Ledger: ts7-build-other-inputs -->
- **`tsc -b` builds a project again in more cases:** also when a file changed that the project only imports, for
  example a declaration file of a package, or a source file outside of `include`. TypeScript 6 says that the
  project is up to date, even when it has errors now. This needs `incremental` or `composite`; without them only a
  changed `package.json` of a package counts. `tsc -b --watch` does it at once, also when a package is deleted or
  installed again. Files that keep an older time when they are copied over those of a package (`cp -p`, `tar`) are
  not noticed, as in TypeScript 6: use `tsc -b --force` then. npm, pnpm and Yarn do not do this.
<!-- Ledger: ts7-deleted-output -->
- **`tsc -b` after you delete an output folder.** If you delete `a/dist` but not `a/tsconfig.tsbuildinfo`,
  `tsc -b b` takes `a` for up to date and reports TS6305 in `b`. Running it again does not help: use
  `tsc -b --force`, or `tsc -b --clean` instead of deleting the folder. TypeScript 6 does not write `a/dist`
  again either, but reports the error only after a file of `b` has changed.
<!-- Ledger: ts7-build-errors-again -->
- **`tsc -b` repeats an error in every build until it is gone.** TypeScript 6 is silent about some errors from the
  second build on: a `/// <reference path="…" />` to a file that does not exist, an option that needs another
  one in a `composite` project, and with `noCheck` also errors of the syntax or of a declaration file. And with
  `noEmitOnError`, an error in `tsconfig.json` itself, such as an unknown option, counts too: nothing is written
  until it is gone.
<!-- Ledger: ts7-jsx-runtime-edit -->
- **`tsc --incremental` can miss an error after a change of your own JSX runtime**, if `jsxImportSource` leads to
  a file of the project through `paths`. Delete the `.tsbuildinfo` file to see it.

## In the API

<!-- Ledger: ts7-heritage-qualifier-type -->
- `checker.getTypeAtLocation` answers `any` for `A` in `implements A.B` and in an interface's `extends A.B`, as it
  does in other type references. TypeScript 6 answers `typeof A`.
<!-- Ledger: ts7-completion-insert-text -->
- Completion entries always have their `insertText`, such as `?.field`, also when the client did not set
  `includeCompletionsWithInsertText`. TypeScript 6 leaves such entries out, or gives them without it.
