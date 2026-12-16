//! Browser Gaming Suite (desktop).
//!
//! Otimização principal: todas as telas de jogo são webviews filhas de UMA janela e usam
//! a MESMA pasta de dados do WebView2. Cada conta recebe um perfil WebView2 próprio
//! (`profile_identifier`), que isola cookies e login mas divide o processo do navegador,
//! o processo de GPU e o serviço de rede. Antes, cada conta subia um Edge inteiro.

use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

mod monitor;
mod watch;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, State, Url, Webview,
    WebviewBuilder, WebviewUrl,
};

/// Precisam ser idênticos em todas as webviews que dividem a pasta de dados.
/// As três últimas opções (e IntensiveWakeUpThrottling) impedem o Chromium de desacelerar páginas
/// escondidas, minimizadas ou na bandeja: jogos e timers seguem no ritmo normal em segundo plano.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,MediaRouter,IntensiveWakeUpThrottling,CalculateNativeWinOcclusion \
--disable-background-networking --disable-component-update --disable-sync --disable-domain-reliability \
--no-pings --disable-breakpad --autoplay-policy=no-user-gesture-required \
--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
const FPS_SCRIPT: &str = include_str!("fps.js");
const TWITCH_SCRIPT: &str = include_str!("twitch.js");
const BACKGROUND_FPS: u32 = 15;
const OFFSCREEN: f64 = -30000.0;
/// Fundo escuro do app: aparece no lugar do branco padrão do WebView2 enquanto uma tela
/// cria, mostra, redimensiona ou troca de página (evita o "flash" branco).
const BACKGROUND: tauri::window::Color = tauri::window::Color(7, 9, 13, 255);

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Target {
    key: String,
    url: String,
    account: String,
    /// show | background | hide | suspend | close
    state: String,
    rect: Option<Rect>,
    #[serde(default)]
    active: bool,
}

#[derive(Default)]
struct View {
    url: String,
    applied: String,
    rect: Option<Rect>,
    muted: Option<bool>,
    fps: u32,
    raster: Option<u32>,
}

#[derive(Default)]
struct Views(Mutex<HashMap<String, View>>);

/// FPS atual de cada tela, separado de `Views`: é lido no carregamento de página (thread
/// principal) e nunca fica travado enquanto a thread principal é chamada.
#[derive(Default)]
struct FpsMap(Mutex<HashMap<String, u32>>);

#[derive(Serialize, Clone)]
struct Status {
    key: String,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

fn label(key: &str) -> String {
    let safe: String = key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .collect();
    format!("game-{safe}")
}

/// Perfil WebView2 estável por conta (os ids de conta são UUIDs).
fn profile_id(account: &str) -> [u8; 16] {
    if let Ok(u) = uuid::Uuid::parse_str(account) {
        return *u.as_bytes();
    }
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut out = [0u8; 16];
    for (i, chunk) in out.chunks_mut(8).enumerate() {
        let mut h = DefaultHasher::new();
        (i, account).hash(&mut h);
        chunk.copy_from_slice(&h.finish().to_le_bytes());
    }
    out
}

/// Ajustes do WebView2 que o Tauri não expõe.
#[cfg(windows)]
fn tune(wv: &Webview, low_memory: Option<bool>, mute: Option<bool>, suspend: Option<bool>) {
    let _ = wv.with_webview(move |pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::core::Interface;
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        if let Some(low) = low_memory {
            if let Ok(w) = core.cast::<ICoreWebView2_19>() {
                let level = if low {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                let _ = w.SetMemoryUsageTargetLevel(level);
            }
        }
        if let Some(m) = mute {
            if let Ok(w) = core.cast::<ICoreWebView2_8>() {
                let _ = w.SetIsMuted(m);
            }
        }
        if let Some(s) = suspend {
            if let Ok(w) = core.cast::<ICoreWebView2_3>() {
                if s {
                    let handler = webview2_com::TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                    let _ = w.TrySuspend(&handler);
                } else {
                    let _ = w.Resume();
                }
            }
        }
    });
}

#[cfg(not(windows))]
fn tune(_: &Webview, _: Option<bool>, _: Option<bool>, _: Option<bool>) {}

/// Resolução de renderização da tela, em % da escala do monitor. Abaixo de 100 o WebView2
/// desenha menos pixels (menos memória de GPU e menos trabalho por quadro).
#[cfg(windows)]
fn set_quality(wv: &Webview, percent: u32, monitor_scale: f64) {
    let _ = wv.with_webview(move |pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller3;
        use windows::core::Interface;
        let Ok(c) = pw.controller().cast::<ICoreWebView2Controller3>() else { return };
        if percent >= 100 {
            let _ = c.SetRasterizationScale(monitor_scale);
            let _ = c.SetShouldDetectMonitorScaleChanges(true);
        } else {
            let _ = c.SetShouldDetectMonitorScaleChanges(false);
            let _ = c.SetRasterizationScale(monitor_scale * percent as f64 / 100.0);
        }
    });
}

