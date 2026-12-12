//! Monitoramento web: um servidor HTTP pequeno, na rede local, que mostra uma imagem
//! atualizada de cada tela rodando. Protegido por senha (só o hash fica salvo).
//!
//! Para economizar, as telas só são capturadas enquanto alguém está com a página aberta.

use std::{
    collections::HashMap,
    fs,
    io::Read,
    net::UdpSocket,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tiny_http::{Header, Method, Request, Response, Server};

const SESSION_TTL: Duration = Duration::from_secs(12 * 3600);
const VIEWER_TTL: Duration = Duration::from_secs(30);
const CAPTURE_EVERY: Duration = Duration::from_secs(4);
/// A tela aberta em tela cheia no celular é capturada mais vezes.
const FOCUS_EVERY: Duration = Duration::from_millis(1500);
const FOCUS_TTL: Duration = Duration::from_secs(10);
const PAGE: &str = include_str!("monitor.html");

#[derive(Serialize, Deserialize, Clone, Default)]
struct StoredCfg {
    enabled: bool,
    port: u16,
    salt: String,
    hash: String,
}

/// Dados de cada tela enviados pela interface (nomes e estado).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    key: String,
    profile: String,
    account: String,
    state: String,
    #[serde(default)]
    active: bool,
}

struct Capture {
    jpeg: Arc<Vec<u8>>,
    at: u64,
}

#[derive(Default)]
struct Shared {
    cfg: Mutex<StoredCfg>,
    meta: Mutex<Vec<Meta>>,
    captures: Mutex<HashMap<String, Capture>>,
    errors: Mutex<HashMap<String, String>>,
    sessions: Mutex<HashMap<String, Instant>>,
    last_view: Mutex<Option<Instant>>,
    fails: Mutex<(u32, Option<Instant>)>,
    server: Mutex<Option<Arc<Server>>>,
    path: Mutex<PathBuf>,
    focus: Mutex<Option<(String, Instant)>>,
    app: OnceLock<AppHandle>,
}

fn shared() -> &'static Shared {
    static S: OnceLock<Shared> = OnceLock::new();
    S.get_or_init(Shared::default)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn hash_password(salt: &str, password: &str) -> String {
    let mut h: Vec<u8> = Sha256::digest(format!("{salt}:{password}")).to_vec();
    for _ in 0..100_000 {
        h = Sha256::digest(&h).to_vec();
    }
    h.iter().map(|b| format!("{b:02x}")).collect()
}

fn eq_ct(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Endereços para abrir no celular (IP da máquina na rede local).
fn urls(port: u16) -> Vec<String> {
    let mut out = Vec::new();
    // Truque comum: "conectar" um socket UDP não envia nada, só escolhe a interface de saída.
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        if s.connect("192.168.0.1:80").is_ok() {
            if let Ok(addr) = s.local_addr() {
                out.push(format!("http://{}:{port}", addr.ip()));
            }
        }
    }
    out.push(format!("http://localhost:{port}"));
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    running: bool,
    port: u16,
    has_password: bool,
    urls: Vec<String>,
    error: Option<String>,
}

fn status(error: Option<String>) -> Status {
    let s = shared();
    let cfg = s.cfg.lock().unwrap().clone();
    let running = s.server.lock().unwrap().is_some();
    Status { enabled: cfg.enabled, running, port: cfg.port, has_password: !cfg.hash.is_empty(), urls: urls(cfg.port), error }
}

fn save(cfg: &StoredCfg) {
    let path = shared().path.lock().unwrap().clone();
    if let Ok(json) = serde_json::to_vec_pretty(cfg) {
        let _ = fs::write(path, json);
    }
}

fn stop() {
    if let Some(server) = shared().server.lock().unwrap().take() {
        server.unblock();
    }
    shared().sessions.lock().unwrap().clear();
}

