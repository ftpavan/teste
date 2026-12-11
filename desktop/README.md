# Browser Gaming Suite — desktop (Windows) v0.4.0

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

## Novidades da 0.4.0
- **Resolução das telas sem foco** (100/75/50%): a tela ativa sempre em resolução cheia.
- **Bloqueador de anúncios e rastreadores** (~50 domínios comuns; filtros por domínio, o resto da página não passa pelo filtro).
- **Bandeja do sistema**: fechar a janela mantém os jogos rodando; menu com Mostrar, Silenciar tudo e Sair.

## Assinar o instalador (remove o aviso do SmartScreen)
1. Obtenha um certificado de assinatura de código (.pfx).
2. Em GitHub › Settings › Secrets and variables › Actions, crie:
   - `WINDOWS_CERTIFICATE`: o .pfx em base64 (`[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx"))` no PowerShell)
   - `WINDOWS_CERTIFICATE_PASSWORD`: a senha do .pfx
3. A próxima compilação sai assinada automaticamente. Sem os segredos, o instalador continua sendo gerado sem assinatura.
