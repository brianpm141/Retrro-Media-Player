mod adapters;
mod core;

use adapters::windows::{set_selected_player, WindowsAdapter};
use adapters::MediaAdapter;
use core::media::{MediaSession, VolumeState};
use tauri::Emitter;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .setup(|app| {
            let app_handle = app.handle().clone();

            use tauri_plugin_autostart::ManagerExt;
            let _ = app.autolaunch().enable();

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
            set_player
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