fn start() -> Result<(), String> {
    stop();
    let port = shared().cfg.lock().unwrap().port;
    let server = Arc::new(Server::http(("0.0.0.0", port)).map_err(|e| format!("Não foi possível abrir a porta {port}: {e}"))?);
    *shared().server.lock().unwrap() = Some(server.clone());
    for _ in 0..4 {
        let server = server.clone();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                handle(req);
            }
        });
    }
    Ok(())
}

/// Chamado no início do app.
pub fn init(app: &AppHandle) {
    let dir = app.path().app_config_dir().unwrap_or_default();
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("monitor.json");
    let cfg: StoredCfg = fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(StoredCfg { port: 8787, ..Default::default() });
    *shared().path.lock().unwrap() = path;
    let enabled = cfg.enabled && !cfg.hash.is_empty();
    *shared().cfg.lock().unwrap() = cfg;
    if enabled {
        let _ = start();
    }
    let _ = shared().app.set(app.clone());
    let app = app.clone();
    thread::spawn(move || capture_loop(app));
}

/// Telas rodando de verdade (para o vigia).
pub fn running_keys() -> Vec<String> {
    shared().meta.lock().unwrap().iter().filter(|m| matches!(m.state.as_str(), "live" | "background")).map(|m| m.key.clone()).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    enabled: bool,
    port: u16,
    /// Só quando o usuário digita uma senha nova.
    password: Option<String>,
}

#[tauri::command]
pub fn get_monitor() -> Status {
    status(None)
}

#[tauri::command]
pub async fn set_monitor(settings: Settings) -> Result<Status, String> {
    {
        let mut cfg = shared().cfg.lock().unwrap();
        if let Some(p) = settings.password.filter(|p| !p.is_empty()) {
            if p.chars().count() < 6 {
                return Err("A senha precisa ter pelo menos 6 caracteres.".into());
            }
            cfg.salt = uuid::Uuid::new_v4().simple().to_string();
            cfg.hash = hash_password(&cfg.salt, &p);
            shared().sessions.lock().unwrap().clear();
        }
        if settings.enabled && cfg.hash.is_empty() {
            return Err("Defina uma senha para ligar o monitoramento.".into());
        }
        cfg.enabled = settings.enabled;
        cfg.port = if settings.port >= 1024 { settings.port } else { 8787 };
        save(&cfg);
    }
    if settings.enabled {
        if let Err(e) = start() {
            return Ok(status(Some(e)));
        }
    } else {
        stop();
    }
    Ok(status(None))
}

#[tauri::command]
pub fn set_monitor_meta(meta: Vec<Meta>) {
    let keys: Vec<String> = meta.iter().map(|m| m.key.clone()).collect();
    *shared().meta.lock().unwrap() = meta;
    shared().captures.lock().unwrap().retain(|k, _| keys.contains(k));
}

// ---------------- Captura ----------------

fn capture_loop(app: AppHandle) {
    let (mut last_all, mut last_focus) = (Instant::now(), Instant::now());
    loop {
        thread::sleep(Duration::from_millis(250));
        let s = shared();
        let watching = s.last_view.lock().unwrap().is_some_and(|t| t.elapsed() < VIEWER_TTL);
        if !watching || s.server.lock().unwrap().is_none() {
            continue;
        }
        let focus = s.focus.lock().unwrap().clone().filter(|(_, t)| t.elapsed() < FOCUS_TTL).map(|(k, _)| k);
        let keys: Vec<String> = if last_all.elapsed() >= CAPTURE_EVERY {
            last_all = Instant::now();
            last_focus = Instant::now();
            s.meta.lock().unwrap().iter().filter(|m| matches!(m.state.as_str(), "live" | "background" | "loading")).map(|m| m.key.clone()).collect()
        } else if let Some(k) = focus.filter(|_| last_focus.elapsed() >= FOCUS_EVERY) {
            last_focus = Instant::now();
            vec![k]
        } else {
            continue;
        };
        for key in keys {
            if let Some(wv) = app.get_webview(&crate::label(&key)) {
                capture(&wv, key);
            }
        }
    }
}

