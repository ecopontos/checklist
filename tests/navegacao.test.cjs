const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const html = nome => fs.readFileSync(nome, 'utf8');
const paginasComMenu = fs.readdirSync('.').filter(f => f.endsWith('.html') && html(f).includes('<nav class="page-nav">'));

test('WhatsApp permanece acessível pelo endereço direto, sem atalhos nas páginas', () => {
  assert.ok(fs.existsSync('whatsapp-sender.html'));
  for (const pagina of fs.readdirSync('.').filter(f => f.endsWith('.html'))) {
    assert.doesNotMatch(html(pagina), /href="whatsapp-sender\.html"/, pagina);
  }
});

test('a pagina inicial tem um cartao para Roteiros e Clientes', () => {
  assert.match(html('index.html'), /<a href="roteiros\.html" class="card">[\s\S]*?Roteiros e Clientes/);
});

test('toda pagina com menu leva a Roteiros (ou e a propria pagina de Roteiros)', () => {
  assert.ok(paginasComMenu.length >= 6, `esperava varias paginas com menu, achei ${paginasComMenu.join(', ')}`);
  for (const pagina of paginasComMenu) {
    const menu = html(pagina).match(/<nav class="page-nav">[\s\S]*?<\/nav>/)[0];
    const temLink = menu.includes('<a href="roteiros.html">📍 Roteiros</a>');
    const eAPropriaPagina = pagina === 'roteiros.html' && menu.includes('<span class="active">📍 Roteiros</span>');
    assert.ok(temLink || eAPropriaPagina, `${pagina}: o menu nao leva a Roteiros`);
  }
});

test('o link de Roteiros fica logo depois de Inicio nas paginas que ganharam o atalho', () => {
  for (const pagina of ['admin.html', 'agendamentos.html', 'coleta-checklist.html', 'whatsapp-sender.html']) {
    assert.match(html(pagina), /<a href="index\.html">🏠 Início<\/a>\s*\n\s*<a href="roteiros\.html">📍 Roteiros<\/a>/, pagina);
  }
});

test('o menu compartilhado inclui Clientes e a tela permite voltar aos roteiros', () => {
  assert.match(html('nav-menu.js'), /clientes\.html/);
  assert.match(html('clientes.html'), /<a href="roteiros\.html">📍 Roteiros<\/a>/);
});

test('Clientes carrega os padrões e a configuração local antes do módulo', () => {
  assert.match(html('clientes.html'), /<script src="config\.js"><\/script>[\s\S]*?<script src="config\.local\.js"><\/script>[\s\S]*?<script type="module" src="clientes\.js"><\/script>/);
});

test('endereços preenchidos pelo ViaCEP ficam bloqueados para edição manual', () => {
  const conteudo = html('clientes.html');
  assert.match(conteudo, /<label class="span-4">Logradouro <input name="logradouro" readonly/);
  assert.match(conteudo, /<label class="span-2">Bairro <input name="bairro" readonly/);
  assert.match(conteudo, /<input name="cep" inputmode="numeric"/, 'CEP continua editavel');
  assert.match(conteudo, /<small id="cepStatus" class="span-6" role="status">/);
  assert.match(html('clientes.js'), /viacep\.com\.br\/ws\//);
  assert.match(html('clientes.js'), /\['bairro', 'Bairro'\]/);
});

test('todas as paginas com menu listam os mesmos itens, na mesma ordem', () => {
  const itens = pagina => [...html(pagina).match(/<nav class="page-nav">([\s\S]*?)<\/nav>/)[1]
    .matchAll(/<(?:a href="([^"]+)"[^>]*|span class="active"[^>]*)>([^<]+)</g)]
    .map(([, , rotulo]) => rotulo.trim());
  const referencia = itens('roteiros.html');
  assert.ok(referencia.includes('👥 Clientes') && referencia.includes('📈 Dashboard'), referencia.join(', '));
  for (const pagina of paginasComMenu) {
    assert.deepEqual(itens(pagina), referencia, `${pagina}: menu diferente do padrao`);
    assert.equal((html(pagina).match(/<nav class="page-nav">[\s\S]*?<\/nav>/)[0].match(/class="active"/g) || []).length, pagina === 'whatsapp-sender.html' ? 0 : 1, `${pagina}: página ativa incorreta`);
  }
});

test('o estilo compartilhado (ui.css) vem antes do estilo da pagina e do tema', () => {
  for (const pagina of [...paginasComMenu, 'index.html']) {
    const conteudo = html(pagina);
    const ui = conteudo.indexOf('<link rel="stylesheet" href="ui.css">');
    assert.ok(ui > 0, `${pagina}: falta ui.css`);
    assert.ok(ui < conteudo.indexOf('<style>'), `${pagina}: ui.css deve vir antes do <style>`);
    assert.ok(ui < conteudo.indexOf('href="theme.css"'), `${pagina}: ui.css deve vir antes de theme.css`);
  }
});
