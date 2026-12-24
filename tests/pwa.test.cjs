const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sw = fs.readFileSync('sw.js', 'utf8');
const precache = JSON.parse(sw.match(/const PRECACHE = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"'));
const manifest = JSON.parse(fs.readFileSync('manifest.webmanifest', 'utf8'));
const NAO_CACHEADOS = new Set(['sw.js', 'prepare-dist.js', 'config.local.js', 'config.local.example.js']);

test('versao do cache do service worker acompanha o package.json', () => {
  const version = sw.match(/const VERSION = '([^']+)'/)[1];
  assert.equal(version, require('../package.json').version,
    'Atualize VERSION em sw.js junto com a versao do app para os PWAs instalados receberem a atualizacao.');
});

test('todos os arquivos de versao (app, instalador e service worker) estao alinhados', () => {
  const versao = require('../package.json').version;
  const tauri = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8')).version;
  const cargoToml = fs.readFileSync('src-tauri/Cargo.toml', 'utf8').match(/^version = "([^"]+)"/m)[1];
  const cargoLock = fs.readFileSync('src-tauri/Cargo.lock', 'utf8').match(/name = "satelite-checklist"\r?\nversion = "([^"]+)"/)[1];
  const alvo = { 'tauri.conf.json': tauri, 'Cargo.toml': cargoToml, 'Cargo.lock': cargoLock };
  for (const [arquivo, valor] of Object.entries(alvo)) {
    assert.equal(valor, versao, `${arquivo} (${valor}) difere do package.json (${versao}); suba todos juntos no release.`);
  }
});

test('versão exibida na página inicial e na administração acompanha o aplicativo', () => {
  const versao = require('../package.json').version;
  for (const pagina of ['index.html', 'admin.html']) {
    const conteudo = fs.readFileSync(pagina, 'utf8');
    const exibida = conteudo.match(/data-app-version>([^<]+)</);
    assert.ok(exibida, `${pagina}: falta a versão visível`);
    assert.equal(exibida[1], `Versão ${versao}`, pagina);
  }
});

test('todo arquivo pre-cacheado existe', () => {
  for (const file of precache.filter(f => f !== './')) {
    assert.ok(fs.existsSync(file), `sw.js pre-cacheia ${file}, que nao existe`);
  }
});

test('todo arquivo do app esta no pre-cache, para funcionar offline', () => {
  const app = fs.readdirSync('.').filter(f => /\.(html|css|js|webmanifest)$/.test(f) && !NAO_CACHEADOS.has(f));
  const extras = ['vendor', 'icons'].flatMap(dir => fs.readdirSync(dir)
    .filter(f => !f.endsWith('.svg')).map(f => `${dir}/${f}`));
  for (const file of [...app, ...extras]) {
    assert.ok(precache.includes(file), `${file} falta no PRECACHE de sw.js`);
  }
});

test('toda pagina declara o manifest e registra o PWA', () => {
  for (const page of fs.readdirSync('.').filter(f => f.endsWith('.html'))) {
    const html = fs.readFileSync(page, 'utf8');
    assert.match(html, /<link rel="manifest" href="manifest.webmanifest">/, page);
    assert.match(html, /<script src="pwa.js" defer><\/script>/, page);
    assert.doesNotMatch(html, /<script src="https?:/, `${page} carrega script externo, que nao funciona offline`);
  }
});

test('manifest aponta para icones existentes, incluindo maskable', () => {
  for (const icon of manifest.icons) assert.ok(fs.existsSync(path.normalize(icon.src)), icon.src);
  assert.ok(manifest.icons.some(i => i.purpose === 'maskable' && i.sizes === '512x512'));
  assert.ok(manifest.icons.some(i => i.purpose === 'any' && i.sizes === '192x192'));
  assert.ok(fs.existsSync(manifest.start_url));
});

test('o cadastro de clientes reabre offline', () => {
  for (const file of ['clientes.html', 'clientes.js']) assert.ok(precache.includes(file), file);
});

// Executa o pwa.js com um navegador mínimo e devolve o que ele registrou.
function carregarPwa({ controller, tauri = false }) {
  const vm = require('node:vm');
  const ouvintes = {}, relogio = { agora: 0 }, chamadas = { update: 0, reload: 0, register: 0 };
  const criar = tag => ({ tag, children: [], ouvintes: {}, setAttribute() {},
    addEventListener(tipo, fn) { this.ouvintes[tipo] = fn; },
    appendChild(filho) { filho.pai = this; this.children.push(filho); },
    remove() { this.pai.children.splice(this.pai.children.indexOf(this), 1); } });
  const body = criar('body'), head = criar('head');
  const on = alvo => (tipo, fn) => { ouvintes[`${alvo}:${tipo}`] = fn; };
  const document = { body, head, visibilityState: 'visible', createElement: criar, addEventListener: on('document'),
    getElementById: id => body.children.find(filho => filho.id === id) || null };
  const registro = { update: async () => { chamadas.update++; } };
  const navigator = { serviceWorker: { controller, addEventListener: on('sw'),
    register: async () => { chamadas.register++; return registro; } } };
  const window = { isSecureContext: true, navigator, addEventListener: on('window'),
    location: { reload: () => { chamadas.reload++; } }, ...(tauri ? { __TAURI_INTERNALS__: {} } : {}) };
  vm.runInNewContext(fs.readFileSync('pwa.js', 'utf8'),
    { window, document, navigator, console, setInterval() {}, Date: { now: () => relogio.agora } });
  return { ouvintes, relogio, chamadas, aviso: () => document.getElementById('pwa-atualizacao') };
}

test('aviso de nova versao aparece uma vez, nao recarrega sozinho e obedece aos botoes', () => {
  const app = carregarPwa({ controller: {} });
  assert.equal(app.aviso(), null);
  app.ouvintes['sw:controllerchange']();
  app.ouvintes['sw:controllerchange']();
  const [, atualizar, depois] = app.aviso().children;
  assert.equal(app.aviso().pai.children.length, 1);
  assert.equal(app.chamadas.reload, 0);
  atualizar.ouvintes.click();
  assert.equal(app.chamadas.reload, 1);
  depois.ouvintes.click();
  assert.equal(app.aviso(), null);
});

test('primeira instalacao nao mostra aviso, mas a atualizacao seguinte mostra', () => {
  const app = carregarPwa({ controller: null });
  app.ouvintes['sw:controllerchange']();
  assert.equal(app.aviso(), null);
  app.ouvintes['sw:controllerchange']();
  assert.ok(app.aviso());
});

test('app aberto por muito tempo procura versao nova, no maximo uma vez por hora', async () => {
  const app = carregarPwa({ controller: {} });
  app.ouvintes['window:load']();
  await new Promise(setImmediate);
  app.ouvintes['document:visibilitychange']();
  assert.equal(app.chamadas.update, 0);
  app.relogio.agora = 60 * 60 * 1000;
  app.ouvintes['document:visibilitychange']();
  app.ouvintes['document:visibilitychange']();
  assert.equal(app.chamadas.update, 1);
});

test('app desktop nao registra service worker nem aviso', () => {
  const app = carregarPwa({ controller: {}, tauri: true });
  assert.equal(app.ouvintes['sw:controllerchange'], undefined);
  assert.equal(app.ouvintes['window:load'], undefined);
});
