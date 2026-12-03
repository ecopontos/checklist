# Deploy do Web App (Code.gs)

## Cadastro só pelo app — API 18

O cadastro não tem mais fonte externa. Paradas, roteiros, PJs e PFs vêm
apenas do próprio app, sincronizados por `cadastroSync` (abas `CadastroPontos` e
`CadastroRoteiros`) e `clientesSync` (arquivo JSON em `CADASTRO_CLIENTES_FILE_ID`).
A API 18 removeu a leitura do CSV do Drive (`roteirosCsv`), o snapshot das abas
legadas (`GET <URL>` sem `action` e `?action=roteiros`), as filas
`routeChanges`/`clientChanges` e as consultas `getRouteChanges`/`confirmRouteChanges`.
Toda parada ativa precisa de uma PJ (`pj_id`). As abas `tblRotas`, `shtClientes`,
`tblRoteiros`, `AlteracoesRoteiros` e `AlteracoesClientes` e a propriedade
`DRIVE_FOLDER_ID` não são mais usadas e podem ser arquivadas.

## Novas inclusões — app 1.8.0 / API 17

Esta versão acrescenta a capacidade `novidadesRoteiros` no status e a ação POST
`novidadesRoteiro` (token de alterações e chave do roteiro). A aba automática
`NovidadesRoteiros` registra o vínculo e o atendimento de cada inclusão. A coluna
`Inclusao` é acrescentada ao fim de `CadastroPontos`; `Inclusao ID` e `Roteiro Chave`
ocupam as colunas 9 e 10 de `Coletas`. As primeiras oito colunas permanecem iguais.

Na implantação futura, atualizar o GAS antes de distribuir o app. Realizar uma
consulta autenticada de novidades para um roteiro e confirmar resposta `ok:true`
e `novidadesRoteiros:true`. Isso
estabelece uma única base inicial, compartilhada por todos os aparelhos, registrada
na propriedade `NOVIDADES_BASELINE_V1`. A base inicial não recebe o destaque NOVO.
Não apagar essa propriedade nem a aba para reinicializar um aparelho.

O cadastro efetivo vem de `CadastroPontos` (paradas não excluídas) e dos aliases
de `CadastroRoteiros`. Inclusões feitas no app têm identidade e data próprias. A importação da mesma lista em um aparelho novo não cria novidades.

O destaque termina após retorno salvo com quantidade positiva ou intercorrência,
na data da inclusão ou depois, para o mesmo episódio e roteiro. Coletas de apps
antigos sem identidade de episódio só são associadas quando o contexto é inequívoco;
após transferências repetidas ao mesmo roteiro, esses registros não encerram o
destaque automaticamente. Reimprimir não registra ciência.

Falha na fonte ou GAS antigo preserva o estado local e informa indisponibilidade
das novidades. As funções anteriores de cadastro/coleta continuam disponíveis.
O código preparado no repositório não atualiza automaticamente o deploy remoto.

## Configuração inicial

1. Crie uma planilha Google Sheets (vazia, qualquer nome) — copie o ID dela
   da URL: `https://docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`.
2. Crie no Google Drive um arquivo de clientes vazio, `cadastro-clientes.json`,
   com o conteúdo `{"schemaVersion":1,"rev":0,"pjs":[],"pfs":[],"vinculos":[],"recibos":[]}`
   e copie o ID dele da URL.
3. Acesse https://script.google.com/, crie um novo projeto.
4. Apague o conteúdo padrão de `Code.gs` e cole o conteúdo de
   `gas/Code.gs` deste repositório.
5. Crie também uma pasta no Google Drive para os PDFs de checklist e copie o
   ID dela da URL (`https://drive.google.com/drive/folders/<ID>`).
6. Em "Configurações do projeto" (ícone de engrenagem) > "Propriedades do
   script", adicione:
   - `SPREADSHEET_ID` = o ID copiado no passo 1
   - `CADASTRO_CLIENTES_FILE_ID` = o ID do arquivo do passo 2
   - `CHECKLISTS_FOLDER_ID` = o ID da pasta de checklists criada agora
   - `ROUTE_CHANGES_TOKEN` = o token do cadastro, um segredo compartilhado
     pelos apps com pelo menos 32 caracteres (`A-Z`, `a-z`, `0-9`, hífen ou
     sublinhado)
