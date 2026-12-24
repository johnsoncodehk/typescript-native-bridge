// configs.cjs <element-plus> <variant>: writes the tsconfig files of a variant
const fs = require('fs'), path = require('path'), { execSync } = require('child_process'), [, , dir, variant] = process.argv;
execSync('git checkout -q -- . ', { cwd: dir }); const R = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), W = (f, o) => fs.writeFileSync(path.join(dir, f), JSON.stringify(o, null, 1));
const clean = { baseUrl: o => { delete o.baseUrl; }, resolution: o => { o.moduleResolution = 'bundler'; }, symlinks: o => { o.preserveSymlinks = false; }, composite: o => { delete o.composite; delete o.outDir; } };
const relative = o => { for (const k in o.paths) o.paths[k] = o.paths[k].map(p => './' + p); };
const single = fixes => { const b = R('tsconfig.base.json'), w = R('tsconfig.web.json'), compilerOptions = { ...b.compilerOptions, ...w.compilerOptions }; relative(compilerOptions); for (const f of fixes) clean[f](compilerOptions); W('tsconfig.json', { compilerOptions, include: w.include, exclude: w.exclude }); };
const variants = {
	'as it is': () => {},
	'references, clean options': () => { const b = R('tsconfig.base.json'); relative(b.compilerOptions); for (const f of ['baseUrl', 'resolution', 'symlinks']) clean[f](b.compilerOptions); W('tsconfig.base.json', b); },
	'one project, old options': () => single([]),
	'one project, no baseUrl': () => single(['baseUrl']),
	'one project, bundler': () => single(['resolution']),
	'one project, no preserveSymlinks': () => single(['symlinks']),
	'one project, no composite': () => single(['composite']),
	'one project, clean options': () => single(['baseUrl', 'resolution', 'symlinks', 'composite']),
};
if (!variant) console.log(Object.keys(variants).join('\n')); else variants[variant]();
