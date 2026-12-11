# Browser Gaming Suite — desktop (Windows) v0.3.0

App desktop novo, escrito do zero em Tauri 2.13 + WebView2. A interface é a mesma da versão web (`desktop/src` usa os mesmos arquivos).

## Baixar
O GitHub Actions gera o instalador a cada alteração em `desktop/`:
**Releases › desktop-latest** (ou a aba Actions › Desktop (Windows) › artefato `browser-gaming-suite-windows`).

## Por que é mais leve que a versão 0.1.x
| | 0.1.x | 0.3.0 |
|---|---|---|
| Pasta de dados do WebView2 | uma por conta | **uma só** |
| Navegadores (Edge) rodando com 4 contas | 4 completos (principal + GPU + rede + renderizadores cada) | **1**, com um perfil isolado por conta |
| Telas sem foco | FPS normal, com som | **FPS limitado** (30 por padrão, configurável) e **sem som** |
| Telas ocultas | indicação de memória reduzida | Equilibrado: oculta + memória baixa + limite LRU; Economia: **suspende** e fecha após 15 s; Desempenho: roda fora da tela a 15 fps |
| Carregamento | todas juntas | só as visíveis, no máximo 2 carregando ao mesmo tempo |
| Serviços de fundo do Edge | padrão | desligados (sync, atualização de componentes, rede em segundo plano, relatórios) |

Cada conta continua com login próprio: é um perfil WebView2 (`profile_identifier`), com cookies e armazenamento isolados.
Clique no título de uma tela para torná-la a **tela ativa** (som e FPS cheio). A barra lateral mostra RAM e CPU do app inteiro.

## Compilar localmente (Windows)
    cd desktop/src-tauri
    npx @tauri-apps/cli@2 dev      # ou: build --bundles nsis

## Não incluído nesta versão
Macros e "limpar cache" da 0.1.x (podem voltar depois). Os perfis ficam em `%APPDATA%\br.ftpavan.browsergamingsuite\profiles.json`;
os da versão antiga não são migrados automaticamente, mas o formato é o mesmo (importe pelo menu Preferências).