7. Clique em "Implantar" > "Nova implantação" > tipo "App da Web".
   - Executar como: **Eu** (sua conta)
   - Quem tem acesso: **Qualquer pessoa**
8. Autorize as permissões solicitadas (acesso a Sheets e Drive).
9. Copie a URL do Web App gerada (termina em `/exec`) — essa é a URL que
   vai no campo "URL do Web App do Google Apps Script" em `admin.html`.

## Atualização sem trocar a URL dos aplicativos

Para publicar uma alteração, não crie outra implantação de produção:

1. Abra o mesmo projeto no Apps Script.
2. Acesse "Implantar" > "Gerenciar implantações".
3. Edite a implantação ativa.
4. Selecione "Nova versão" e confirme a implantação.

O Deployment ID e a URL `/exec` permanecem os mesmos. Todos os aplicativos
que já usam essa URL passam a acessar o backend novo sem reconfiguração.

O arquivo `gas/appsscript.json` mantém a seção `webapp` com acesso
`ANYONE_ANONYMOUS` e execução como `USER_DEPLOYING`. Não remova essa seção:
ela preserva o ponto de entrada público quando o projeto é enviado pelo
`clasp`.

## Teste manual pós-deploy

Teste com `curl` (substitua `<URL>` pela URL do passo 9):

```bash
curl "<URL>?action=status"
```

Esperado: `"ok":true`, `"service":"satelite-gas"`, `"apiVersion":18`,
`"routeChangesConfigured":true` (token do cadastro definido),
`"clientesConfigurado":true` e `"cadastro":true`.

```bash
curl -X POST "<URL>" -H "Content-Type: text/plain;charset=utf-8" \
  -d '{"coletas":[{"id_rota":"SAT01-1","data":"2026-07-21","cliente":"CEPON","roteiro":"SAT01","quantidade":3,"intercorrencia":"","sync_id":"teste-curl"}]}'
```

Esperado: `{"ok":true,"count":1}`, e uma nova linha na aba "Coletas" da
planilha configurada.

Para testar a consulta da última coleta de um roteiro (o nome deve ser o
mesmo gravado na coluna `Roteiro`):

```bash
curl "<URL>?action=ultimaColeta&roteiro=SAT01"
```

Esperado: `{"ok":true,"data":"2026-07-21"}` com a data mais recente do
roteiro, ou `{"ok":true,"data":null}` se ele ainda não tiver coletas.

Para testar a busca de intercorrências da última coleta de cada cliente de
um roteiro (mesmo nome gravado na coluna `Roteiro`):

```bash
curl "<URL>?action=intercorrenciasRoteiro&roteiro=SAT01"
```

Esperado: `{"ok":true,"data":[{"id_rota":"SAT01-1","data":"2026-07-21","intercorrencia":"recusou coleta"}]}`,
com um item por cliente cuja última coleta no roteiro teve intercorrência
registrada, ou `{"ok":true,"data":[]}` se nenhum teve.

Para consultar a fila consolidada de intercorrências atuais, sem escolher um
roteiro:

```bash
curl "<URL>?action=intercorrenciasAtuais"
```

O contrato introduzido na API 11 continua disponível nas versões seguintes
(`apiVersion` traz a versão atual):
`{"ok":true,"apiVersion":16,"source":"intercorrenciasAtuais","generatedAt":"...","data":[...],"quality":{...}}`.
O GAS escolhe a última coleta de cada ponto pela maior data civil e, em empate,
pela última linha gravada. Só então remove os pontos cuja coleta escolhida não
tem intercorrência; uma coleta com quantidade zero continua válida. A resposta
usa `syncId` como `occurrenceId` e gera um digest estável para linhas legadas
sem esse identificador. O resultado permanece em cache por até cinco minutos e
é invalidado depois de um lote válido de coletas.

