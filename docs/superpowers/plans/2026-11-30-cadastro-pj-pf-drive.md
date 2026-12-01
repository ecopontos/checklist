# Plano de implementação do cadastro PJ e PF no Drive

> Para execução por agentes, usar `superpowers:subagent-driven-development` para revisão por etapa ou `superpowers:executing-plans` para execução direta. Marcar cada passo verificado.

**Objetivo.** Manter clientes, contatos, vínculos e composição dos roteiros pelo app, com seleção manual dos destinatários do WhatsApp.

**Arquitetura.** Um JSON privado por ambiente contém PJs, PFs e vínculos. O Apps Script é o único escritor remoto. A base SQL.js mantém uma cópia local e a fila de alterações. Pontos e roteiros continuam nas abas CadastroPontos e CadastroRoteiros.

**Tecnologias.** JavaScript, SQL.js com persistência do app em IndexedDB, Apps Script, Drive e Sheets. A extração do Access usa PowerShell e DAO em Windows.

**Desenho aprovado.** [Cadastro de clientes e contatos no Drive](../specs/2026-11-30-cadastro-pj-pf-drive-design.md).

## Restrições comuns

- Preservar idRota, os UUIDs idUnico2 validados e as chaves legadas de origem. O telefone próprio recebe o rótulo “Telefone da PJ”.
- Preservar o papel por vínculo, histórico de campanhas e coletas, endereço operacional e seleções individuais. A retirada de um ponto tem efeito somente naquele ponto.
- Manter o fluxo atual durante o ensaio. Separar as configurações, arquivos e dados operacionais de ensaio e produção. Manter exportações com dados reais fora do Git e das pastas incluídas por `prepare-dist.js`.

## Foco de revisão

| Caso | Resultado verificável | Etapa |
| --- | --- | --- |
| Resposta perdida depois da gravação no Drive | Reenvio devolve confirmação sem duplicar a operação | 2 |
| PJ e primeira parada criadas sem rede | O ponto só é enviado depois de confirmada a PJ | 3 |
| Cliente antigo grava um ponto depois da migração | A referência à PJ e o endereço operacional são preservados | 3 |
| Mesmo número em dois vínculos, PF em duas PJs ou PF sem número | Seleção explícita, contexto correto e um envio por mensagem, parada e número | 5 |
| Reexecução da importação com nomes iguais e vínculos incompletos | IDs se mantêm, ambiguidades reaparecem para revisão e o histórico permanece associado | 6 |

## 1. Cadastro local e fila durável

**Arquivos.** `database.js`, `tests/cadastro-app.test.cjs`, `tests/database-indexeddb.test.cjs`.

- [ ] Acrescentar casos ao teste existente e executá-los com `node --experimental-vm-modules --test tests/cadastro-app.test.cjs tests/database-indexeddb.test.cjs`. Confirmar que falta a interface de cadastro.
- [ ] Em `database.js`, migrar bancos existentes com tabelas para PJ, PF, vínculo e operações pendentes. Usar IDs estáveis em texto e chaves legadas separadas por tipo. Conservar campos do desenho, inclusive os dois telefones e os valores de origem. Adicionar ao ponto uma referência opcional `pj_id` e indicação explícita de endereço próprio.
- [ ] Implementar `salvarEntidadeCadastro(tipo, dados)`, `listarEntidadesCadastro(tipo, filtro)` e `retirarEntidadeCadastro(tipo, id)`. Registrar alteração e operação na mesma transação. Cada operação carrega `opId, tipo, id, revBase, dados`. Representar retiradas por estado persistente. Devolver dependências ativas ao tentar retirar uma entidade em uso.
- [ ] Reexecutar os testes. Verificar N:N, encerramento de um único vínculo, retirada impedida enquanto houver uso ativo e recuperação de edição pendente após fechar e abrir o banco. Confirmar a leitura de banco anterior à migração. Registrar o incremento em commit próprio.

## 2. Gravação e leitura do cadastro no Drive

**Arquivos.** `gas/Code.gs`, `google-sync.js`, `tests/helpers/gas-mock.cjs`, `tests/gas-cadastro.test.cjs`, `tests/cadastro-sync.test.cjs`.

