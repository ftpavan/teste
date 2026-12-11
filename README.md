# Browser Gaming Suite — versão web (v0.2.0)

Porta web do aplicativo desktop (Tauri / WebView2 v0.1.9). HTML, CSS e JavaScript puros, sem build e sem dependências: ~45 KB no total.

## Como rodar
Qualquer servidor estático serve. Localmente:

    python -m http.server 8080      # e abra http://localhost:8080

Para publicar: GitHub Pages, Netlify, Vercel, Cloudflare Pages… basta enviar a pasta. Pode ser instalado como app (PWA) pelo navegador.

## O que veio do desktop
Perfis de jogo (nome, URL, categoria, até 4 telas), categorias com arrastar e soltar, Mosaico / Individual / Sem visuais,
modos de recursos (Desempenho, Equilibrado, Economia), restaurar perfis iniciados, mesmo formato de configuração (version 1).

## Novidades
- **Todas as telas**: visão geral com as janelas de todos os perfis iniciados, com Iniciar/Parar todos. Atalho Alt+O.
- Exportar/importar perfis em JSON. Atalhos Alt+1..4 (tela) e Alt+G (mosaico).
- ↗ abre a tela numa janela própria; ⤢ tela cheia; ↻ recarrega.

## Otimizações de memória e desempenho
- **Iframes nunca são recriados nem movidos** ao trocar de layout, perfil ou visão (mover um iframe recarrega o jogo). Ficam numa camada fixa, posicionados sobre o espaço da tela.
- **Carregamento preguiçoso**: nenhuma tela carrega até aparecer. Perfis restaurados não carregam ao abrir o app.
- **Fila de carregamento** com no máximo 2 telas carregando ao mesmo tempo; a tela visível tem prioridade (`fetchpriority`).
- **Visão geral só carrega o que está na área visível** (IntersectionObserver), então dá para ter muitos perfis.
- Modos: Desempenho mantém tudo vivo (pré-carrega quando o navegador está ocioso); Equilibrado congela telas ocultas
  (`display:none`, o navegador para de renderizar) e descarrega as menos usadas acima de um limite calculado pela memória do aparelho
  (configurável); Economia descarrega telas ocultas após 15 s e, com a aba oculta por 2 min, libera tudo que não está visível.
- Descarregar = `about:blank` + remoção do iframe, liberando o documento do jogo.
- Interface: delegação de eventos, re-render só quando a estrutura muda, posicionamento em rAF sem layout thrashing, `contain`,
  gravação no localStorage adiada para o tempo ocioso, service worker com cache do app (abre instantâneo e offline), fonte do sistema (sem download).

## Limitações do navegador (não existem no desktop)
- **Contas separadas**: o WebView2 dava um diretório por conta. No navegador, todas as telas do mesmo site compartilham cookies/login.
  Para contas diferentes ao mesmo tempo, use perfis diferentes do navegador ou o suporte multi-sessão do jogo.
- **Sites que bloqueiam iframe** (X-Frame-Options / CSP frame-ancestors) aparecem em branco ou com erro: use ↗.
  Safari e Firefox bloqueiam cookies de terceiros, então logins dentro do iframe podem falhar neles; Chrome/Edge funcionam melhor.
- **Macros**, voltar/avançar, limpar cache e medição de RAM/CPU por perfil dependem de acesso ao conteúdo de outro site, o que o navegador proíbe.
  O painel mostra em vez disso quantas telas estão ativas, congeladas ou descarregadas.

## Extensão "Liberar telas" (pasta `extensao/`)
Sites que mandam `X-Frame-Options` ou `CSP frame-ancestors` "recusam a conexão" dentro de um iframe. A extensão (Chrome/Edge, Manifest V3)
remove esses cabeçalhos **apenas em iframes abertos pelo app** (ftpavan.github.io, localhost, 127.0.0.1); navegação normal não é afetada.
Instalação: `chrome://extensions` → Modo do desenvolvedor → Carregar sem compactação → selecione a pasta `extensao`.
O app mostra na barra lateral se a extensão está ativa. Ela não resolve cookies de terceiros bloqueados (veja a nota sobre login).
