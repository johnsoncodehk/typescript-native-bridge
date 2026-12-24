// node keep.cjs <lib folder> : the same build, but a syntax tree that was read stays (as in TypeScript)
const fs = require('fs'), f = process.argv[2] + '/typescript.js'; let s = fs.readFileSync(f, 'utf8');
for (const [a, b] of [[/function scheduleScanSfEviction\((.*?)\) \{/, '$&\n  return;'], [/_hostSfByName\.set\(hostFileName, new WeakRef\(sf\)\);/, '$&(globalThis.__keep ??= new Map()).set(hostFileName, sf);']]) { if (!a.test(s)) throw new Error('not found: ' + a); s = s.replace(a, b); }
fs.writeFileSync(f, s);
