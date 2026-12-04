const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('campo tipo oferece as opções e preserva valores anteriores', () => {
    const html = fs.readFileSync('clientes.html', 'utf8');
    assert.match(html, /<select name="tipo">/);
    const js = fs.readFileSync('clientes.js', 'utf8');
    const trecho = js.slice(js.indexOf('function definirTipoPessoa('), js.indexOf('\nfunction abrirCadastro()'));
    const opcoes = js.slice(js.indexOf('const opcoesTipoPessoa ='), js.indexOf('\nconst pagina ='));
    const context = vm.createContext({ Option: class {
        constructor(text, value) { this.text = text; this.value = value; this.dataset = {}; }
    } });
    vm.runInContext(opcoes + '\n' + trecho + '\nthis.definirTipoPessoa = definirTipoPessoa;', context);
    const campo = {
        options: [{ value: '' }, { value: 'Morador' }],
        dataset: {},
        replaceChildren(...options) { this.options = options; },
        add(option) { this.options.push(option); }
    };
    context.definirTipoPessoa(campo, 'Tipo antigo', 'pj');
    assert.equal(campo.value, 'Tipo antigo');
    assert.equal(campo.dataset.valorInicial, 'Tipo antigo');
    assert.ok(campo.options.some(option => option.value === 'Tipo antigo'));
    assert.deepEqual(Array.from(campo.options.slice(1, -1), option => option.value),
        ['Condomínio Residencial', 'Condomínio Comercial', 'Pessoa Física', 'Comercial Individual', 'Escola', 'Hospital', 'Hospedagem']);
    context.definirTipoPessoa(campo, 'Morador', 'pf');
    assert.equal(campo.value, 'Morador');
    assert.equal(campo.dataset.valorInicial, 'Morador');
    assert.deepEqual(Array.from(campo.options.slice(1), option => option.value),
        ['Morador', 'Síndico', 'Subsíndico', 'Zelador', 'Administrator', 'Gerente', 'Proprietário', 'Ponto', 'Outro']);
});
