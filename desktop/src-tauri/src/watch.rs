//! Vigia das telas: uma vez por minuto, em cada tela rodando,
//! - tira uma captura em baixa qualidade e compara com a anterior: se ficar
//!   idêntica por N minutos, a tela provavelmente travou ("parada");
//! - verifica se a página mostra um campo de senha visível ou está numa URL de login
//!   ("pedindo login"), o que indica que a sessão caiu.
//!
//! Custa quase nada: uma miniatura e uma consulta curta por tela, a cada 60 s.

use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, EventTarget, Manager, Webview};

const EVERY: Duration = Duration::from_secs(60);

/// Campo de senha visível (na página principal) ou URL típica de login.
const PROBE: &str = r#"(() => {
  const vis = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight; };
  const pw = [...document.querySelectorAll('input[type=password]')].some(vis);
  const url = /(^|[\/._#?=-])(login|log-in|signin|sign-in|logon|entrar|acesso|auth|oauth|sso)([\/._#?=&-]|$)/i.test(location.pathname + location.search + location.hash);
  return { w: innerWidth, h: innerHeight, login: pw || url };
})()"#;

#[derive(Default)]
struct Track {
    hash: u64,
    same_since: Option<Instant>,
    login_hits: u32,
    reloads: u32,
}

/// Alerta de uma tela, enviado à interface e ao celular.
#[derive(Serialize, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub key: String,
    /// Minutos com a imagem idêntica (0 = sem alerta).
    pub frozen_min: u32,
    /// A página está pedindo login.
    pub login: bool,
    /// Recargas automáticas feitas pelo vigia.
    pub reloads: u32,
}

impl Health {
    fn alert(&self) -> bool {
        self.frozen_min > 0 || self.login
    }
}

#[derive(Default)]
struct Shared {
    track: Mutex<HashMap<String, Track>>,
    health: Mutex<HashMap<String, Health>>,
}

fn shared() -> &'static Shared {
    static S: OnceLock<Shared> = OnceLock::new();
    S.get_or_init(Shared::default)
}

/// Alertas atuais (só telas com algum problema).
pub fn alerts() -> HashMap<String, Health> {
    shared().health.lock().unwrap().clone()
}

#[tauri::command]
pub fn get_health() -> Vec<Health> {
    alerts().into_values().collect()
}

fn emit(app: &AppHandle) {
    let _ = app.emit_to(EventTarget::webview("ui"), "health", get_health());
}

/// Atualiza o alerta de uma tela e avisa a interface se mudou.
fn publish(app: &AppHandle, key: &str) {
    let h = {
        let track = shared().track.lock().unwrap();
        let Some(t) = track.get(key) else { return };
        let opts = crate::options(app);
        let frozen = match (opts.freeze_minutes, t.same_since) {
            (m, Some(since)) if m > 0 => {
                let min = (since.elapsed().as_secs() / 60) as u32;
                if min >= m { min } else { 0 }
            }
            _ => 0,
        };
        Health { key: key.to_string(), frozen_min: frozen, login: t.login_hits >= 2, reloads: t.reloads }
    };
    let changed = {
        let mut health = shared().health.lock().unwrap();
        if h.alert() {
            health.insert(key.to_string(), h.clone()) != Some(h)
        } else {
            health.remove(key).is_some()
        }
    };
    if changed {
        emit(app);
    }
}

pub fn init(app: &AppHandle) {
    let a = app.clone();
    thread::spawn(move || loop {
        thread::sleep(EVERY);
        tick(&a);
    });
    let a = app.clone();
    thread::spawn(move || ram_guard(a));
}

// ---------------- Limite de RAM ----------------
//
// Páginas de jogo e players de vídeo que ficam horas abertos costumam acumular memória
// (vazamentos do próprio site). Recarregar a página devolve tudo. Quando o app passa do
// limite, as telas são recarregadas uma por vez (a mais antiga primeiro), com intervalo,
// até a RAM voltar a um nível seguro.

const RAM_EVERY: Duration = Duration::from_secs(20);
const RAM_COOLDOWN: Duration = Duration::from_secs(30 * 60);

fn loaded_at() -> &'static Mutex<HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

