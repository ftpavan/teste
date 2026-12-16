# Browser Gaming Suite — desktop (Windows) v0.9.0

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

## Monitoramento web (0.5.0)
Preferências › Monitoramento web: defina uma senha (mín. 6 caracteres), ligue, e abra no celular o endereço mostrado
(ex.: `http://192.168.0.10:8787`, mesma rede Wi-Fi). A página mostra uma imagem de cada tela iniciada, atualizada a cada 4 s,
agrupada por perfil; toque para ampliar. As capturas só acontecem enquanto alguém está com a página aberta.
Segurança: só o hash da senha é salvo; sessões expiram em 12 h; 5 senhas erradas bloqueiam por 1 minuto.
A conexão é HTTP sem criptografia, pensada para a rede de casa. Para acessar de fora, use uma VPN como o Tailscale
em vez de abrir a porta no roteador.

## Vigia e controle pelo celular (0.6.0)

- **Vigia das telas** (Preferências › Vigia das telas): a cada 60 s, cada tela rodando gera uma captura em baixa qualidade que é comparada com a anterior. Imagem idêntica por 5/10/20/30 min marca a tela como **parada**. Um campo de senha visível ou uma URL de login marca **pedindo login** (precisa aparecer em duas verificações seguidas). Os avisos aparecem no título da tela, na barra lateral e no celular. Opcional: recarregar sozinho as telas paradas (desligado por padrão; nunca recarrega uma tela que está pedindo login).
- **Controle pelo celular**: ao abrir uma tela no monitoramento, os botões permitem tornar a tela ativa no computador, recarregar e silenciar tudo. Com **🖱 Controle** ligado, tocar na imagem clica no jogo naquele ponto (via DevTools `Input.dispatchMouseEvent`). A tela aberta é atualizada a cada 1,5 s.
- As ações exigem a sessão do monitoramento e o cabeçalho `X-BGS`, que outros sites não conseguem enviar.
- Atenção: alguns jogos proíbem automação nos termos de uso. O clique remoto é um clique manual seu, à distância, mas a responsabilidade pelo uso é de quem joga.

## Twitch tocando sozinha (0.6.1)

Opção em Preferências (ligada por padrão): um script roda em todos os frames das telas e, só em páginas `*.twitch.tv` (inclusive o player embutido em sites como o huntera.com.br), dá play de novo quando o vídeo fica parado por uns 4 segundos. Se o play for recusado, clica nos botões da própria Twitch ("play", aviso de conteúdo). O WebView2 roda com `--autoplay-policy=no-user-gesture-required`. Vale para telas abertas depois de ligar a opção.

0.6.2: se o vídeo fica "tocando" sem avançar (carregando sem parar) por 15 s, o script pausa e dá play; se continuar travado mais 15 s, recarrega só o player da Twitch (no máximo uma vez a cada 2 minutos).

0.6.3: fundo escuro (#07090d) na janela e em todas as webviews, no lugar do branco padrão do WebView2, para acabar com o flash branco ao criar, mostrar ou trocar de página.

0.6.4: o vigia não usa mais captura com `clip`/`scale`, que fazia o Chromium emular outro tamanho de tela e todas as telas piscarem em branco uma vez por minuto.

## Limite de RAM (0.7.0)

Sites de jogos e players de vídeo abertos por muitas horas acumulam memória (vazamento dos próprios sites). Em Preferências › "Reciclar telas quando o app passar de" (padrão 8 GB): a cada 20 s o app mede a RAM de toda a árvore de processos; acima do limite, recarrega as telas uma por vez, a mais antiga primeiro, até a RAM ficar abaixo de 70% do limite. Depois espera 30 min antes de outro ciclo. O player da Twitch também se recarrega sozinho a cada 2 horas.

## Navegador estilo Zen (0.8.0)

- **Abas verticais** na barra lateral. As primeiras de cada espaço são as abas principais (o jogo, uma por conta); depois vêm as abas extras (qualquer site). ✕ ou clique do meio fecha uma aba extra.
- **Espaços = perfis**, trocados pelos ícones no rodapé (Alt+1…9). ☰ abre a lista completa com categorias, "Todas as telas" e a criação de espaços.
- **Containers = contas**: cada conta tem cor e login isolados (perfil WebView2 próprio). Uma aba nova abre no container da aba atual (Ctrl+T) ou no escolhido em "＋ Nova aba".
- **Barra de endereço** com busca (Google) e voltar/avançar/recarregar.
- **Mosaico** mostra todas as abas do espaço lado a lado (3 colunas com 5 ou mais, 4 com 10 ou mais); **Individual** mostra a aba selecionada; **Todas as telas** continua mostrando tudo de todos os espaços.
- **Modo compacto** (◧ ou Ctrl+Alt+C): barra lateral só com ícones.
- **Atalhos**, também com o foco dentro de uma página: Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+L, Ctrl+Tab, Ctrl+1…9, Alt+1…9, Alt+O, Alt+G, Ctrl+Alt+C. Zoom (Ctrl +/−/0), busca na página (Ctrl+F) e Alt+←/→ são os do próprio WebView2.
- Links "abrir em nova aba" viram aba no mesmo container; pop-ups com tamanho definido (logins do Google, Discord…) continuam como janela.
- Clicar dentro de uma página a torna a aba ativa (som e FPS cheio).
- Trocar de aba custa cerca de 2–3 ms de JavaScript na interface (medido com 23 abas); as páginas não recarregam.

## Modo Fluido (0.9.0, padrão)

- As 4 abas ocultas usadas mais recentemente continuam vivas fora da tela (estado `background`), então voltar a elas é instantâneo; as mais antigas ficam congeladas e, acima do limite, são fechadas como no Equilibrado.
- Resolução sempre cheia (nada a redesenhar ao trocar a tela ativa) e pelo menos 60 FPS nas telas visíveis sem foco.
- A interface envia a nova posição das telas no mesmo quadro da mudança (antes esperava o próximo), e o Rust mostra a tela nova antes de esconder a antiga.
- Sem `backdrop-filter` (desfoque) na interface.
- Na atualização, o modo passa para Fluido uma vez; depois vale a escolha em Recursos.

0.9.1: tudo rodando em segundo plano sem congelar. Desempenho mantém todas as abas dos espaços iniciados vivas (agora em resolução cheia e no FPS das telas sem foco, mínimo 30); diálogos abertos tiram as telas da frente sem congelar (Desempenho/Fluido); e o WebView2 roda com `--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows` e sem `IntensiveWakeUpThrottling`/`CalculateNativeWinOcclusion`, para páginas escondidas, janela minimizada ou na bandeja não desacelerarem.