#[cfg(not(windows))]
fn set_quality(_: &Webview, _: u32, _: f64) {}

/// Domínios de anúncios e rastreamento mais comuns em sites de jogos.
const BLOCKED: &[&str] = &[
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com",
    "googletagmanager.com", "googletagservices.com", "adservice.google.com", "pagead2.googlesyndication.com",
    "amazon-adsystem.com", "adnxs.com", "adsrvr.org", "criteo.com", "criteo.net", "rubiconproject.com",
    "pubmatic.com", "openx.net", "casalemedia.com", "taboola.com", "outbrain.com", "smartadserver.com",
    "moatads.com", "scorecardresearch.com", "quantserve.com", "hotjar.com", "clarity.ms",
    "connect.facebook.net", "ads-twitter.com", "analytics.tiktok.com", "bat.bing.com", "yandex.ru/metrika",
    "mc.yandex.ru", "advertising.com", "adform.net", "sharethrough.com", "teads.tv", "yieldmo.com",
    "33across.com", "media.net", "propellerads.com", "popads.net", "popcash.net", "exoclick.com",
    "juicyads.com", "adsterra.com", "hilltopads.net", "mgid.com", "revcontent.com", "zedo.com",
    "imasdk.googleapis.com", "fundingchoicesmessages.google.com", "cdn.privacy-mgmt.com",
];

/// Responde 403 vazio para pedidos aos domínios bloqueados. Os filtros são por domínio,
/// então só esses pedidos passam pelo handler (o resto da página não é afetado).
#[cfg(windows)]
fn install_blocker(wv: &Webview) {
    let _ = wv.with_webview(|pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::core::{Interface, HSTRING};
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        let env = pw.environment();
        let w22 = core.cast::<ICoreWebView2_22>().ok();
        for d in BLOCKED {
            for pattern in [format!("*://*.{d}*"), format!("*://{d}*")] {
                let p = HSTRING::from(pattern);
                let _ = match &w22 {
                    Some(w) => w.AddWebResourceRequestedFilterWithRequestSourceKinds(
                        &p,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                    ),
                    None => core.AddWebResourceRequestedFilter(&p, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL),
                };
            }
        }
        let handler = webview2_com::WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                if let Ok(resp) = env.CreateWebResourceResponse(None, 403, &HSTRING::from("Blocked"), &HSTRING::new()) {
                    let _ = args.SetResponse(&resp);
                }
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_WebResourceRequested(&handler, &mut token);
    });
}

#[cfg(not(windows))]
fn install_blocker(_: &Webview) {}

/// Chama um método do protocolo do DevTools na tela e devolve o JSON da resposta
/// (None se falhar). O callback roda na thread principal.
#[cfg(windows)]
fn cdp(wv: &Webview, method: &'static str, params: String, done: impl FnOnce(Option<Value>) + Send + 'static) {
    let _ = wv.with_webview(move |pw| unsafe {
        use windows::core::HSTRING;
        let Ok(core) = pw.controller().CoreWebView2() else { return done(None) };
        let slot = std::sync::Arc::new(Mutex::new(Some(done)));
        let s2 = slot.clone();
        let handler = webview2_com::CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json: String| {
            let v = hr.ok().and_then(|_| serde_json::from_str::<Value>(&json).ok());
            if let Some(f) = s2.lock().ok().and_then(|mut f| f.take()) {
                f(v);
            }
            Ok(())
        }));
        if core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler).is_err() {
            if let Some(f) = slot.lock().ok().and_then(|mut f| f.take()) {
                f(None);
            }
        }
    });
}