/// Nova captura logo depois de um clique remoto, para o celular ver o resultado.
fn capture_soon(key: String) {
    thread::spawn(move || {
        for ms in [350, 900] {
            thread::sleep(Duration::from_millis(ms));
            if let Some(wv) = shared().app.get().and_then(|a| a.get_webview(&crate::label(&key))) {
                capture(&wv, key.clone());
            }
        }
    });
}

/// Ações do celular: clicar, tornar ativa, recarregar, silenciar tudo.
fn action(body: &str) -> Result<serde_json::Value, String> {
    #[derive(Deserialize)]
    struct Req {
        key: String,
        action: String,
        x: Option<f64>,
        y: Option<f64>,
    }
    let req: Req = serde_json::from_str(body).map_err(|_| "pedido inválido")?;
    let app = shared().app.get().ok_or("app não iniciado")?;
    if req.action == "mute" {
        return Ok(serde_json::json!({ "ok": true, "muted": crate::toggle_mute(app) }));
    }
    if !shared().meta.lock().unwrap().iter().any(|m| m.key == req.key) {
        return Err("tela desconhecida".into());
    }
    match req.action.as_str() {
        "active" => {
            let _ = app.emit_to(tauri::EventTarget::webview("ui"), "remote-active", req.key.clone());
        }
        "reload" | "click" => {
            let wv = app.get_webview(&crate::label(&req.key)).ok_or("tela não carregada no computador")?;
            if req.action == "reload" {
                wv.reload().map_err(|e| e.to_string())?;
            } else {
                let (x, y) = (req.x.unwrap_or(-1.0), req.y.unwrap_or(-1.0));
                if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
                    return Err("posição inválida".into());
                }
                crate::remote_click(&wv, x, y);
                capture_soon(req.key.clone());
            }
        }
        _ => return Err("ação desconhecida".into()),
    }
    Ok(serde_json::json!({ "ok": true }))
}

fn json(v: serde_json::Value, code: u16) -> Response<std::io::Cursor<Vec<u8>>> {
    security(Response::from_string(v.to_string()).with_status_code(code).with_header(header("Content-Type", "application/json")))
}

fn store(key: String, jpeg: Vec<u8>) {
    if jpeg.len() > 100 {
        shared().errors.lock().unwrap().remove(&key);
        shared().captures.lock().unwrap().insert(key, Capture { jpeg: Arc::new(jpeg), at: now_ms() });
    } else {
        fail(key, "imagem vazia".into());
    }
}

fn fail(key: String, error: String) {
    shared().errors.lock().unwrap().insert(key, error);
}

/// Captura pelo protocolo do DevTools (Page.captureScreenshot): JPEG com qualidade
/// controlada e sem depender de stream COM. Se falhar, tenta o CapturePreview do WebView2.
#[cfg(windows)]
fn capture(wv: &tauri::Webview, key: String) {
    let _ = wv.with_webview(move |pw| unsafe {
        use base64::Engine;
        use windows::core::HSTRING;
        let Ok(core) = pw.controller().CoreWebView2() else { return fail(key, "webview indisponível".into()) };
        let core2 = core.clone();
        let k = key.clone();
        let handler = webview2_com::CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json: String| {
            let decoded = hr.ok().and_then(|_| serde_json::from_str::<serde_json::Value>(&json).ok())
                .and_then(|v| v.get("data").and_then(|d| d.as_str()).map(str::to_owned))
                .and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok());
            match decoded {
                Some(jpeg) if jpeg.len() > 100 => store(k, jpeg),
                _ => capture_preview(&core2, k),
            }
            Ok(())
        }));
        let params = HSTRING::from(r#"{"format":"jpeg","quality":60,"optimizeForSpeed":true}"#);
        if let Err(e) = core.CallDevToolsProtocolMethod(&HSTRING::from("Page.captureScreenshot"), &params, &handler) {
            fail(key.clone(), format!("DevTools: {e}"));
            capture_preview(&core, key);
        }
    });
}

