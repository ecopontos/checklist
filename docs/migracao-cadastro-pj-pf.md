# Importação do cadastro PJ e PF

Execute o ensaio em Windows com o DAO do Access instalado. Use uma cópia recuperável do Access e reserve uma pasta com acesso por usuário fora de qualquer checkout. Mantenha os arquivos JSON, cópias do banco e IDs de correspondência nessa pasta. A saída da linha de comando traz apenas totais.

## Extração e conciliação

```powershell
.\legado\exportar-cadastro.ps1 -Origem '<copia.accdb>' -PastaSaida '<pasta restrita existente>'
node legado/conciliar-cadastro.cjs '<pasta>/access.json' '<pasta>/operacional.json' '<pasta>/confirmado.json' '<pasta>/lote-01'
```

Use uma pasta de lote nova a cada execução. Passe `--` no terceiro argumento para uma primeira passagem sem correspondências confirmadas. Para conferir apenas o Access, use um `operacional.json` contendo `{}`. O diagnóstico fica inapto para carga. Um lote carregável exige o retrato das três abas legadas e a verificação das diferenças impeditivas. Preserve os cabeçalhos e todos os campos capturados pelo extrator, inclusive células vazias.

Gere `operacional.json` a partir do backup SQLite exportado no app e de um retrato das abas compartilhadas. Use Node.js 22.13 ou posterior. Drene as filas de todos os aparelhos antes dos backups, inclusive o aparelho que trabalhou sem rede. Na janela final, pause edições e extraia os retratos depois da drenagem.

1. No app, exporte o backup SQLite pelo Admin. No mesmo perfil, anote o número retornado por `localStorage.getItem('app3_cadastro_rev')` no console do navegador. Perfil sem cursor usa zero. Registre o maior cursor de todos os perfis envolvidos e use o valor em `PILOTO_CURSOR_MAXIMO`. A carga dá revisões novas acima desse valor e acima das revisões das abas.
2. Em um projeto isolado apontando para uma cópia da planilha operacional, execute `retratarAbasPiloto` conforme o README do GAS de ensaio. Baixe `abas-compartilhadas.json` para a pasta restrita. Caso haja um cadastro no Drive prévio, a extração utiliza uma cópia isolada desse JSON.
3. Gere o retrato local e compartilhado. No comando, use o cursor do perfil correspondente ao backup. Repita o ensaio com o máximo de todos os aparelhos para conferir que perfis já sincronizados recebem a carga como delta.

```powershell
node legado/retratar-operacao.cjs '<pasta>/backup.db' <cursor-do-perfil> '<pasta>/operacional.json' '<pasta>/abas-compartilhadas.json'
```

O retrato contém os pontos APP, retiradas, dados de endereço, ordem, inclusões anteriores e atendimentos. O campo legado `id_cliente` de cada ponto é preservado como evidência para revisão. Para pontos sem PJ, inclua a PJ confirmada em `pjs` e associe explicitamente `id_rota` ao identificador da PJ no grupo `pontos` do mapa. Quando o UUID for o ID confirmado da PJ, use o UUID como `id` na coleção `pjs`. A associação por ponto permite conservar o próprio UUID e a chave do histórico. A equipe deve aprovar o retrato e as correspondências antes da virada.

```json
{
  "pjs": [{ "id": "12345678-1234-4123-8123-123456789abc", "nome": "PJ fictícia" }],
  "pfs": [],
  "vinculos": [],
  "pontos": [{
    "id_rota": "APP-1",
    "pj_id": "12345678-1234-4123-8123-123456789abc",
    "cliente": "PJ fictícia", "roteiro": "SAT01", "ordem": 3, "ativo": 1
  }],
  "roteiros": [{ "chave": "SAT01", "nome": "SAT01", "tipo_residuo": "Orgânicos" }]
}
```