/// Chamado quando uma tela termina de carregar uma página.
pub fn mark_loaded(key: &str) {
    loaded_at().lock().unwrap().insert(key.to_string(), Instant::now());
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Recycle {
    ram_mb: f64,
    limit_mb: f64,
    /// Telas na fila para recarregar (0 = terminou).
    left: usize,
}

fn ram_guard(app: AppHandle) {
    let mut sys = sysinfo::System::new();
    let mut queue: Vec<String> = Vec::new();
    let mut cooldown_until: Option<Instant> = None;
    loop {
        thread::sleep(RAM_EVERY);
        let limit_gb = crate::options(&app).ram_limit_gb;
        if limit_gb == 0 {
            queue.clear();
            continue;
        }
        let limit_mb = limit_gb as f64 * 1024.0;
        let ram_mb = crate::measure(&mut sys).ram_mb;
        let running = crate::monitor::running_keys();
        queue.retain(|k| running.contains(k));
        if queue.is_empty() {
            if ram_mb < limit_mb || cooldown_until.is_some_and(|t| Instant::now() < t) {
                continue;
            }
            // Mais antigas primeiro: são as que mais acumularam.
            let loaded = loaded_at().lock().unwrap().clone();
            let mut keys = running;
            keys.sort_by_key(|k| loaded.get(k).copied().unwrap_or_else(Instant::now));
            queue = keys;
            queue.reverse(); // pop() tira do fim
            cooldown_until = Some(Instant::now() + RAM_COOLDOWN);
        } else if ram_mb < limit_mb * 0.7 {
            // Já voltou a um nível confortável: não precisa recarregar o resto.
            queue.clear();
            let _ = app.emit_to(EventTarget::webview("ui"), "ram-recycle", Recycle { ram_mb, limit_mb, left: 0 });
            continue;
        }
        if let Some(key) = queue.pop() {
            if let Some(wv) = app.get_webview(&crate::label(&key)) {
                let _ = wv.reload();
                mark_loaded(&key);
            }
            let _ = app.emit_to(EventTarget::webview("ui"), "ram-recycle", Recycle { ram_mb, limit_mb, left: queue.len() });
        }
    }
}

fn tick(app: &AppHandle) {
    let opts = crate::options(app);
    let keys = if opts.watch { crate::monitor::running_keys() } else { Vec::new() };
    // Esquece telas que pararam (ou tudo, se o vigia estiver desligado).
    shared().track.lock().unwrap().retain(|k, _| keys.contains(k));
    let removed = {
        let mut health = shared().health.lock().unwrap();
        let before = health.len();
        health.retain(|k, _| keys.contains(k));
        before != health.len()
    };
    if removed {
        emit(app);
    }
    for key in keys {
        if let Some(wv) = app.get_webview(&crate::label(&key)) {
            check(app.clone(), wv, key);
        }
    }
}

fn check(app: AppHandle, wv: Webview, key: String) {
    let wv2 = wv.clone();
    crate::eval_value(&wv, PROBE, move |v| {
        let Some(v) = v else { return };
        let login = v["login"].as_bool().unwrap_or(false);
        let (w, h) = (v["w"].as_f64().unwrap_or(0.0), v["h"].as_f64().unwrap_or(0.0));
        {
            let mut track = shared().track.lock().unwrap();
            let t = track.entry(key.clone()).or_default();
            t.login_hits = if login { t.login_hits + 1 } else { 0 };
        }
        publish(&app, &key);
        if crate::options(&app).freeze_minutes == 0 || w < 1.0 || h < 1.0 {
            return;
        }
        // Sem "clip"/"scale": no WebView2 visível, eles fazem o Chromium emular outro tamanho
        // de tela durante a captura, e a tela pisca em branco. A captura simples não mexe no layout.
        let params = r#"{"format":"jpeg","quality":20,"optimizeForSpeed":true}"#.to_string();
        let wv3 = wv2.clone();
        crate::cdp(&wv2, "Page.captureScreenshot", params, move |r| {
            let Some(data) = r.as_ref().and_then(|r| r["data"].as_str()) else { return };
            let mut hasher = DefaultHasher::new();
            data.hash(&mut hasher);
            frame(&app, &wv3, &key, hasher.finish());
        });
    });
}

fn frame(app: &AppHandle, wv: &Webview, key: &str, hash: u64) {
    let opts = crate::options(app);
    let reload = {
        let mut track = shared().track.lock().unwrap();
        let t = track.entry(key.to_string()).or_default();
        if t.hash != hash || t.same_since.is_none() {
            t.hash = hash;
            t.same_since = Some(Instant::now());
            false
        } else {
            let stuck = t.same_since.is_some_and(|s| s.elapsed() >= Duration::from_secs(opts.freeze_minutes as u64 * 60));
            // Uma tela pedindo login fica parada de propósito: recarregar não resolve.
            if stuck && opts.auto_reload && t.login_hits < 2 {
                t.reloads += 1;
                t.same_since = None;
                true
            } else {
                false
            }
        }
    };
    if reload {
        let _ = wv.reload();
        let _ = app.emit_to(EventTarget::webview("ui"), "health-reload", key);
    }
    publish(app, key);
}
