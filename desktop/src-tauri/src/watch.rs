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
    let app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(EVERY);
        tick(&app);
    });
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