O conciliador combina pontos pelo `id_rota` e entidades pelas chaves de origem declaradas ou pelo mapa confirmado. Campos presentes no retrato operacional têm precedência, inclusive valores vazios. O mapa relaciona a chave de origem ao ID estável, em coleções `pjs`, `pfs`, `vinculos`, `roteiros` e `pontos`. Por exemplo, uma correspondência aprovada para idPJ 123 é `{"pjs":{"123":"12345678-1234-4123-8123-123456789abc"}}`. Confirme as associações com o responsável pelo cadastro. Nomes iguais só geram candidatos. Revise `mapa.json` antes de usá-lo na próxima execução. O lote contém os seguintes arquivos.

- `cadastro.json` alimenta o cadastro no Drive.
- `carga.json` alimenta CadastroPontos e CadastroRoteiros.
- `mapa.json` guarda as correspondências aplicadas na execução.
- `relatorio.json` registra os totais, os acréscimos operacionais e as referências para conferência. Trate este arquivo como dado restrito.

A primeira passagem com `abas-compartilhadas.json` compara as linhas de `tblRotas`, `shtClientes` e `tblRoteiros` com o Access pelas chaves de origem. Revise os códigos `diferenca_abas_legadas`, `registro_legado_sem_correspondencia_unica` e `registro_access_sem_linha_na_aba` no relatório restrito. Use o grupo e o número da linha para localizar a cópia da aba. Esse passo captura alterações que só chegaram às abas legadas, mesmo após a drenagem das filas.

- Em diferenças aprovadas de rota, atualize a parada correspondente no retrato por `id_rota`, preservando as edições mais recentes da operação. Use `ativo: 0` quando a inativação estiver confirmada.
- Em diferenças aprovadas em `shtClientes`, use a identificação legada e o UUID para conferir a PJ com o responsável. Atualize a ficha confirmada no retrato e inclua a correspondência no mapa. Se for uma PJ apenas operacional, atribua um ID estável e conserve o UUID confirmado.
- Em diferenças de roteiro, atualize o roteiro identificado no retrato e conserve a chave e os apelidos que o app já usa. Para registros presentes em só uma fonte, confirme se entram no lote ou ficam como pendência justificada.

Para registrar cada decisão impeditiva, acrescente ao mapa `decisoesLegado`, agrupando por `pontos`, `pjs` ou `roteiros` e usando a `chave_decisao` do relatório. Inclua justificativa e os campos finais conferidos. Para incluir uma linha sem correspondência única, informe também o `id` estável aprovado. Uma exclusão deliberada usa `"excluir": true` e só é aprovada quando a identidade decidida está ausente, inativa ou excluída na carga.

```json
{
  "decisoesLegado": {
    "pontos": {
      "123": {
        "justificativa": "Ordem e inativação aprovadas com a equipe",
        "campos": { "ordem": 22, "ativo": 0 }
      }
    }
  }
}
```

Repita a conciliação após incorporar as decisões. Cada decisão precisa coincidir com o valor emitido para todos os campos em divergência. Confira `apto: true`, `bloqueiosLegado: 0` e `bloqueiosCadastro: 0` no relatório antes da carga. Para `uuid_legado_nao_preservado`, confirme a associação no grupo `pjs` do mapa ou use a ficha operacional com a identificação legada já confirmada. A mesma identidade deve preservar o UUID emitido. Para `uuid_legado_conflitante`, corrija a associação no retrato isolado com o responsável pelo cadastro. Uma rota ativa omitida por PJ ou roteiro ausente também impede a carga. O GAS recusa lote com divergências impeditivas sem decisão verificada. Guarde as decisões e os hashes do lote com as cópias de segurança. As diferenças de origem continuam visíveis mesmo depois de conferidas.

Compare cada total de origem com os registros aproveitados e pendentes. Confira os vínculos repetidos por PJ, PF e papel, que aparecem no relatório e são preservados na carga. Para um vínculo incompleto, confira a ficha de origem e corrija ou registre a exclusão deliberada do lote. Confira as referências de PJs e PFs dos vínculos restantes. Trate um ponto ativo com PJ inativa como divergência de operação. Registre a situação aprovada no retrato operacional, mantendo o mesmo `id_rota`. Uma parada sem PJ válida ou sem roteiro exige resolução antes da carga no GAS. Para reaproveitar o mesmo lote, gere uma nova pasta e compare o hash dos quatro arquivos.