- [ ] Escrever casos para dois aparelhos editando registros diferentes, conflito na mesma revisão, resposta perdida e token inválido. Executar `node --experimental-vm-modules --test tests/gas-cadastro.test.cjs tests/cadastro-sync.test.cjs` e confirmar a falha no novo contrato.
- [ ] Acrescentar ação POST `clientesSync` e capacidade correspondente em `status`. Configurar `CADASTRO_CLIENTES_FILE_ID` nas propriedades do script. Usar autenticação de cadastro em leitura e escrita. Arquivo ausente, ilegível ou de versão incompatível gera erro recuperável. Nunca inicializar cadastro vazio sobre um arquivo que falhou ao abrir.
- [ ] Usar `schemaVersion, rev, pjs, pfs, vinculos` e recibos de operações no mesmo documento. Sob o lock do script, reler o documento, validar referências e revisões, aplicar mudanças e persistir dados e recibos juntos. Para retirada de PJ, consultar também as paradas ativas. Serializar essa verificação com a que aceita pontos novos. Devolver `rev, aceitas, conflitos, invalidas` e os registros necessários ao aparelho, inclusive retiradas. Permitir carga completa em aparelho novo.
- [ ] Implementar `syncClientes(db)` em `google-sync.js`. Só reconhecer o lote após validar a capacidade e gravar a resposta localmente. Uma edição feita durante o envio permanece pendente. Um conflito mantém os valores local e remoto até a decisão do operador. Processar falhas por operação identificada.
- [ ] Reexecutar os testes e verificar que a revisão não avança no reenvio, que um servidor antigo não esvazia a fila e que a retirada concorrente com inclusão de ponto mantém as referências válidas. Registrar o incremento.

## 3. Paradas vinculadas à PJ e carga inicial

**Arquivos.** `database.js`, `google-sync.js`, `gas/Code.gs`, `index.html`, `admin.html`, `roteiros.html`, `coleta-checklist.html`, `imprimir.html`. Testes em `tests/cadastro-sync.test.cjs`, `tests/gas-cadastro.test.cjs`, `tests/rotas-drive-sync.test.cjs`, `tests/route-order.test.cjs` e `tests/tipo-residuo-impressao.test.cjs`.

- [ ] Adicionar casos de criação offline, leitura de aparelho vazio, endereço próprio e edição por cliente antigo. Executar `node --experimental-vm-modules --test tests/cadastro-sync.test.cjs tests/gas-cadastro.test.cjs tests/rotas-drive-sync.test.cjs tests/route-order.test.cjs tests/tipo-residuo-impressao.test.cjs`. Confirmar as falhas de vínculo e carga.
- [ ] Estender a tabela CadastroPontos e a leitura, comparação, serialização e aplicação de deltas do `cadastroSync` com `pj_id` e indicação de endereço próprio. Em gravações antigas, campo ausente preserva o valor remoto. Em modo migrado, rejeitar novas paradas sem PJ válida com motivo legível. Conservar a chave idRota e a semântica de ordem, inatividade e exclusão.
- [ ] Centralizar a sequência de sincronização na entrada usada pela inicialização, tela de roteiros e Admin. Confirmar a PJ antes de publicar o ponto dependente. Aplicar o cadastro recebido antes de resolver o ponto. Com o modo migrado ativo no servidor, inicializar inclusive aparelho vazio pelas duas fontes novas e desabilitar a atualização periódica pelo CSV. Manter o modo anterior disponível para o ensaio.
- [ ] Ajustar as consultas compartilhadas por roteiro, coleta e impressão para obter nome e endereço cadastral atuais da PJ e priorizar endereço específico do ponto. Validar que retirada de uma parada, reordenação e atualização de nome preservam o histórico e as demais paradas. Reexecutar os testes da etapa e registrar o incremento.

## 4. Cadastro e manutenção pela equipe

**Arquivos.** Criar `clientes.html` e `clientes.js`. Integrar `nav-menu.js`, `roteiros.html`, `admin.html` e `sw.js`. Estender `tests/client-edit-flow.test.cjs`, `tests/navegacao.test.cjs` e `tests/pwa.test.cjs`.

- [ ] Especificar nos testes a busca e edição de PJ e PF, gestão de vínculos e inclusão de uma PJ existente em um roteiro. Rodar `node --experimental-vm-modules --test tests/client-edit-flow.test.cjs tests/navegacao.test.cjs tests/pwa.test.cjs` e conferir que os novos fluxos ainda falham.
- [ ] Criar a tela Clientes usando as operações da etapa 1. Exibir tipos, endereços, telefones próprios e vínculos com seus papéis. Permitir encontrar uma PF existente e vinculá-la a mais de uma PJ. Mostrar dependências ao retirar um cadastro e oferecer desvinculação individual.
- [ ] No editor do roteiro, selecionar a PJ pelo cadastro e informar endereço próprio quando necessário. Ao retirar uma parada, identificar qual roteiro será afetado. Na edição de contato compartilhado, identificar a PF e listar as PJs vinculadas. Mostrar alterações pendentes e conflitos, com ações para aceitar a versão compartilhada ou reaplicar a edição local na nova revisão.
- [ ] Incluir tela e módulo na navegação e cache offline. Reexecutar os testes e verificar em navegador criação, edição, busca e retirada, reabertura sem rede e conflito entre dois aparelhos. Registrar o incremento.

## 5. Seleção e histórico do WhatsApp