#[cfg(not(windows))]
fn cdp(_: &Webview, _: &'static str, _: String, done: impl FnOnce(Option<Value>) + Send + 'static) {
    done(None);
}

/// Avalia uma expressão JavaScript na página e devolve o valor (objetos viram JSON).
fn eval_value(wv: &Webview, expression: &str, done: impl FnOnce(Option<Value>) + Send + 'static) {
    let params = serde_json::json!({ "expression": expression, "returnByValue": true }).to_string();
    cdp(wv, "Runtime.evaluate", params, move |v| {
        done(v.and_then(|v| v.get("result").and_then(|r| r.get("value")).cloned()));
    });
}

/// Clique remoto (monitoramento pelo celular): x e y de 0 a 1 sobre a área visível da tela.
fn remote_click(wv: &Webview, x: f64, y: f64) {
    let wv2 = wv.clone();
    eval_value(wv, "({w:innerWidth,h:innerHeight})", move |v| {
        let Some(v) = v else { return };
        let (w, h) = (v["w"].as_f64().unwrap_or(0.0), v["h"].as_f64().unwrap_or(0.0));
        if w < 1.0 || h < 1.0 {
            return;
        }
        let (px, py) = ((x * w).round(), (y * h).round());
        let ev = |kind: &str| serde_json::json!({ "type": kind, "x": px, "y": py, "button": "left", "buttons": if kind == "mouseReleased" { 0 } else { 1 }, "clickCount": 1 }).to_string();
        let moved = serde_json::json!({ "type": "mouseMoved", "x": px, "y": py, "button": "none" }).to_string();
        let (pressed, released) = (ev("mousePressed"), ev("mouseReleased"));
        let w3 = wv2.clone();
        cdp(&wv2, "Input.dispatchMouseEvent", moved, move |_| {
            let w4 = w3.clone();
            cdp(&w3, "Input.dispatchMouseEvent", pressed, move |_| {
                cdp(&w4, "Input.dispatchMouseEvent", released, |_| {});
            });
        });
    });
}

fn set_fps(wv: &Webview, fps: u32) {
    let _ = wv.eval(format!("window.__bgsFps&&window.__bgsFps({fps})"));
}

fn emit_status(app: &AppHandle, key: &str, state: &str) {
    let _ = app.emit_to(
        EventTarget::webview("ui"),
        "frame-status",
        Status { key: key.into(), state: state.into(), url: None },
    );
}

#[derive(Serialize, Clone)]
struct KeyUrl {
    key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    combo: Option<String>,
}

fn emit_ui<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let _ = app.emit_to(EventTarget::webview("ui"), event, payload);
}

/// Atalhos do navegador também funcionam com o foco dentro de uma tela (o WebView2 entrega
/// a tecla antes da página) e clicar dentro de uma tela a torna a tela ativa.
#[cfg(windows)]
fn install_keys(wv: &Webview, key: String) {
    let app = wv.app_handle().clone();
    let _ = wv.with_webview(move |pw| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};
        let controller = pw.controller();
        let (a1, k1) = (app.clone(), key.clone());
        let handler = webview2_com::AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
            args.KeyEventKind(&mut kind)?;
            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                return Ok(());
            }
            let mut vk = 0u32;
            args.VirtualKey(&mut vk)?;
            let down = |k: u16| GetKeyState(k as i32) < 0;
            let (ctrl, shift, alt) = (down(VK_CONTROL.0), down(VK_SHIFT.0), down(VK_MENU.0));
            let name = match vk {
                0x09 => "tab".to_string(),
                0x30..=0x39 | 0x41..=0x5A => ((vk as u8) as char).to_ascii_lowercase().to_string(),
                _ => return Ok(()),
            };
            let combo = format!("{}{}{}{}", if ctrl { "ctrl+" } else { "" }, if alt { "alt+" } else { "" }, if shift { "shift+" } else { "" }, name);
            const COMBOS: &[&str] = &["ctrl+t", "ctrl+w", "ctrl+l", "ctrl+tab", "ctrl+shift+tab", "ctrl+shift+t", "ctrl+alt+c", "alt+o", "alt+g"];
            let digit = name.len() == 1 && name.as_bytes()[0].is_ascii_digit() && name != "0" && (ctrl ^ alt) && !shift;
            if COMBOS.contains(&combo.as_str()) || digit {
                args.SetHandled(true)?;
                emit_ui(&a1, "shortcut", KeyUrl { key: k1.clone(), url: None, title: None, combo: Some(combo) });
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = controller.add_AcceleratorKeyPressed(&handler, &mut token);
        let (a2, k2) = (app.clone(), key.clone());
        let focus = webview2_com::FocusChangedEventHandler::create(Box::new(move |_, _| {
            emit_ui(&a2, "frame-focus", k2.clone());
            Ok(())
        }));
        let _ = controller.add_GotFocus(&focus, &mut token);
    });
}