## Conferência local em 30/11/2026

A cópia de referência em Downloads confirmou 9 linhas de contato com pelo menos uma chave ausente e 399 PJs com telefone preenchido sem linha correspondente em contatos. O diagnóstico executado com Access puro apresentou os totais abaixo.

| Grupo | Origem | Aproveitados | Pendentes |
| --- | ---: | ---: | ---: |
| PJs | 3.376 | 3.368 | 8 |
| PFs | 2.252 | 2.250 | 2 |
| Linhas de contato | 2.313 | 2.271 | 42 |
| Linhas de rota | 2.136 | 2.130 | 6 |
| Roteiros | 200 | 199 | 1 |

As pendências incluem 10 pessoas sem nome, 9 contatos sem chave e 33 contatos com referência que a primeira passagem não conseguiu importar. Seis rotas ativas ficaram fora da carga por falta de PJ ou roteiro e exigem decisão antes do piloto. O relatório separa também 14 paradas com PJ inválida para a situação operacional, dois CEPs sem logradouro, uma colisão de roteiro e um grupo de vínculos com PJ, PF e papel repetidos. O cadastro gerado ocupou 3.324.460 bytes. A conciliação e a gravação local dos quatro resultados levaram cerca de 202 ms nesta execução. A repetição com o mapa da primeira passagem gerou arquivos idênticos por SHA-256. Duas outras cópias locais de origem produziram totais diferentes.

| Cópia | PJ | PF | Contatos | Rotas | Contatos incompletos | PJ com telefone e sem contato |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Referência em Downloads | 3.376 | 2.252 | 2.313 | 2.136 | 9 | 399 |
| Cópia Desktop/base_access | 3.306 | 2.250 | 2.314 | 2.042 | 9 | 329 |
| Cópia legado do checkout original | 3.297 | 2.250 | 2.314 | 2.023 | 9 | 320 |

## Piloto isolado

Siga a [configuração do GAS de ensaio](../gas-teste/README.md). Faça uma cópia recuperável do lote e da planilha e registre quais versões do app e do script são usadas. O piloto exige planilha nova, credenciais de teste, arquivos privados e perfis de navegador separados. Carregue o lote conferido antes de disponibilizar o endpoint aos aparelhos.

1. Registre o tamanho do cadastro, a duração da leitura e da cópia no Drive e o tempo total da carga retornados por `carregarPilotoCadastro`.
2. Abra um roteiro conhecido com a equipe. Confira o idRota, PJ, endereço efetivo, ordem, situação e destinatários, incluindo um telefone próprio da PJ, uma PF em mais de uma PJ e um contato sem telefone.
3. Com dois aparelhos, edite entidades distintas e depois a mesma entidade. Confira conflito explícito e preservação das duas versões. Em um perfil vazio, confira a primeira carga. Em um aparelho sem rede, crie PJ e parada, feche e reabra, então sincronize.
4. No projeto isolado, execute uma alteração real de ensaio pela ação `clientesSync`. Meça o tempo do primeiro envio e repita exatamente o mesmo corpo com o mesmo `opId` depois de descartar a resposta inicial. Confira a mesma revisão, o mesmo recibo e a ausência de duplicidade. Registre as durações de gravação e reenvio. Nunca coloque o token ou o conteúdo da resposta no registro versionado.
5. Confirme uma seleção de campanha, altere o número e confira o número histórico e o destinatário atual. Retire uma parada, confira o histórico de coleta e valide as demais paradas da PJ no outro roteiro.

A conferência local usou um retrato operacional vazio. A conferência em equipe, a revisão das pendências e acréscimos, as medições no Drive, o teste com dois aparelhos e a validação do reenvio no endpoint isolado ainda aguardam o ensaio operacional.