#[cfg(windows)]
unsafe fn capture_preview(core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2, key: String) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;
    let Some(stream) = SHCreateMemStream(None) else { return fail(key, "sem memória para a captura".into()) };
    let s2 = stream.clone();
    let k = key.clone();
    let handler = webview2_com::CapturePreviewCompletedHandler::create(Box::new(move |hr| {
        if let Err(e) = hr {
            fail(k, format!("captura: {e}"));
            return Ok(());
        }
        let mut stat = STATSTG::default();
        if s2.Stat(&mut stat, STATFLAG_NONAME).is_ok() && s2.Seek(0, STREAM_SEEK_SET, None).is_ok() {
            let mut buf = vec![0u8; stat.cbSize as usize];
            let mut read = 0u32;
            if s2.Read(buf.as_mut_ptr() as _, buf.len() as u32, Some(&mut read)).is_ok() {
                buf.truncate(read as usize);
                store(k, buf);
                return Ok(());
            }
        }
        fail(k, "não foi possível ler a captura".into());
        Ok(())
    }));
    if let Err(e) = core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &handler) {
        fail(key, format!("captura: {e}"));
    }
}

#[cfg(not(windows))]
fn capture(_: &tauri::Webview, _: String) {}

// ---------------- HTTP ----------------

fn header(k: &str, v: &str) -> Header {
    Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap()
}

fn security(r: Response<std::io::Cursor<Vec<u8>>>) -> Response<std::io::Cursor<Vec<u8>>> {
    r.with_header(header("X-Frame-Options", "DENY"))
        .with_header(header("X-Content-Type-Options", "nosniff"))
        .with_header(header("Referrer-Policy", "no-referrer"))
        .with_header(header("Cache-Control", "no-store"))
}

fn html(body: String, code: u16) -> Response<std::io::Cursor<Vec<u8>>> {
    security(Response::from_string(body).with_status_code(code).with_header(header("Content-Type", "text/html; charset=utf-8")))
}

fn session_of(req: &Request) -> Option<String> {
    let cookie = req.headers().iter().find(|h| h.field.equiv("Cookie"))?.value.as_str().to_string();
    let token = cookie.split(';').map(str::trim).find_map(|c| c.strip_prefix("bgs_session="))?.to_string();
    let mut sessions = shared().sessions.lock().unwrap();
    sessions.retain(|_, t| t.elapsed() < SESSION_TTL);
    sessions.contains_key(&token).then_some(token)
}