#[cfg(not(windows))]
fn install_keys(_: &Webview, _: String) {}

fn create(app: &AppHandle, t: &Target, rect: Rect) -> Result<Webview, String> {
    let url: Url = t.url.parse().map_err(|e| format!("URL inválida: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Só URLs http(s) são permitidas.".into());
    }
    let window = app.get_window("main").ok_or("janela principal não encontrada")?;
    let key = t.key.clone();
    let (key_t, key_w, app_w) = (t.key.clone(), t.key.clone(), app.clone());
    let mut builder = WebviewBuilder::new(label(&t.key), WebviewUrl::External(url))
        .additional_browser_args(BROWSER_ARGS)
        .profile_identifier(profile_id(&t.account))
        .background_color(BACKGROUND)
        .initialization_script(FPS_SCRIPT)
        // Sem isto o wry recusa todo window.open, e os logins por pop-up (Google, Facebook,
        // Discord…) não abrem. Allow usa a janela pop-up padrão do WebView2, no mesmo perfil
        // da conta e com window.opener funcionando, que é o que o login precisa.
        //
        // Navegador: links "abrir em nova aba" (sem tamanho de janela) viram aba nova do app,
        // na mesma conta; pop-ups com tamanho (logins) continuam como janela.
        .on_new_window(move |url, features| {
            if features.size().is_some() || !matches!(url.scheme(), "http" | "https") {
                return tauri::webview::NewWindowResponse::Allow;
            }
            emit_ui(&app_w, "open-tab", KeyUrl { key: key_w.clone(), url: Some(url.to_string()), title: None, combo: None });
            tauri::webview::NewWindowResponse::Deny
        })
        .on_document_title_changed(move |wv, title| {
            emit_ui(wv.app_handle(), "frame-title", KeyUrl { key: key_t.clone(), url: None, title: Some(title), combo: None });
        })
        .on_page_load(move |wv, payload| {
            use tauri::webview::PageLoadEvent;
            let app = wv.app_handle().clone();
            match payload.event() {
                PageLoadEvent::Started => {
                    emit_status(&app, &key, "loading");
                    emit_ui(&app, "frame-url", KeyUrl { key: key.clone(), url: Some(payload.url().to_string()), title: None, combo: None });
                }
                PageLoadEvent::Finished => {
                    watch::mark_loaded(&key);
                    // O script de FPS reinicia a cada página: reaplica o limite atual.
                    let fps = app.state::<FpsMap>().0.lock().ok().and_then(|m| m.get(&key).copied()).unwrap_or(0);
                    if fps > 0 {
                        set_fps(&wv, fps);
                    }
                    emit_status(&app, &key, "live");
                    emit_ui(&app, "frame-url", KeyUrl { key: key.clone(), url: Some(payload.url().to_string()), title: None, combo: None });
                }
            }
        });
    if options(app).keep_twitch {
        // Em todos os frames: o player da Twitch costuma vir num iframe de outro domínio.
        builder = builder.initialization_script_for_all_frames(TWITCH_SCRIPT);
    }
    let wv = window
        .add_child(builder, LogicalPosition::new(rect.x, rect.y), LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)))
        .map_err(|e| e.to_string())?;
    if options(app).ad_block {
        install_blocker(&wv);
    }
    install_keys(&wv, t.key.clone());
    Ok(wv)
}