Para testar o envio de checklist (substitua `<URL>`; o base64 abaixo é o
texto "teste" codificado, só para confirmar que a rota funciona — não é um
PDF válido, mas é suficiente para verificar que o arquivo aparece na pasta):

```bash
curl -X POST "<URL>" -H "Content-Type: text/plain;charset=utf-8" \
  -d '{"checklist":{"filename":"Checklist_TESTE_2026-01-01.pdf","pdfBase64":"dGVzdGU="}}'
```

Esperado: `{"ok":true}`, e um arquivo `Checklist_TESTE_2026-01-01.pdf` na
pasta configurada em `CHECKLISTS_FOLDER_ID`. Rodar o mesmo comando de novo
deve substituir esse arquivo (mesmo nome), não duplicar.

## Publicação automatizada com GitHub Actions

O workflow `.github/workflows/deploy-gas.yml` publica o conteúdo de `gas/`
no mesmo Deployment ID. Ele é manual e usa o ambiente protegido
`gas-production`.

Antes da primeira execução:

1. Ative a API do Google Apps Script em
   https://script.google.com/home/usersettings.
2. Execute `npx @google/clasp@3.3.0 login` em uma máquina confiável.
3. Crie no GitHub o ambiente `gas-production`, preferencialmente com
   aprovação obrigatória.

Configure nesse ambiente:

- Secret `CLASPRC_JSON`: conteúdo do arquivo `~/.clasprc.json` gerado por
  `clasp login`.
- Secret `CLASP_JSON`: JSON com o Script ID, normalmente
  `{"scriptId":"SEU_SCRIPT_ID"}`.
- Variable `GAS_DEPLOYMENT_ID`: ID da implantação de produção existente.
- Variable `GAS_WEB_APP_URL`: URL de produção terminada em `/exec`.

Para publicar, execute o workflow deixando `target_version` vazio. O fluxo
envia o código, cria uma versão, atualiza a implantação existente e testa o
endpoint `action=status`.

Para rollback, execute novamente informando em `target_version` o número de
uma versão GAS anterior. As propriedades do script
(`SPREADSHEET_ID`, `CHECKLISTS_FOLDER_ID`, `CADASTRO_CLIENTES_FILE_ID` e
`ROUTE_CHANGES_TOKEN`) não são
alteradas pelo workflow.

## Reenvio de coletas e histórico do dashboard

O GAS deduplica coletas pela coluna `Sync ID`. O dashboard reenvia pendências
em lotes de até 100 registros antes de consultar o histórico. O identificador
é persistido antes do envio, inclusive para registros legados sem ID, e uma
falha mantém a coleta pendente para a próxima tentativa.

O endpoint `GET ?action=historicoColetas` retorna
`{ "ok": true, "data": [...], "quality": { "invalidDates": 0, "invalidQuantities": 0, "excludedRecords": 0 } }`.
O parâmetro opcional `mes=YYYY-MM` filtra o
mês. Cada registro contém `idRota`, `data`, `cliente`, `roteiro`, `quantidade`,
`intercorrencia`, `sincronizadoEm` e `syncId`. Datas são normalizadas para
`YYYY-MM-DD` no fuso operacional `America/Sao_Paulo`. O cache do histórico dura
até cinco minutos; novas linhas mudam a chave, e falhas de cache não impedem
a resposta. Desde a API 9, os metadados de qualidade integram o cache. Datas
impossíveis e quantidades vazias, negativas, fracionárias ou não numéricas
são excluídas e contabilizadas; zero é uma quantidade válida. As contagens
de qualidade cobrem toda a aba consultada, mesmo com filtro de mês, e uma
linha inválida conta uma única vez em `excludedRecords`. Linhas inteiramente
vazias não contam como registros. O dashboard também exclui e informa datas
futuras. Servidores sem `quality` permitem exibir totais, mas não comparações.

