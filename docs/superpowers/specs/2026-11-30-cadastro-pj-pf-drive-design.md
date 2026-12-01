# Cadastro de clientes e contatos no Drive

Proposta para aprovação em 30/11/2026.

## Fluxo escolhido

A equipe mantém PJs, PFs e os vínculos entre elas pelo app. Ao incluir uma parada, o operador escolhe a PJ. Pode retirar a parada e alterar sua ordem pelo app. Os pontos e roteiros continuam na sincronização existente, via Apps Script e abas CadastroPontos e CadastroRoteiros. O uso diário e a configuração de um aparelho novo devem funcionar depois da retirada do Access desse fluxo.

Ao preparar o WhatsApp, o operador vê as pessoas ligadas à PJ de cada parada, com nome, papel quando informado e telefones. Escolhe os destinatários a cada envio. Uma PF pode representar várias PJs e uma PJ pode ter várias PFs. A tela mantém o contexto da PJ quando uma pessoa representa mais de uma. Uma PF sem telefone utilizável continua visível com essa indicação, sem opção de envio.

## Abordagens consideradas

A equipe escolheu migrar para JSON o cadastro de PJs, PFs e vínculos e aproveitar a sincronização existente para as paradas. A alternativa de migrar também pontos e roteiros para JSON exigiria substituir a sincronização de ordem, situação e inclusões.

## Modelo proposto

| Registro | Identidade e responsabilidade |
| --- | --- |
| PJ | ID estável do app, idPJ de origem, nome, tipo, endereço, telefones próprios, unidades e situação. Reaproveitar idUnico2 onde a correspondência estiver validada. |
| PF | ID estável do app, idPF de origem, nome, tipo, endereço e telefones. Uma alteração de telefone vale para todos os vínculos dessa pessoa. |
| Vínculo | ID próprio, idContato de origem, PJ, PF e TipoContato. Remover um vínculo afeta somente aquela associação. |
| Parada | idRota existente ou ID gerado pelo app, referência estável à PJ, roteiro, ordem e situação. Uma PJ pode aparecer em vários pontos. Retirar uma parada preserva o cadastro e o histórico das coletas. |

O cadastro permite criar, consultar, editar e retirar entidades de uso. Para entidades com histórico, a retirada é lógica. Com vínculos ou paradas em uso, mostrar os impactos e exigir que o operador resolva as referências ativas. Conservar os dados históricos de coletas e campanhas. Ao editar um endereço, distinguir o endereço cadastral da PJ de um endereço operacional específico já registrado para a parada.

## Persistência e integração

Proponho um arquivo JSON privado, identificado pelo ID do arquivo no Drive, com versão de esquema, revisão do cadastro e coleções de PJs, PFs e vínculos. O cadastro local permite consulta e edição offline. Uma fila persistente envia operações identificadas e a revisão de origem ao Apps Script. O script autentica a requisição, valida referências e serializa as gravações. Aplicar cada operação uma única vez mesmo quando a resposta se perde. Para edições concorrentes no mesmo registro, devolver o conflito e conservar a edição local para o operador decidir. Validar o tamanho e o tempo de leitura e gravação com o volume real antes de adotar o arquivo único em produção.

Acrescentar a referência da PJ ao banco local, à carga inicial dos pontos e ao contrato de sincronização em google-sync.js e gas/Code.gs. Distribuir a versão compatível antes da virada e impedir que uma versão antiga apague a referência ao salvar. Se uma nova PJ e sua primeira parada forem criadas offline, sincronizar primeiro o cadastro e depois o ponto. Um erro mantém a operação pendente e visível. Telas de coleta, roteiro e impressão resolvem os dados atuais da PJ pelo vínculo, respeitando os dados operacionais do ponto.

Hoje getContatosWhatsapp e getWhatsappContactDirectory em database.js consultam dois telefones por parada. Adaptar ambos, os seletores e a persistência das seleções para distinguir parada, vínculo e telefone. Preservar a leitura das campanhas antigas. Se houver repetição de um número, mostrar a quem pertence e evitar envios duplicados da mesma mensagem para a mesma parada e número.

## Migração e conferência

Na cópia BD_Flex_v2007.accdb indicada, as contagens de leitura foram 3.376 PJs, 2.252 PFs, 2.313 linhas em tblContatos e 2.136 linhas em tblRotas. Há nove linhas em tblContatos com idPF ou idPJ nulo. Há 399 PJs com algum campo de telefone próprio preenchido e sem linha correspondente em tblContatos. Esses números incluem registros fora dos roteiros ativos. O preenchimento do campo não garante um número utilizável.

1. Gerar uma importação de ensaio em local restrito. Preservar as chaves legadas, os valores originais e os papéis dos contatos. Resolver logradouros segundo as referências da base. Usar identificadores de origem para que repetir a importação atualize a mesma correspondência.
2. Conciliar o Access com o cadastro operacional atual, inclusive PJs que só possuem UUID, pontos APP e alterações feitas no app. Manter dados operacionais mais recentes e listar divergências, vínculos incompletos, duplicidades e paradas sem PJ identificada. Encaminhar casos ambíguos para conferência humana. Uma coincidência de nome ou telefone por si só é insuficiente para unir pessoas.
3. Preservar telefones próprios no registro da PJ. A proposta para validação é oferecê-los com o rótulo “Telefone da PJ” na seleção manual, inclusive onde faltam PFs vinculadas. A importação mantém a origem do número.
4. Carregar também os pontos e roteiros ainda dependentes da importação legada nas abas operacionais. Comparar paradas por idRota, PJ, endereço, ordem e situação, e contatos por PJ. Validar com a equipe um roteiro conhecido. Efetuar uma cópia recuperável antes da virada e manter rastreáveis as alterações feitas a partir dela.
5. Validar em dois aparelhos a inclusão e retirada de uma parada, a reordenação, a edição de uma PF compartilhada e a seleção de destinatários. Testar um aparelho novo, edição offline, repetição de sincronização, conflito, histórico e abertura de campanha antiga. Encerrar a dependência da exportação legada quando a equipe confirmar o piloto.

## Decisões propostas para a transição

- Usar um arquivo por ambiente, com IDs distintos para ensaio e produção. O arquivo de produção atende à operação compartilhada entre os aparelhos. Usar a autorização de edição do cadastro existente para o CRUD e restringir o acesso direto ao arquivo.
- Gerar um relatório restrito de pendências com as chaves de origem e importar de volta as correspondências confirmadas pelo responsável pelo cadastro. Pendências continuam identificáveis em execuções posteriores.
- Durante o ensaio, manter o fluxo corrente. Na janela de virada aprovada pela equipe, pausar edições, reconciliar as últimas mudanças dos aparelhos e da base, guardar cópias e conferir os totais. A partir da ativação do novo cadastro, o JSON passa a ser a fonte oficial de PJs, PFs e vínculos. Desativar a carga automática do CSV legado para esse fluxo. Se a conferência falhar antes da ativação, retomar o fluxo anterior.
- Em conflito, mostrar a versão local e a compartilhada ao editor autorizado. Ele pode aceitar a compartilhada ou reaplicar sua edição sobre a revisão atual.
- Ao confirmar a seleção de uma campanha, guardar a identificação da parada e do destinatário e o número escolhido. O histórico do envio conserva o número utilizado mesmo que a PF mude de telefone depois. Uma campanha nova consulta o cadastro atual.

O escopo desta decisão cobre o cadastro que alimenta os roteiros e o WhatsApp. Detalhes de apresentação, paginação e índices locais ficam para o plano de implementação.