**Arquivos.** `database.js`, `whatsapp-campaign.js`, `whatsapp-sender.js`, `whatsapp-sender.html`, `google-sync.js` e `gas/Code.gs` onde persistem confirmações por ocorrência. Testes em `tests/whatsapp-contatos.test.cjs`, `tests/whatsapp-campaign.test.cjs`, `tests/whatsapp-campaign-persistence.test.cjs`, `tests/whatsapp-ui.test.cjs`, `tests/google-sync-whatsapp.test.cjs` e `tests/gas-whatsapp-current.test.cjs`.

- [ ] Montar um caso com duas PJs, uma PF comum, dois vínculos com o mesmo telefone, uma PF sem número e um telefone próprio da PJ. Rodar os seis arquivos com `node --experimental-vm-modules --test` e confirmar a falha na seleção de vários destinatários.
- [ ] Adaptar `getContatosWhatsapp` e `getWhatsappContactDirectory`. Por parada, retornar candidatos com a identidade da PJ, do vínculo e PF quando aplicável, nome, papel, telefone de exibição e número normalizado. Exibir PF sem número como indisponível. Identificar telefones próprios como “Telefone da PJ”.
- [ ] Em `buildWhatsappQueue` e na tela de envio, permitir selecionar zero, um ou vários destinatários; zero mantém o envio indisponível. Congelar no item confirmado a seleção, o contexto e o número. Agrupar destinos repetidos para a mesma mensagem e parada, preservando as identidades selecionadas. Cada abertura do WhatsApp continua explícita.
- [ ] Persistir progresso por destinatário. Confirmar o primeiro de dois envios e reabrir a campanha deve oferecer o segundo. Ajustar a confirmação compartilhada por ocorrência para respeitar a seleção completa. Ler campanhas antigas com seus slots e números originais. Reexecutar os seis testes e registrar o incremento.

## 6. Importação reproduzível e piloto

**Arquivos.** Criar `legado/exportar-cadastro.ps1`, `legado/conciliar-cadastro.cjs`, `tests/migracao-cadastro.test.cjs` e `docs/migracao-cadastro-pj-pf.md`. Registrar o novo teste em `package.json`. Adaptar `gas-teste/PrepararTeste.gs` e `gas-teste/README.md` para a preparação do ambiente isolado.

- [ ] Criar amostra sintética com paradas APP, UUID sem idPJ, nomes iguais, dois possíveis vínculos para uma PJ, endereço divergente, vínculo sem PF e ponto retirado no app. Rodar `node --test tests/migracao-cadastro.test.cjs` antes da implementação.
- [ ] Extrair em modo de leitura PJs, PFs, vínculos, rotas, roteiros e referências de endereço e tipo. Receber origem e pasta de saída por parâmetro. Conciliar com a base operacional e o mapeamento confirmado. Produzir JSON, carga de pontos e roteiros, mapa estável de IDs e relatório restrito. Uma segunda execução com as mesmas entradas deve gerar os mesmos IDs e totais. Preservar precedência das alterações operacionais e listar diferenças sem correspondência inequívoca.
- [ ] Ensaiar em ambiente isolado com cópia recuperável. Para o arquivo já analisado, reconciliar as 3.376 PJs, 2.252 PFs, 2.313 linhas de contato e 2.136 linhas de rota do Access com os registros importados e pendências justificadas. Conferir as nove linhas de contato incompletas e as 399 PJs com telefone preenchido sem vínculo. Registrar separadamente os acréscimos provenientes do app e as diferenças de uma extração mais recente.
- [ ] Medir bytes, duração de carga e gravação do JSON com o volume real e o comportamento de reenvio depois de timeout. Conferir roteiro conhecido com a equipe por idRota, PJ, endereço, ordem, situação e destinatários. Usar dois aparelhos para edição concorrente e um perfil vazio para validar a primeira carga. Incluir atualização offline, número alterado depois da campanha e retirada de uma única parada.
- [ ] Rodar `npm test` e `npm run prepare-dist`. Verificar que os arquivos de produção do app foram empacotados e que a distribuição está livre de exportações, correspondências e relatórios com dados reais. Registrar os resultados do ensaio e o procedimento de restauração no roteiro de operação. Versionar apenas código, testes sintéticos e instruções.

## Virada operacional

Com o roteiro piloto conferido pela equipe, distribuir o app compatível, combinar a janela e suspender edições. Drenar filas inclusive dos aparelhos que trabalharam offline, repetir a conciliação, guardar cópias do JSON, das abas e das fontes e conferir as pendências do lote final. Ativar o cadastro por ambiente e repetir a abertura do roteiro e do seletor de destinatários. Uma divergência antes da ativação leva à retomada do fluxo anterior. Para retorno depois de novas gravações, suspender edições, exportar o delta desde a ativação e reconciliar as mudanças antes de restaurar o fluxo. A publicação em produção e a migração da base real são etapas operacionais posteriores ao desenvolvimento e ao piloto.