/// Recebe o estado desejado de cada tela e aplica só o que mudou.
/// Precisa ser `async`: comandos síncronos rodam na thread principal, e criar uma webview
/// a partir dela trava o app no Windows (a criação espera a própria thread principal).
#[tauri::command]
async fn sync_views(app: AppHandle, views: State<'_, Views>, targets: Vec<Target>) -> Result<Vec<Status>, String> {
    let mut map = views.0.lock().map_err(|e| e.to_string())?;
    let wanted: std::collections::HashSet<&str> = targets.iter().filter(|t| t.state != "close").map(|t| t.key.as_str()).collect();
    for key in map.keys().filter(|k| !wanted.contains(k.as_str())).cloned().collect::<Vec<_>>() {
        if let Some(wv) = app.get_webview(&label(&key)) {
            let _ = wv.close();
        }
        map.remove(&key);
    }
    let mut out = Vec::new();
    // Primeiro as telas que vão aparecer, depois as que saem: na troca de aba a nova já está
    // no lugar quando a antiga some (sem um quadro vazio no meio).
    let mut ordered: Vec<&Target> = targets.iter().filter(|t| t.state == "show").collect();
    ordered.extend(targets.iter().filter(|t| t.state != "show"));
    for t in ordered {
        if t.state == "close" {
            continue;
        }
        // A URL só é usada ao criar a tela: depois disso a navegação é da própria página
        // (ou explícita, por browser_action), como num navegador.
        let wv = app.get_webview(&label(&t.key));
        let rect = t.rect.unwrap_or(Rect { x: OFFSCREEN, y: OFFSCREEN, width: 800.0, height: 600.0 });
        let wv = match wv {
            Some(w) => w,
            None if t.state == "show" || t.state == "background" => {
                let w = create(&app, t, rect)?;
                map.insert(t.key.clone(), View { url: t.url.clone(), rect: Some(rect), ..Default::default() });
                w
            }
            None => {
                out.push(Status { key: t.key.clone(), state: "unloaded".into(), url: None });
                continue;
            }
        };
        let v = map.entry(t.key.clone()).or_default();
        v.url = t.url.clone();
        let was = std::mem::replace(&mut v.applied, t.state.clone());
        match t.state.as_str() {
            "show" => {
                if v.rect != Some(rect) {
                    let _ = wv.set_position(LogicalPosition::new(rect.x, rect.y));
                    let _ = wv.set_size(LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)));
                    v.rect = Some(rect);
                }
                if was != "show" {
                    let _ = wv.show();
                    tune(&wv, Some(false), None, if was == "suspend" { Some(false) } else { None });
                }
            }
            "background" => {
                // Continua rodando (visível para o WebView2), mas fora da tela.
                if was != "background" {
                    let _ = wv.set_position(LogicalPosition::new(OFFSCREEN, OFFSCREEN));
                    v.rect = None;
                    let _ = wv.show();
                    tune(&wv, Some(false), None, if was == "suspend" { Some(false) } else { None });
                }
            }
            "hide" => {
                if was != "hide" {
                    let _ = wv.hide();
                    tune(&wv, Some(true), None, if was == "suspend" { Some(false) } else { None });
                }
            }
            "suspend" => {
                if was != "suspend" {
                    let _ = wv.hide();
                    tune(&wv, Some(true), None, Some(true));
                }
            }
            other => return Err(format!("estado desconhecido: {other}")),
        }
        // Som só na tela ativa; FPS limitado nas telas sem foco.
        let opts = options(&app);
        let mute = MUTE_ALL.load(Ordering::Relaxed) || !(t.state == "show" && t.active);
        if v.muted != Some(mute) {
            tune(&wv, None, Some(mute), None);
            v.muted = Some(mute);
        }
        let fps = match t.state.as_str() {
            "show" if t.active => 0,
            // Fluido: telas visíveis sem foco a pelo menos 60 FPS.
            "show" if opts.smooth && opts.inactive_fps != 0 => opts.inactive_fps.max(60),
            "show" => opts.inactive_fps,
            // Fluido/Desempenho: em segundo plano no mesmo FPS das telas sem foco (jogos que
            // contam o tempo por quadro não ficam lentos); senão, 15 FPS.
            "background" if opts.smooth => if opts.inactive_fps == 0 { 0 } else { opts.inactive_fps.max(30) },
            "background" => BACKGROUND_FPS,
            _ => v.fps,
        };
        if fps != v.fps {
            set_fps(&wv, fps);
            v.fps = fps;
            if let Ok(mut m) = app.state::<FpsMap>().0.lock() {
                m.insert(t.key.clone(), fps);
            }
        }
        let quality = match t.state.as_str() {
            // Fluido: resolução sempre cheia, nada a redesenhar ao trocar a tela ativa ou de aba.
            "show" | "background" if opts.smooth => Some(100),
            "show" if t.active => Some(100),
            "show" => Some(opts.inactive_quality),
            "background" => Some(50),
            _ => None,
        };
        if quality.is_some() && quality != v.raster {
            let scale = app.get_window("main").and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
            set_quality(&wv, quality.unwrap(), scale);
            v.raster = quality;
        }
        let state = match t.state.as_str() { "show" => "live", "background" => "background", "hide" => "parked", _ => "suspended" };
        out.push(Status { key: t.key.clone(), state: state.into(), url: None });
    }
    Ok(out)
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase", default)]
struct Options {
    /// FPS das telas visíveis sem foco (0 = sem limite).
    inactive_fps: u32,
    /// Resolução das telas visíveis sem foco, em % (100, 75 ou 50).
    inactive_quality: u32,
    /// Bloquear anúncios e rastreadores nas telas criadas daqui em diante.
    ad_block: bool,
    /// Vigia: verifica telas paradas e pedidos de login a cada minuto.
    watch: bool,
    /// Minutos com a imagem idêntica para considerar a tela parada (0 = não verificar).
    freeze_minutes: u32,
    /// Recarregar sozinho as telas paradas.
    auto_reload: bool,
    /// Dar play sozinho nos players da Twitch que pararem (telas abertas daqui em diante).
    keep_twitch: bool,
    /// Recarregar as telas, uma por vez, quando o app passar desta RAM (GB, 0 = nunca).
    ram_limit_gb: u32,
    /// Modo Fluido: resolução sempre cheia e FPS mais alto nas telas sem foco.
    smooth: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { inactive_fps: 30, inactive_quality: 75, ad_block: true, watch: true, freeze_minutes: 10, auto_reload: false, keep_twitch: true, ram_limit_gb: 8, smooth: false }
    }
}

