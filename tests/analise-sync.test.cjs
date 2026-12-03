const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('botao manual usa fila compartilhada e conserva identidade legada', async () => {
  const html = fs.readFileSync('analise.html','utf8');
  const moduleScript = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].at(-1)[1];
  assert.match(moduleScript, /import \{ syncPendingColetas \}/);
  assert.doesNotMatch(moduleScript, /pushColetas|crypto\.randomUUID/);
  let calls = 0; const alerts = [];
  const context = vm.createContext({ console,
    alert: message => alerts.push(message),
    document: { getElementById: () => ({ files:[], appendChild(){}, innerHTML:'', onchange:null, onclick:null }) },
    db: { init:async()=>{}, getUnsyncedColetas:()=>[{ id:1, sync_id:null }], db:{ exec:()=>[] } },
    syncPendingColetas: async db => { calls++; assert.equal(db.getUnsyncedColetas()[0].sync_id, null); return {ok:false,error:'offline',pending:1}; }
  });
  const source = moduleScript.replace(/^\s*import .*;$/gm,'').replace(/\n\s*init\(\);\s*$/,'');
  vm.runInContext(source, context); vm.runInContext('renderStats=()=>{}',context);
  assert.doesNotMatch(html, /csvHist|xlsxHist|importHistory|vendor\/(papaparse|xlsx)/, 'sem importadores manuais de histórico');
  await vm.runInContext('forceSyncColetas()',context);
  assert.equal(calls,1); assert.match(alerts[0],/incompleta.*offline/i);
});