A API 10 torna o contrato de escrita de coletas estrito: cada item exige
`id_rota`, `sync_id`, data civil válida até hoje e quantidade inteira não
negativa. O lote inteiro é validado antes da gravação. A resposta informa
`count` e `duplicates`, e o app só conclui as pendências quando essa soma
confirma todos os itens enviados. O reenvio manual, a tela inicial, a tela de
coleta e o dashboard usam a mesma fila e preservam o `sync_id` entre tentativas.

Ao substituir um checklist no Drive, a API 10 cria primeiro o PDF novo e só
depois move as cópias anteriores para a lixeira, sob lock. Se a criação falhar,
o arquivo anterior permanece disponível. Falhas ao limpar versões antigas são
retornadas em `warning` e exibidas pelo app como substituição incompleta.

Os indicadores de coletas, ranking, intercorrências e resumo mensal usam o
histórico remoto mais as pendências locais, sem repetir `syncId`. Se a
consulta falhar, o painel identifica que está mostrando somente dados locais.
Pontos e roteiros continuam vindo do cadastro local, sincronizado com o
cadastro compartilhado do GAS. A agenda cobre hoje e os seis dias seguintes no fuso
`America/Sao_Paulo`. Edições de agendamentos invalidam o cache geral e o filtrado por data.

O [ADR-0001](../docs/adr/0001-indicadores-dashboard-periodos-e-qualidade-dados.md)
define os indicadores. O mês atual mostra o total de 1 até hoje; sua variação
compara apenas dias encerrados equivalentes nos dois meses. Meses passados
comparam totais de meses completos, com os intervalos visíveis. Atendimentos,
coletas com retirada e recipientes são medidas distintas. A taxa de
intercorrências usa atendimentos como denominador e varia em pontos
percentuais. A visão local parcial ou dados inconsistentes suspendem as
comparações; meses sem registros não são tratados como zero operacional
confirmado.

O painel atualiza ao abrir, ao voltar a ficar visível, ao recuperar a conexão
e a cada cinco minutos enquanto estiver visível. Há também o botão
"Atualizar agora". Erros e pendências impedem a mensagem de sucesso completo.

Para disponibilizar essas correções, atualize a implantação existente do GAS
com `gas/Code.gs` e distribua o frontend incluindo `dashboard.html` e
`dashboard.js` e `dashboard-metrics.js`. Testar o código local não atualiza a
implantação de produção nem o instalador já gerado.

## Agendamentos de coleta (aba "verdesagendados")

A aba `verdesagendados` recebe as coletas futuras registradas no app. Ela é
criada automaticamente pelo GAS com o cabeçalho:

`ID | Cliente | Endereço | Materiais | Data Prevista | Sincronizado Em`

- `ID` é o `sync_id` gerado pelo app e permite editar/excluir uma linha de
  forma estável (o lote é idempotente por ID).
- `Data Prevista` é gravada no formato `YYYY-MM-DD`.
- Se a aba já existir com apenas `Cliente | Endereço | Materiais | Data
  Prevista`, o cabeçalho é reescrito adicionando as colunas `ID` e
  `Sincronizado Em`; linhas antigas ficam com `ID` vazio (aparecem no PDF,
  mas não podem ser editadas/excluídas pelo app).

Buscar agendamentos (opcionalmente filtrados por data):

```bash
curl "<URL>?action=agendamentos"
curl "<URL>?action=agendamentos&data=2026-08-10"
```

Esperado: `{"ok":true,"data":[{...}]}`.

Enviar alterações (upsert/delete em lote):

```bash
curl -X POST "<URL>" -H "Content-Type: text/plain;charset=utf-8" \
  -d '{"action":"syncAgendamentos","ops":[{"op":"upsert","id":"abc-123","cliente":"CEPON","endereco":"Rua A, 1","materiais":"Papelão","dataPrevista":"2026-08-10"},{"op":"delete","id":"xyz-456"}]}'
```

Esperado: `{"ok":true,"upserts":1,"deletes":1}`.

## Fotos dos agendamentos (Drive)

Cada agendamento pode ter até **3 fotos** (`.jpg`/`.jpeg`/`.png`, até ~8 MB
cada). As fotos ficam no Drive, dentro da pasta já configurada em
`CHECKLISTS_FOLDER_ID`, no layout:

