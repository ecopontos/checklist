param(
    [Parameter(Mandatory = $true)][string]$Origem,
    [Parameter(Mandatory = $true)][string]$PastaSaida
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
trap { throw 'Falha na extração. Confira a origem, o DAO e a pasta de saída.' }
$base = (Resolve-Path -LiteralPath $Origem).Path
$saida = (Resolve-Path -LiteralPath $PastaSaida).Path
& node -e "try { require(process.argv[1]).destinoForaDoGit(process.argv[2]); } catch (_) { process.exit(1); }" (Join-Path $PSScriptRoot 'conciliar-cadastro.cjs') (Join-Path $saida 'access.json')
if ($LASTEXITCODE -ne 0) { throw 'Use uma pasta restrita fora de qualquer checkout.' }
$destino = Join-Path $saida 'access.json'
if (Test-Path -LiteralPath $destino) { throw 'Ja existe access.json na pasta de saida.' }

$tabelas = [ordered]@{
    pjs = 'tblPJuridicas'
    pfs = 'tblPFisicas'
    vinculos = 'tblContatos'
    pontos = 'tblRotas'
    roteiros = 'tblRoteiros'
    ceps = 'tblCEP'
    ruas = 'tblRuas'
    tiposPJ = 'tblPJtipo'
    tiposPF = 'tblPFtipo'
}
$dao = New-Object -ComObject DAO.DBEngine.120
$db = $dao.OpenDatabase($base, $false, $true)
try {
    $resultado = [ordered]@{}
    $totais = [ordered]@{}
    foreach ($grupo in $tabelas.Keys) {
        $tabela = $tabelas[$grupo]
        # 4 = dbOpenSnapshot, 4 = dbReadOnly.
        $rs = $db.OpenRecordset("SELECT * FROM [$tabela]", 4, 4)
        try {
            $linhas = [Collections.Generic.List[object]]::new()
            while (!$rs.EOF) {
                $linha = [ordered]@{}
                for ($i = 0; $i -lt $rs.Fields.Count; $i++) {
                    $campo = $rs.Fields.Item($i)
                    $valor = $campo.Value
                    if ($null -eq $valor -or $valor -is [DBNull]) { $valor = $null }
                    $linha[$campo.Name] = $valor
                }
                $linhas.Add($linha)
                $rs.MoveNext()
            }
            $resultado[$grupo] = $linhas.ToArray()
            $totais[$grupo] = $linhas.Count
        } finally { $rs.Close() }
    }
    $json = ConvertTo-Json -InputObject $resultado -Depth 10
    $stream = [IO.File]::Open($destino, [IO.FileMode]::CreateNew)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
    ConvertTo-Json -InputObject $totais -Compress
} finally {
    $db.Close()
}
