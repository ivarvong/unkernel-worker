// Phase 1 guest command list. FLAGS env -> node flags; NOC=1 -> one rep each
const F = process.env.FLAGS ?? "", ENV = process.env.GENV ?? "";
const node = `${ENV} /usr/bin/node ${F}`.trim();
const reps = (n, c) => Array.from({ length: n }, () => c);
const cmds = [
  ...reps(5, `${node} -e 0`),
  ...reps(3, `cd /data/nb && ${node} micro.mjs 1`),
  ...reps(2, `cd /data/nb && ${node} httpbench.mjs http 200 18181`),
  ...reps(2, `cd /data/nb/ex && EXPRESS_PATH=/data/nb/ex/node_modules/express/index.js ${node} /data/nb/httpbench.mjs express 200 18182`),
  `cd /data/nb/ex && rm -rf node_modules package-lock.json /data/nb/npmc && ${node} /usr/lib/node_modules/npm/bin/npm-cli.js install express@5.1.0 --no-audit --no-fund --cache /data/nb/npmc >/dev/null 2>&1; ls node_modules | wc -l`,
  `cd /data/nb/ex && rm -rf node_modules package-lock.json && ${node} /usr/lib/node_modules/npm/bin/npm-cli.js install express@5.1.0 --no-audit --no-fund --offline --cache /data/nb/npmc >/dev/null 2>&1; ls node_modules | wc -l`,
  ...reps(2, `cd /data/nb/tsproj && rm -rf dist && ${node} node_modules/typescript/bin/tsc -p . && ls dist | wc -l`),
  ...reps(2, `cd /data/nb/mpl && ${node} test/rc-svg.test.ts | tail -1`),
];
console.log(JSON.stringify({ cmds: process.env.PRE ? [process.env.PRE, ...cmds] : cmds, outMax: 600 }));