```
<CHECKLISTS_FOLDER_ID>/AgendamentosFotos/<idDoAgendamento>/foto_1.jpg
                                                          /foto_2.png
                                                          /foto_3.jpg
```

Os slots são fixos (`foto_1`, `foto_2`, `foto_3`), então reenviar um slot
**substitui** o arquivo anterior (idempotente). A planilha `verdesagendados`
**não muda** — as fotos são vinculadas pelo `ID` do agendamento.

Enviar/substituir fotos e remover slots (em lote):

```bash
curl -X POST "<URL>" -H "Content-Type: text/plain;charset=utf-8" \
  -d '{"action":"uploadAgendamentoFotos","id":"abc-123","fotos":[{"nome":"foto_1.jpg","base64":"<base64-sem-prefixo-data>"}],"remover":["foto_2.png"]}'
```

Esperado: `{"ok":true,"count":1}` (`count` = fotos gravadas).

Listar as fotos de um agendamento (metadados; use `incluirBase64=true` para
receber o conteúdo):

```bash
curl "<URL>?action=agendamentoFotos&id=abc-123"
curl "<URL>?action=agendamentoFotos&id=abc-123&incluirBase64=true"
```

Esperado: `{"ok":true,"fotos":[{"nome":"foto_1.jpg","slot":"foto_1"}]}`
(com `base64` e `mime` por foto quando `incluirBase64=true`). Se o agendamento
não tiver pasta de fotos, retorna `{"ok":true,"fotos":[]}`.


## Cadastro compartilhado

A ação `cadastroSync` permite vários aparelhos compartilharem as paradas e os
roteiros criados ou editados no app; `clientesSync` faz o mesmo com PJs, PFs e
vínculos no arquivo `CADASTRO_CLIENTES_FILE_ID`. Este é o único cadastro: não há
importação de outra fonte.

- **Configuração:** usa `SPREADSHEET_ID`, `CADASTRO_CLIENTES_FILE_ID` e o
  `ROUTE_CHANGES_TOKEN`. As abas `CadastroPontos` e `CadastroRoteiros` são
  criadas sozinhas na primeira sincronização. Só o GAS escreve nelas.
- **PJ obrigatória:** toda parada ativa precisa de `pj_id` de uma PJ existente
  no arquivo de clientes; sem ela a parada volta em `invalid`.
- **Publicar sem trocar a URL:** siga "Atualização sem trocar a URL dos
  aplicativos" acima (Nova versão na implantação ativa). Os apps antigos
  continuam funcionando; só não compartilham o cadastro até serem atualizados.
- **Conflitos:** vence a edição mais recente (`Editado Em`); em empate exato
  vence a maior `Origem`. Relógio adiantado mais de 5 minutos é limitado ao
  horário do servidor. Quem perde recebe a versão do servidor na própria
  resposta.
- **Exclusões** ficam como lápide (`Excluido=1`) para chegar aos outros
  aparelhos.
- **Roteiros renomeados:** `Chave` guarda o nome original e `Apelidos` os nomes
  antigos. As consultas `ultimaColeta`, `ultimaColetaDetalhada` e
  `intercorrenciasRoteiro` passam a considerar todos esses nomes, então
  renomear um roteiro no app não zera o histórico.
- **Planilha:** não edite as abas `Cadastro*` à mão (as colunas `Rev` e
  `Editado Em` controlam a sincronização).

Teste manual (substitua `<URL>` e `<TOKEN>`):

```bash
curl -X POST "<URL>" -H "Content-Type: text/plain;charset=utf-8" \
  -d '{"action":"cadastroSync","token":"<TOKEN>","since":0,"pontos":[],"roteiros":[]}'
```

Esperado: `"ok":true`, `"rev"` e as listas `pontos`/`roteiros`
(vazias numa planilha nova).

## Cópia de teste

Para testar sem acesso à produção, `gas-teste/README.md` explica como montar uma
cópia no seu próprio Google com o script `gas-teste/PrepararTeste.gs` (que
propositalmente não fica nesta pasta).