fn url_decode(s: &str) -> String {
    let hex = |c: u8| (c as char).to_digit(16).map(|v| v as u8);
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                match (hex(b[i + 1]), hex(b[i + 2])) {
                    (Some(h), Some(l)) => {
                        out.push(h * 16 + l);
                        i += 2;
                    }
                    _ => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn login_page(error: &str) -> String {
    PAGE.replace("{{MODE}}", "login").replace("{{ERROR}}", error)
}

fn handle(mut req: Request) {
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    let method = req.method().clone();
    let session = session_of(&req);

    let resp = match (method, path.as_str()) {
        (Method::Post, "/login") => {
            let mut body = String::new();
            let _ = req.as_reader().take(4096).read_to_string(&mut body);
            let password = body.split('&').find_map(|kv| kv.strip_prefix("password=")).map(url_decode).unwrap_or_default();
            let mut fails = shared().fails.lock().unwrap();
            if fails.0 >= 5 && fails.1.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
                html(login_page("Muitas tentativas. Aguarde 1 minuto."), 429)
            } else {
                let cfg = shared().cfg.lock().unwrap().clone();
                if !cfg.hash.is_empty() && eq_ct(&hash_password(&cfg.salt, &password), &cfg.hash) {
                    *fails = (0, None);
                    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
                    shared().sessions.lock().unwrap().insert(token.clone(), Instant::now());
                    security(Response::from_string("").with_status_code(303))
                        .with_header(header("Location", "/"))
                        .with_header(header("Set-Cookie", &format!("bgs_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200")))
                } else {
                    *fails = (fails.0 + 1, Some(Instant::now()));
                    html(login_page("Senha incorreta."), 401)
                }
            }
        }
        (_, "/logout") => {
            if let Some(t) = &session {
                shared().sessions.lock().unwrap().remove(t);
            }
            security(Response::from_string("").with_status_code(303))
                .with_header(header("Location", "/"))
                .with_header(header("Set-Cookie", "bgs_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"))
        }
        (_, "/manifest.webmanifest") => security(
            Response::from_string(r##"{"name":"Gaming Suite Monitor","short_name":"Monitor","display":"standalone","background_color":"#07090d","theme_color":"#0c1017","start_url":"/"}"##)
                .with_header(header("Content-Type", "application/manifest+json")),
        ),
        (_, _) if session.is_none() => {
            if path.starts_with("/api/") || path.starts_with("/img/") {
                html(String::new(), 401)
            } else {
                html(login_page(""), 200)
            }
        }
        (Method::Get, "/") => html(PAGE.replace("{{MODE}}", "app").replace("{{ERROR}}", ""), 200),
        (Method::Post, "/api/action") => {
            // Cabeçalho próprio: outro site não consegue enviá-lo sem aprovação CORS.
            let ok_origin = req.headers().iter().any(|h| h.field.equiv("X-BGS") && h.value.as_str() == "1");
            let mut body = String::new();
            let _ = req.as_reader().take(4096).read_to_string(&mut body);
            if !ok_origin {
                json(serde_json::json!({ "error": "pedido recusado" }), 403)
            } else {
                match action(&body) {
                    Ok(v) => json(v, 200),
                    Err(e) => json(serde_json::json!({ "error": e }), 400),
                }
            }
        }
        (Method::Get, "/api/screens") => {
            *shared().last_view.lock().unwrap() = Some(Instant::now());
            let focus = url.split_once('?').and_then(|(_, q)| q.split('&').find_map(|kv| kv.strip_prefix("focus="))).map(url_decode);
            *shared().focus.lock().unwrap() = focus.filter(|k| !k.is_empty()).map(|k| (k, Instant::now()));
            let health = crate::watch::alerts();
            let caps = shared().captures.lock().unwrap();
            let errors = shared().errors.lock().unwrap();
            let list: Vec<serde_json::Value> = shared()
                .meta
                .lock()
                .unwrap()
                .iter()
                .map(|m| {
                    let at = caps.get(&m.key).map(|c| c.at);
                    let h = health.get(&m.key);
                    serde_json::json!({ "key": m.key, "profile": m.profile, "account": m.account, "state": m.state, "active": m.active, "capturedAt": at, "error": errors.get(&m.key),
                        "frozenMin": h.map(|h| h.frozen_min).unwrap_or(0), "login": h.is_some_and(|h| h.login) })
                })
                .collect();
            security(
                Response::from_string(serde_json::json!({ "now": now_ms(), "muted": crate::MUTE_ALL.load(std::sync::atomic::Ordering::Relaxed), "screens": list }).to_string())
                    .with_header(header("Content-Type", "application/json")),
            )
        }
        (Method::Get, p) if p.starts_with("/img/") => {
            let key = url_decode(&p[5..]);
            let jpeg = shared().captures.lock().unwrap().get(&key).map(|c| c.jpeg.clone());
            match jpeg {
                Some(j) => security(Response::from_data(j.as_ref().clone()).with_header(header("Content-Type", "image/jpeg"))),
                None => html(String::new(), 404),
            }
        }
        _ => html("Não encontrado".into(), 404),
    };
    let _ = req.respond(resp);
}