#[derive(Default)]
struct Settings(Mutex<Options>);

fn options(app: &AppHandle) -> Options {
    app.state::<Settings>().0.lock().map(|v| *v).unwrap_or_default()
}

#[tauri::command]
fn set_options(settings: State<Settings>, options: Options) {
    if let Ok(mut v) = settings.0.lock() {
        *v = Options {
            inactive_fps: options.inactive_fps.min(240),
            inactive_quality: options.inactive_quality.clamp(25, 100),
            ad_block: options.ad_block,
            watch: options.watch,
            freeze_minutes: options.freeze_minutes.min(240),
            auto_reload: options.auto_reload,
            keep_twitch: options.keep_twitch,
            ram_limit_gb: options.ram_limit_gb.min(64),
            smooth: options.smooth,
        };
    }
}

/// Silenciar tudo (menu da bandeja).
static MUTE_ALL: AtomicBool = AtomicBool::new(false);

#[tauri::command]
async fn browser_action(app: AppHandle, key: String, action: String, url: Option<String>) -> Result<(), String> {
    let wv = app.get_webview(&label(&key)).ok_or("Tela não carregada.")?;
    match action.as_str() {
        "back" => wv.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => wv.eval("history.forward()").map_err(|e| e.to_string()),
        "reload" => wv.reload().map_err(|e| e.to_string()),
        "home" | "navigate" => {
            let url: Url = url.ok_or("URL ausente")?.parse().map_err(|e| format!("{e}"))?;
            wv.navigate(url).map_err(|e| e.to_string())
        }
        "focus" => wv.set_focus().map_err(|e| e.to_string()),
        _ => Err("ação desconhecida".into()),
    }
}

