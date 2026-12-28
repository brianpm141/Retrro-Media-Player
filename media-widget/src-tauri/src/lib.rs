mod adapters;
mod core;

use adapters::windows::{set_selected_player, WindowsAdapter};
use adapters::MediaAdapter;
use core::media::{MediaSession, VolumeState};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

#[tauri::command]
async fn get_media_state() -> Result<Option<MediaSession>, String> {
    let adapter = WindowsAdapter;
    adapter.get_current_session()
}

#[tauri::command]
async fn get_artwork_only() -> Result<Option<String>, String> {
    let handle = std::thread::spawn(|| {
        let adapter = WindowsAdapter;
        adapter.get_artwork()
    });

    match handle.join() {
        Ok(result) => result,
        Err(_) => Ok(None),
    }
}

#[tauri::command]
async fn play_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.play()
}

#[tauri::command]
async fn pause_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.pause()
}

#[tauri::command]
async fn stop_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.stop()
}

#[tauri::command]
async fn previous_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.previous()
}

#[tauri::command]
async fn rewind_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.rewind()
}

#[tauri::command]
async fn fast_forward_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.fast_forward()
}

#[tauri::command]
async fn next_media() -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.next()
}

#[tauri::command]
async fn seek_media(position_ms: u64) -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.seek_to(position_ms)
}

#[tauri::command]
async fn set_volume(level: f32) -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.set_volume(level)
}

#[tauri::command]
async fn get_volume_state() -> Result<VolumeState, String> {
    let adapter = WindowsAdapter;
    adapter.get_volume_state()
}

#[tauri::command]
async fn set_mute(muted: bool) -> Result<(), String> {
    let adapter = WindowsAdapter;
    adapter.set_mute(muted)
}

/// Elige el reproductor a controlar; None vuelve a comportamiento automático.
#[tauri::command]
async fn set_player(id: Option<String>) {
    set_selected_player(id);
}

const TRAY_ID: &str = "main";

/// `true` si cerrar la ventana la oculta en la bandeja. La interfaz guarda la
/// preferencia y la envía al cargar.
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
}

/// Cierra la aplicación de verdad, aunque la X esté configurada para ocultarla.
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Ejecuta un comando de medios fuera del hilo principal: las llamadas a Windows
/// esperan la respuesta del reproductor y bloquearían la ventana.
fn run_media_command(command: fn(&WindowsAdapter) -> Result<(), String>) {
    std::thread::spawn(move || {
        if let Err(err) = command(&WindowsAdapter) {
            eprintln!("[tray] {err}");
        }
    });
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let play_pause = MenuItem::with_id(app, "play-pause", "Play/Pause", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Next", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &PredefinedMenuItem::separator(app)?,
            &play_pause,
            &next,
            &PredefinedMenuItem::separator(app)?,
            &exit,
        ],
    )?;

    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Retro Media Player")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "play-pause" => run_media_command(WindowsAdapter::toggle_play_pause),
            "next" => run_media_command(WindowsAdapter::next),
            "exit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    // El modo dev usa su propio identificador: así se puede abrir aunque la versión
    // instalada ya esté en ejecución, y no comparte sus preferencias.
    if cfg!(debug_assertions) {
        context.config_mut().identifier.push_str(".dev");
    }

    tauri::Builder::default()
        // Debe ser el primer plugin: abrir la app otra vez muestra la ventana que
        // ya existe y termina el segundo proceso.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Sin icono en la bandeja no habría forma visible de recuperarla.
                if CLOSE_TO_TRAY.load(Ordering::Relaxed)
                    && window.app_handle().tray_by_id(TRAY_ID).is_some()
                    && window.hide().is_ok()
                {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            // Un fallo de la bandeja no impide usar el widget.
            if let Err(err) = build_tray(app.handle()) {
                eprintln!("[tray] No se pudo crear el icono: {err}");
            }

            let app_handle = app.handle().clone();

            std::thread::spawn(move || {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }

                let adapter = WindowsAdapter;

                // Una lectura vacía puede ser la transición entre canciones: se
                // tolera una y se emite `session: None` desde la segunda consecutiva.
                let mut misses: u32 = 0;

                loop {
                    let update = match adapter.read_media() {
                        Ok(update) => {
                            if update.session.is_some() {
                                misses = 0;
                                Some(update)
                            } else {
                                misses += 1;
                                if misses >= 2 { Some(update) } else { None }
                            }
                        }
                        Err(_) => {
                            misses += 1;
                            if misses >= 2 {
                                Some(WindowsAdapter::update_for_error())
                            } else {
                                None
                            }
                        }
                    };
                    if let Some(update) = update {
                        let _ = app_handle.emit("media-update", &update);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
            });

            // Segundo hilo: vigila el volumen y silencio del sistema. Se mantiene
            // separado del sondeo de medios. get_volume_state pide el dispositivo
            // predeterminado en cada lectura, así sigue funcionando al cambiar de
            // bocinas a auriculares. Un fallo de audio (p. ej. sin dispositivo) se
            // ignora y se reintenta: el perfil release usa panic = "abort".
            let volume_handle = app.handle().clone();
            std::thread::spawn(move || {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }

                let adapter = WindowsAdapter;
                let mut last_emitted: Option<VolumeState> = None;

                loop {
                    if let Ok(current) = adapter.get_volume_state() {
                        let changed = match last_emitted {
                            None => true,
                            Some(prev) => {
                                prev.muted != current.muted
                                    || (prev.level - current.level).abs() > 0.001
                            }
                        };
                        if changed && volume_handle.emit("volume-update", &current).is_ok() {
                            last_emitted = Some(current);
                        }
                    }
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_media_state,
            get_artwork_only,
            seek_media,
            play_media,
            pause_media,
            stop_media,
            previous_media,
            rewind_media,
            fast_forward_media,
            next_media,
            set_volume,
            get_volume_state,
            set_mute,
            set_player,
            set_close_to_tray,
            quit_app
        ])
        .run(context)
        .expect("error while running tauri application");
}
