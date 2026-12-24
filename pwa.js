// Registro do PWA. No app desktop (Tauri) não há service worker: os arquivos
// já vêm do instalador.
(function () {
    function syncThemeColor() {
        var meta = document.querySelector('meta[name="theme-color"]');
        if (!meta || !document.body) return;
        var color = getComputedStyle(document.body).backgroundColor;
        if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') meta.setAttribute('content', color);
    }

    document.addEventListener('DOMContentLoaded', function () {
        syncThemeColor();
        new MutationObserver(syncThemeColor)
            .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    });

    if (window.__TAURI_INTERNALS__ || !('serviceWorker' in navigator) || !window.isSecureContext) return;

    // O sw.js novo assume sozinho (skipWaiting + claim), mas a página aberta segue
    // com os arquivos antigos até recarregar. Só avisamos: recarregar por conta
    // própria poderia descartar uma digitação em andamento.
    // Na primeira instalação não há versão anterior, então não há o que avisar.
    var tinhaVersaoAnterior = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (tinhaVersaoAnterior) mostrarAvisoAtualizacao();
        tinhaVersaoAnterior = true;
    });

    function mostrarAvisoAtualizacao() {
        if (document.getElementById('pwa-atualizacao')) return;
        var style = document.createElement('style');
        style.textContent =
            '#pwa-atualizacao{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:10000;' +
            'box-sizing:border-box;width:max-content;max-width:calc(100vw - 24px);display:flex;flex-wrap:wrap;' +
            'align-items:center;justify-content:center;gap:12px;padding:14px 18px;border-radius:12px;' +
            'border:2px solid #fff;background:#0b3d91;color:#fff;font:600 17px/1.35 Arial,sans-serif;' +
            'box-shadow:0 8px 30px rgba(0,0,0,.5)}' +
            '#pwa-atualizacao button{min-height:44px;padding:8px 18px;border-radius:8px;border:2px solid #fff;' +
            'font:inherit;cursor:pointer;background:transparent;color:#fff}' +
            '#pwa-atualizacao button.principal{background:#fff;color:#0b3d91}' +
            '@media print{#pwa-atualizacao{display:none!important}}';
        document.head.appendChild(style);

        var aviso = document.createElement('div');
        aviso.id = 'pwa-atualizacao';
        aviso.setAttribute('role', 'status');
        var texto = document.createElement('span');
        texto.textContent = 'Nova versão disponível. Salve o que estiver fazendo e atualize.';
        aviso.appendChild(texto);
        aviso.appendChild(botao('Atualizar', 'principal', function () { window.location.reload(); }));
        aviso.appendChild(botao('Depois', '', function () { aviso.remove(); }));
        document.body.appendChild(aviso);
    }

    function botao(rotulo, classe, aoClicar) {
        var elemento = document.createElement('button');
        elemento.type = 'button';
        elemento.className = classe;
        elemento.textContent = rotulo;
        elemento.addEventListener('click', aoClicar);
        return elemento;
    }

    // Quem deixa o app aberto o dia todo também precisa descobrir a versão nova:
    // verifica ao voltar para o app e de hora em hora.
    var INTERVALO_VERIFICACAO = 60 * 60 * 1000;
    function acompanharAtualizacoes(registro) {
        var ultima = Date.now();
        function verificar() {
            if (document.visibilityState !== 'visible' || Date.now() - ultima < INTERVALO_VERIFICACAO) return;
            ultima = Date.now();
            registro.update().catch(function () { /* sem internet: tenta na próxima */ });
        }
        document.addEventListener('visibilitychange', verificar);
        setInterval(verificar, 5 * 60 * 1000);
    }

    window.addEventListener('load', function () {
        navigator.serviceWorker.register('sw.js', { scope: './' }).then(acompanharAtualizacoes).catch(function (error) {
            console.warn('Service worker não registrado.', error);
        });
    });
})();
