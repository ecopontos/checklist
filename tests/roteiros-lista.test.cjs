const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('lista exige roteiro e exibe endereço resolvido da parada', () => {
    const html = fs.readFileSync('roteiros.html', 'utf8');
    const source = html.slice(html.indexOf('        function renderClients() {'), html.indexOf('        function normalizeOrganizerOrder('));
    const elements = {
        routeFilter: { value: '' },
        searchClient: { value: '' },
        btnOrganizeRoute: {},
        clientsBody: { innerHTML: '', rows: [], appendChild(row) { this.rows.push(row); } }
    };
    let queries = 0;
    const db = {
        db: { exec() { queries++; return [{ columns: ['id_rota', 'ordem', 'ativo', 'cliente'], values: [['1', 1, 1, 'Escola']] }]; } },
        getClientesByRoteiro() { return [{ id_rota: '1', logradouro: 'Rua A', numero: '10', complemento: 'Fundos', cep: '88000-000' }]; }
    };
    const document = { getElementById: id => elements[id], createElement: () => ({}) };
    const context = vm.createContext({ db, document, esc: value => String(value ?? ''), abreviarIdRota: value => value });
    vm.runInContext(source + '\nthis.renderClients = renderClients;', context);
    context.renderClients();
    assert.equal(queries, 0);
    assert.equal(elements.clientsBody.rows.length, 0);
    assert.equal(elements.btnOrganizeRoute.disabled, true);
    elements.routeFilter.value = '1';
    context.renderClients();
    assert.equal(queries, 1);
    assert.match(elements.clientsBody.rows[0].innerHTML, /Rua A, 10, Fundos, 88000-000/);
});
