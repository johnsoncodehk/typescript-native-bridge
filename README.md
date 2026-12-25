# typescript-native-bridge (TNB)

[![npm](https://img.shields.io/npm/v/typescript-native-bridge)](https://www.npmjs.com/package/typescript-native-bridge)

**The type checker of TypeScript 7, for tools that still need TypeScript 6.**

TypeScript 7 is written in Go and checks types much faster. But `vue-tsc`, `svelte-check`,
typescript-eslint and many editor plugins do not run on it, because they are written for the
JavaScript API of TypeScript 6.

TNB takes the place of the `typescript` package. Your tools get the API of TypeScript 6.0.3, and
the types are checked by TypeScript 7.1.2. You add one override. Your code and the settings of your
tools stay as they are.

Time and memory on [element-plus](https://github.com/element-plus/element-plus), a library of Vue components:

| | TypeScript 6.0.3 | TNB |
|---|---|---|
| Check the project with `vue-tsc` | 15.7 s, 1.0 GB | **5.4 s**, 0.9 GB |
| Lint 190 files with the type-aware rules of typescript-eslint | 25.4 s, 1.4 GB | **17.0 s**, 1.2 GB |
| Work on one component in the editor: 40 edits, hovers, errors, completions | 12.6 s, 1.0 GB | **6.9 s**, 0.8 GB |

(December 2026, median of 3 to 5 runs on one GitHub runner with 4 cores.)

ESLint is not faster in every project. The recommended type-aware rules take about as long as with TypeScript 6 on
vuejs/core, and less on hono and nest. If you turn on every type-aware rule, vuejs/core takes 13 to 24 % longer.

If you only run `tsc`, use [`typescript@7`](https://www.npmjs.com/package/typescript) itself.

## Install

Replace `<version>` with an exact version: the newest one is in the badge above.

**pnpm**

```yaml
# pnpm-workspace.yaml
overrides:
  typescript: npm:typescript-native-bridge@<version>
```

If your packages get `typescript` from a `catalog:`, change the entry in the catalog too.

**npm**

```jsonc
// package.json
{
  "devDependencies": {
    "typescript": "npm:typescript-native-bridge@<version>"
  },
  "overrides": {
    "typescript": "$typescript"
  }
}
```

**Yarn**

```jsonc
// package.json
{
  "resolutions": {
    "typescript": "npm:typescript-native-bridge@<version>"
  }
}
```

```yaml
# .yarnrc.yml (Yarn 2 and later)
nodeLinker: node-modules
```

Then install again and check a project. The first check prints this line:

```
▎ TNB ACTIVE — `typescript` is the tsgo-backed fork
```

`tsc --version` prints `6.0.3`, because that is the version your tools have to see.

## Use it in VS Code

VS Code comes with its own TypeScript. To use the one of your project:

1. Add this to `.vscode/settings.json`:

   ```jsonc
   {
     "js/ts.tsdk.path": "node_modules/typescript/lib",
     "js/ts.tsdk.promptToUseWorkspaceVersion": true
   }
   ```

2. Open a TypeScript file, run **TypeScript: Select TypeScript Version** from the Command Palette, and
   choose **Use Workspace Version**.

Cursor and other editors that are built on VS Code work the same way.

## What changes for you

**Errors are those of TypeScript 7.** Code that passes with TypeScript 6 can have new errors. They are
the same that you will see when you move to TypeScript 7. Microsoft describes the changes in the
[announcement of TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)
and in a [list of details](https://github.com/microsoft/TypeScript/blob/main/tsc/CHANGES.md).

**A few things in the editor look different**, such as the text of some hovers and the order of some
quick fixes. They are in [Differences from TypeScript 6](https://github.com/johnsoncodehk/typescript-native-bridge/blob/master/docs/differences-from-typescript-6.md).

**Code without a config file is still checked by TypeScript 6**, for example `tsc a.ts`, or a file in the
editor that no `tsconfig.json` or `jsconfig.json` includes.

If TNB does something that neither TypeScript 6 nor TypeScript 7 does, it is a bug. Please
[open an issue](https://github.com/johnsoncodehk/typescript-native-bridge/issues) with a small example.

## What it works with

| | |
|---|---|
| Type checkers | `tsc`, `vue-tsc`, `svelte-check`, `astro check`, Glint 1, `mdx-tsc` |
| Linters | typescript-eslint with type-aware rules, `tsslint` |
| Editors | VS Code and other editors that use `tsserver`, also with the Vue plugin |

Other tools that use the API of the `typescript` package should work too. If you write such a tool, see
[Notes for authors of tools](https://github.com/johnsoncodehk/typescript-native-bridge/blob/master/docs/api.md).

It runs on Node.js 20.19 and later, on macOS and Windows (x64 and arm64), and on Linux with glibc 2.35 or later
(x64, arm64 and arm).

**It does not work with:**

- **Alpine Linux** and other systems with musl, because of [a limit of Go](https://github.com/golang/go/issues/13492).
  In Docker, run the type check in a stage with `node:24-slim`, and copy the result into your Alpine stage.
- **Yarn Plug'n'Play.** TypeScript 7 cannot find packages through it, so `nodeLinker: node-modules` is needed.
- **Tools that change the output with code of their own:** `ng build` and `ngc` of Angular, `ts-jest`, and `mtc` of Marko.
  TypeScript 7 writes the output itself and cannot run that code, so these tools stop with an error. The editor extension of
  Angular works.
- **Glint 2** (`ember-tsc`). It changes the source text of `tsc` when it starts, and does not find the text that it looks for.

## If something goes wrong

| What you see | What to do |
|---|---|
| The line `TNB ACTIVE` does not appear | Run `node -p "require('typescript/package.json').name"` in the project. If it does not print `typescript-native-bridge`, the override is not used. It has to be at the root of the repository. In pnpm 11 it has to be in `pnpm-workspace.yaml`, not in `package.json`. Then install again. |
| It works in the terminal but not in the editor | Do both steps of [Use it in VS Code](#use-it-in-vs-code). The override alone is not enough. |
| `bridge shared library not found` | Look at the supported systems above. If yours is there, install again without `--no-optional`. To install for another system, name all three: `npm install --os=linux --cpu=x64 --libc=glibc`. |
| `… was built for typescript-native-bridge …` | Parts of two versions are installed. Delete `node_modules` and install again. |
| `this process already runs typescript-native-bridge …` | Two packages load different versions of TNB. Give all of them the same one. |
| Yarn prints `YN0066: … Cannot apply hunk` | Nothing. It is only a warning about Yarn's own patch for TypeScript. |

To go back, remove the override and install again.

## Build it yourself

You need Go and a C compiler.

```bash
git clone https://github.com/johnsoncodehk/typescript-native-bridge
cd typescript-native-bridge
npm run setup
```

To use the result in another project, set the override to `link:<path to the folder>` (pnpm).

[AGENTS.md](https://github.com/johnsoncodehk/typescript-native-bridge/blob/master/AGENTS.md) explains how it
works inside, and [Changes to TypeScript 7](https://github.com/johnsoncodehk/typescript-native-bridge/blob/master/docs/changes-to-typescript-7.md)
lists every place where TNB changes what TypeScript 7 does.

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). This package is a derivative work of
[TypeScript](https://github.com/microsoft/TypeScript) and [typescript-go](https://github.com/microsoft/typescript-go)
by Microsoft. It is not made by Microsoft.