/// Devolve o foco do teclado à interface (Ctrl+L dentro de uma tela).
#[tauri::command]
fn focus_ui(app: AppHandle) {
    if let Some(ui) = app.get_webview("ui") {
        let _ = ui.set_focus();
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("profiles.json"))
}

#[tauri::command]
fn get_config(app: AppHandle) -> Result<Value, String> {
    match fs::read_to_string(config_path(&app)?) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(_) => Ok(Value::Null),
    }
}

#[tauri::command]
fn save_config(app: AppHandle, config: Value) -> Result<(), String> {
    let path = config_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// RAM e CPU somadas do app e de todos os processos do WebView2 que ele abriu.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    ram_mb: f64,
    cpu_percent: f32,
    processes: usize,
}

struct Monitor(Mutex<sysinfo::System>);

#[tauri::command]
fn get_usage(monitor: State<Monitor>) -> Result<Usage, String> {
    let mut sys = monitor.0.lock().map_err(|e| e.to_string())?;
    Ok(measure(&mut sys))
}

/// RAM/CPU do app e de toda a árvore de processos do WebView2.
fn measure(sys: &mut sysinfo::System) -> Usage {
    use sysinfo::{Pid, ProcessesToUpdate};
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let me = Pid::from_u32(std::process::id());
    let procs = sys.processes();
    let mut tree = vec![me];
    let mut i = 0;
    while i < tree.len() {
        let parent = tree[i];
        tree.extend(procs.iter().filter(|(_, p)| p.parent() == Some(parent)).map(|(pid, _)| *pid));
        i += 1;
    }
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f32;
    let (mut ram, mut cpu) = (0u64, 0f32);
    for pid in &tree {
        if let Some(p) = procs.get(pid) {
            ram += p.memory();
            cpu += p.cpu_usage();
        }
    }
    Usage { ram_mb: ram as f64 / 1048576.0, cpu_percent: cpu / cores, processes: tree.len() }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "show", "Mostrar Browser Gaming Suite", true, None::<&str>)?;
    let mute = CheckMenuItem::with_id(app, "mute", "Silenciar tudo", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Sair (fecha todos os jogos)", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &mute, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("Browser Gaming Suite")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, e| match e.id.as_ref() {
            "show" => show_main(app),
            "mute" => {
                toggle_mute(app);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    app.manage(MuteItem(mute));
    Ok(())
}

struct MuteItem(tauri::menu::CheckMenuItem<tauri::Wry>);

/// Liga/desliga "Silenciar tudo" (bandeja ou celular) e reaplica o som de todas as telas.
fn toggle_mute(app: &AppHandle) -> bool {
    let on = !MUTE_ALL.load(Ordering::Relaxed);
    MUTE_ALL.store(on, Ordering::Relaxed);
    if let Some(item) = app.try_state::<MuteItem>() {
        let _ = item.0.set_checked(on);
    }
    let _ = app.emit_to(EventTarget::webview("ui"), "resync", on);
    on
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Views::default())
        .manage(FpsMap::default())
        .manage(Settings::default())
        .manage(Monitor(Mutex::new(sysinfo::System::new())))
        .invoke_handler(tauri::generate_handler![sync_views, focus_ui, set_options, browser_action, get_config, save_config, get_usage, monitor::get_monitor, monitor::set_monitor, monitor::set_monitor_meta, watch::get_health])
        .setup(|app| {
            let window = tauri::window::WindowBuilder::new(app, "main")
                .title("Browser Gaming Suite")
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 600.0)
                .background_color(BACKGROUND)
                .build()?;
            // Fechar a janela só esconde: os jogos continuam rodando pela bandeja.
            let w = window.clone();
            window.on_window_event(move |e| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                    api.prevent_close();
                    let _ = w.hide();
                }
            });
            tray(app.handle())?;
            monitor::init(app.handle());
            watch::init(app.handle());
            let size = window.inner_size()?.to_logical::<f64>(window.scale_factor()?);
            window.add_child(
                WebviewBuilder::new("ui", WebviewUrl::App("index.html".into()))
                    .additional_browser_args(BROWSER_ARGS)
                    .background_color(BACKGROUND)
                    .auto_resize(),
                LogicalPosition::new(0.0, 0.0),
                size,
            )?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o Browser Gaming Suite");
}