## Virada e restauração

Combine a janela com a equipe, distribua o app compatível, pause edições e drene as filas de todos os aparelhos. Gere um lote final, compare os totais e confira as pendências. Guarde em armazenamento restrito as versões do JSON, abas, banco Access, parâmetros e retrato operacional, com os hashes e o horário. Ative apenas no ambiente autorizado e confira o roteiro e o seletor do WhatsApp.

Se a carga de ensaio for interrompida, execute de novo com a mesma planilha, os mesmos arquivos e as mesmas propriedades. A ativação só ocorre após a gravação das três abas. Para substituir um lote interrompido, use outro projeto e uma planilha nova. Se a conferência final falhar antes da ativação, mantenha o fluxo legado. Para retornar depois de novas gravações, pause edições, exporte as alterações desde o horário de ativação e reconcilie as alterações com a cópia de segurança. Restaure JSON, abas e configuração do mesmo ponto de controle e valide a operação com um aparelho vazio antes de reabrir as edições.

## Escopo do checklist e pipeline empacotada

Só os roteiros do app de checklist entram: nomes que começam com **VN, SOBI, SAT ou SV** (sem distinção de caixa; "SatEpan" conta como SAT). Os demais (RC*, RK*, RL*, RM*, RN*, RECICLE, ESCOLA-ORGANICO, Reparceiros, etc.) são de outras operações e ficam de fora. **Todos os clientes (PJ/PF/vínculos) são preservados no cadastro** para uso futuro, mesmo os sem ponto ativo. Pontos com **Ordem 0 ou em branco** eram a aba "para fora" do Access (cliente ligado ao roteiro, mas fora da ordem de coleta); no modelo novo não há meio-termo, então eles **saem do roteiro** (o cliente permanece no cadastro).

O `legado/migrar-checklist.cjs` empacota a pipeline inteira (filtro de escopo, mapa de UUID `idPJ`/`idPF`→`idUnico2`, conciliação-base, decisões por política e remoção dos "para fora") e grava um lote `apto:true`:

```powershell
node legado/migrar-checklist.cjs '<pasta restrita com access.json e operacional.json>'
# grava <pasta>/lote-final/{cadastro,carga,mapa,relatorio}.json
```

Gere o `access.json` com `exportar-cadastro.ps1` e o `operacional.json` com `retratar-operacao.cjs` (renomeie o retrato para `operacional.json`). A política das decisões é fixa: diferença de nome/campo de PJ/PF/roteiro confirma o valor do Access (inócuo; o `idPJ` é legado descartável); registro só-Access ativo é incluído; registro só-planilha, UUID sem par e parada com PJ deletada/inativa são excluídos (o cliente fica no cadastro).

## Runbook da viragem

1. **Preparar.** Mescle a ferramenta na `main`, distribua o app compatível e combine a janela com a equipe.
2. **Congelar.** Pause as edições e **drene as filas de todos os aparelhos** (inclusive os que trabalharam sem rede).
3. **Gerar o lote final.** No momento da virada, em pasta restrita nova: exporte o Access do dia, gere os retratos SQLite (anote o maior cursor) e o `abas-compartilhadas.json`, monte o `operacional.json` com `retratar-operacao.cjs` e rode `migrar-checklist.cjs`. Confira `apto:true` e compare os totais com o piloto.
4. **Carregar.** Suba `cadastro.json` e `carga.json` do `lote-final` ao Drive de produção autorizado e carregue conforme a seção do piloto; ative só no ambiente autorizado.
5. **Backups restritos.** Guarde JSON, abas, banco Access, propriedades e retrato com os hashes e o horário.
6. **Conferir e rollback.** Valide num aparelho vazio (roteiro conhecido, seletor do WhatsApp). Se falhar antes da ativação, mantenha o fluxo legado; se interromper, repita com os mesmos arquivos e propriedades; para retornar depois da ativação, pause edições, exporte as alterações desde o horário e reconcilie com a cópia de segurança.
