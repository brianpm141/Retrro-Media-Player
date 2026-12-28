#![cfg(target_os = "windows")]

use windows::Storage::Streams::DataReader;

use windows::Win32::Media::Audio::{
    eConsole, eRender, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};

use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;

use super::MediaAdapter;
use crate::core::media::{
    MediaMetadata, MediaSession, MediaUpdate, PlaybackState, PlayerInfo, VolumeState,
};
use std::sync::Mutex;

use windows::{
    core::Result as WinResult,
    Media::Control::{
        GlobalSystemMediaTransportControlsSession,
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    },
};

/// Ticks de 100 ns entre 1601-01-01 (época de Windows) y 1970-01-01 (época Unix).
const UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;

/// Estima la posición real de reproducción.
///
/// `timeline.Position()` es solo la última posición publicada por el reproductor,
/// válida en el instante `last_updated`. Mientras hay reproducción se avanza esa
/// posición según el tiempo transcurrido desde entonces y la velocidad de
/// reproducción, y se recorta al rango de la línea de tiempo.
fn estimate_position(
    start: i64,
    end: i64,
    reported: i64,
    last_updated: i64,
    now: i64,
    playing: bool,
    rate: f64,
) -> i64 {
    let mut position = reported;
    if playing && last_updated > UNIX_EPOCH_TICKS && now > last_updated {
        let rate = if rate.is_finite() && rate > 0.0 { rate } else { 1.0 };
        let elapsed = (now - last_updated) as f64 * rate;
        position = position.saturating_add(elapsed as i64);
    }
    if end > start {
        position.clamp(start, end)
    } else {
        position.max(start)
    }
}

/// Hora actual en ticks de 100 ns desde la época de Windows.
fn now_ticks() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| UNIX_EPOCH_TICKS + (d.as_nanos() / 100) as i64)
        .unwrap_or(UNIX_EPOCH_TICKS)
}

/// Único lugar donde se guarda el reproductor elegido. None = automático.
static SELECTED_PLAYER: Mutex<Option<String>> = Mutex::new(None);

pub fn selected_player() -> Option<String> {
    SELECTED_PLAYER.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn set_selected_player(id: Option<String>) {
    *SELECTED_PLAYER.lock().unwrap_or_else(|e| e.into_inner()) = id;
}

/// `true` solo si la sesión está reproduciendo; un error cuenta como `false`.
fn is_playing(session: &GlobalSystemMediaTransportControlsSession) -> bool {
    session
        .GetPlaybackInfo()
        .and_then(|info| info.PlaybackStatus())
        .map(|status| status == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false)
}

/// Sesión a controlar. Sin elección decide Windows. Con elección se usa solo esa
/// app: si está cerrada devuelve None en lugar de controlar otra.
fn session_for(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
    selected: Option<&str>,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    let Some(id) = selected else {
        return manager.GetCurrentSession().ok();
    };
    let mut first = None;
    for session in manager.GetSessions().ok()? {
        let same = session
            .SourceAppUserModelId()
            .map(|s| s.to_string() == id)
            .unwrap_or(false);
        if !same {
            continue;
        }
        if is_playing(&session) {
            return Some(session);
        }
        first.get_or_insert(session);
    }
    first
}

/// Nombre legible de un AppUserModelId para mostrar en la interfaz.
fn player_name(id: &str) -> String {
    let base = id.rsplit(['\\', '/']).next().unwrap_or(id);
    let base = base.split('!').next().unwrap_or(base);
    let lower = base.to_lowercase();
    for (needle, name) in [
        ("spotify", "Spotify"),
        ("msedge", "Edge"),
        ("microsoftedge", "Edge"),
        ("chrome", "Chrome"),
        ("firefox", "Firefox"),
        ("308046b0af4a39cb", "Firefox"),
        ("brave", "Brave"),
        ("opera", "Opera"),
        ("vlc", "VLC"),
        ("zunemusic", "Media Player"),
        ("zunevideo", "Movies & TV"),
    ] {
        if lower.contains(needle) {
            return name.to_string();
        }
    }
    let base = base.split('_').next().unwrap_or(base);
    let base = if base.to_lowercase().ends_with(".exe") {
        &base[..base.len() - 4]
    } else {
        base
    };
    let name = base.rsplit('.').next().unwrap_or(base).trim();
    if name.is_empty() {
        "Unknown player".to_string()
    } else {
        name.to_string()
    }
}

/// Reproductores con sesión abierta, sin ids repetidos y ordenados por nombre y
/// luego por id, para que la lista no salte entre eventos.
fn list_players(
    manager: &GlobalSystemMediaTransportControlsSessionManager,
) -> Vec<PlayerInfo> {
    let mut players: Vec<PlayerInfo> = Vec::new();
    let sessions = match manager.GetSessions() {
        Ok(s) => s,
        Err(_) => return players,
    };
    for session in sessions {
        let id = match session.SourceAppUserModelId() {
            Ok(h) => h.to_string(),
            Err(_) => continue,
        };
        if players.iter().any(|p| p.id == id) {
            continue;
        }
        players.push(PlayerInfo {
            id: id.clone(),
            name: player_name(&id),
        });
    }
    players.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    players
}

pub struct WindowsAdapter;

impl WindowsAdapter {
    fn get_manager() -> WinResult<GlobalSystemMediaTransportControlsSessionManager> {
        GlobalSystemMediaTransportControlsSessionManager::RequestAsync()?.get()
    }

    /// Lee la línea de tiempo de la sesión y devuelve (start, end, position) en
    /// ticks de 100 ns, con la posición ya estimada al instante actual.
    fn read_timeline(
        session: &GlobalSystemMediaTransportControlsSession,
    ) -> Result<(i64, i64, i64), String> {
        let timeline = session
            .GetTimelineProperties()
            .map_err(|e| format!("Timeline error: {:?}", e))?;

        let start = timeline
            .StartTime()
            .map_err(|e| format!("{:?}", e))?
            .Duration;
        let end = timeline
            .EndTime()
            .map_err(|e| format!("{:?}", e))?
            .Duration;
        let reported = timeline
            .Position()
            .map_err(|e| format!("{:?}", e))?
            .Duration;
        let last_updated = timeline
            .LastUpdatedTime()
            .map(|t| t.UniversalTime)
            .unwrap_or(0);

        let playback_info = session
            .GetPlaybackInfo()
            .map_err(|e| format!("Playback info error: {:?}", e))?;

        let playing = matches!(
            playback_info.PlaybackStatus(),
            Ok(GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        );
        let rate = playback_info
            .PlaybackRate()
            .and_then(|r| r.Value())
            .unwrap_or(1.0);

        let position =
            estimate_position(start, end, reported, last_updated, now_ticks(), playing, rate);

        Ok((start, end, position))
    }
}

impl WindowsAdapter {
    /// Convierte una sesión GSMTC en la estructura que consume la interfaz.
    fn session_to_media(
        session: &GlobalSystemMediaTransportControlsSession,
    ) -> Result<MediaSession, String> {
        let source_app = session
            .SourceAppUserModelId()
            .map_err(|e| format!("App id error: {:?}", e))?
            .to_string();

        // Playback state
        let playback_info = session
            .GetPlaybackInfo()
            .map_err(|e| format!("Playback info error: {:?}", e))?;

        let status = playback_info
            .PlaybackStatus()
            .map_err(|e| format!("Playback status error: {:?}", e))?;

        let state = match status {
            GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => {
                PlaybackState::Playing
            }
            GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused => {
                PlaybackState::Paused
            }
            _ => PlaybackState::Stopped,
        };

        // ===== METADATA =====
        let props = session
            .TryGetMediaPropertiesAsync()
            .map_err(|e| format!("Media props async error: {:?}", e))?
            .get()
            .map_err(|e| format!("Media props get error: {:?}", e))?;

        // ===== ARTWORK =====
        let artwork_url = None;

        let title = props
            .Title()
            .map_err(|e| format!("Title error: {:?}", e))?
            .to_string();

        let artist = props
            .Artist()
            .map_err(|e| format!("Artist error: {:?}", e))?
            .to_string();

        let album = match props.AlbumTitle() {
            Ok(a) => Some(a.to_string()),
            Err(_) => None,
        };

        let (start, end, position) = Self::read_timeline(&session)?;

        let duration = if end > start { end - start } else { 0 };

        let metadata = MediaMetadata {
            title,
            artist,
            album,
            artwork_url,
            duration_ms: Some(duration as u64 / 10_000),
            position_ms: Some((position - start).max(0) as u64 / 10_000),
        };

        Ok(MediaSession {
            source_app,
            state,
            metadata: Some(metadata),
        })
    }

    /// Todo lo que la interfaz necesita de un ciclo: sesión controlada, lista de
    /// reproductores abiertos y elección actual. La elección se lee una sola vez.
    pub fn read_media(&self) -> Result<MediaUpdate, String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let selected = selected_player();
        let players = list_players(&manager);
        let selected_info = selected.as_ref().map(|id| PlayerInfo {
            id: id.clone(),
            name: player_name(id),
        });
        let session = session_for(&manager, selected.as_deref())
            .as_ref()
            .and_then(|s| Self::session_to_media(s).ok());

        Ok(MediaUpdate {
            session,
            players,
            selected: selected_info,
        })
    }

    /// Actualización para cuando el gestor no se puede leer: jugadores vacíos y
    /// la elección actual.
    pub fn update_for_error() -> MediaUpdate {
        MediaUpdate {
            session: None,
            players: Vec::new(),
            selected: selected_player().map(|id| PlayerInfo {
                name: player_name(&id),
                id,
            }),
        }
    }
}

impl MediaAdapter for WindowsAdapter {
    fn get_current_session(&self) -> Result<Option<MediaSession>, String> {
        Ok(self.read_media()?.session)
    }
}

impl WindowsAdapter {
    pub fn get_artwork(&self) -> Result<Option<String>, String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let session = match session_for(&manager, selected_player().as_deref()) {
            Some(s) => s,
            None => return Ok(None),
        };

        let props = session
            .TryGetMediaPropertiesAsync()
            .map_err(|e| format!("Media props async error: {:?}", e))?
            .get()
            .map_err(|e| format!("Media props get error: {:?}", e))?;

        let thumb_ref = match props.Thumbnail() {
            Ok(t) => t,
            Err(_) => return Ok(None),
        };

        let stream = thumb_ref
            .OpenReadAsync()
            .map_err(|e| format!("OpenReadAsync error: {:?}", e))?
            .get()
            .map_err(|e| format!("Stream get error: {:?}", e))?;

        let size = stream.Size().map_err(|e| format!("Size error: {:?}", e))?;

        if size == 0 {
            return Ok(None);
        }

        let reader =
            DataReader::CreateDataReader(&stream).map_err(|e| format!("Reader error: {:?}", e))?;

        reader
            .LoadAsync(size as u32)
            .map_err(|e| format!("LoadAsync error: {:?}", e))?
            .get()
            .map_err(|e| format!("Load get error: {:?}", e))?;

        let mut buffer = vec![0u8; size as usize];
        reader
            .ReadBytes(&mut buffer)
            .map_err(|e| format!("ReadBytes error: {:?}", e))?;

        let encoded = BASE64.encode(buffer);

        Ok(Some(format!("data:image/png;base64,{}", encoded)))
    }
}

impl WindowsAdapter {
    pub fn play(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;
        if let Some(session) = session_for(&manager, selected_player().as_deref()) {
            let _ = session
                .TryPlayAsync()
                .map_err(|e| format!("TryPlayAsync error: {:?}", e))?
                .get();
        }
        Ok(())
    }

    pub fn pause(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;
        if let Some(session) = session_for(&manager, selected_player().as_deref()) {
            let _ = session
                .TryPauseAsync()
                .map_err(|e| format!("TryPauseAsync error: {:?}", e))?
                .get();
        }
        Ok(())
    }

    /// Alterna entre reproducir y pausar según el estado real del reproductor.
    pub fn toggle_play_pause(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;
        if let Some(session) = session_for(&manager, selected_player().as_deref()) {
            let _ = session
                .TryTogglePlayPauseAsync()
                .map_err(|e| format!("TryTogglePlayPauseAsync error: {:?}", e))?
                .get();
        }
        Ok(())
    }

    /// Stop: pausa, espera el resultado y mueve la posición al inicio. Si la app
    /// no permite buscar posición, queda en pausa: no es un error. No se usa
    /// TryStopAsync porque su soporte depende de cada reproductor.
    pub fn stop(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let session = match session_for(&manager, selected_player().as_deref()) {
            Some(s) => s,
            None => return Ok(()),
        };

        if let Ok(async_op) = session.TryPauseAsync() {
            let _ = async_op.get();
        }

        let (start, _end, _position) = match Self::read_timeline(&session) {
            Ok(t) => t,
            Err(_) => return Ok(()),
        };

        if let Ok(async_op) = session.TryChangePlaybackPositionAsync(start) {
            let _ = async_op.get();
        }

        Ok(())
    }

    pub fn previous(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;
        if let Some(session) = session_for(&manager, selected_player().as_deref()) {
            let _ = session
                .TrySkipPreviousAsync()
                .map_err(|e| format!("TrySkipPrevious error: {:?}", e))?
                .get();
        }
        Ok(())
    }

    pub fn next(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;
        if let Some(session) = session_for(&manager, selected_player().as_deref()) {
            let _ = session
                .TrySkipNextAsync()
                .map_err(|e| format!("TrySkipNext error: {:?}", e))?
                .get();
        }
        Ok(())
    }

    pub fn seek_to(&self, position_ms: u64) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let session = match session_for(&manager, selected_player().as_deref()) {
            Some(s) => s,
            None => return Ok(()),
        };

        let timeline = match session.GetTimelineProperties() {
            Ok(t) => t,
            Err(_) => return Ok(()),
        };

        let start = match timeline.StartTime() {
            Ok(s) => s.Duration,
            Err(_) => 0,
        };

        let end = match timeline.EndTime() {
            Ok(e) => e.Duration,
            Err(_) => return Ok(()),
        };

        let target_seconds = position_ms / 1000;
        let target_ticks = (target_seconds as i64) * 10_000_000;

        let mut new_position = start + target_ticks;

        let margin = 10_000_000;
        if end > start + (margin * 2) {
            if new_position > end - margin {
                new_position = end - margin;
            } else if new_position < start + margin {
                new_position = start + margin;
            }
        } else {
            if new_position > end {
                new_position = end;
            }
            if new_position < start {
                new_position = start;
            }
        }

        let _ = session.TryChangePlaybackPositionAsync(new_position);

        Ok(())
    }

    pub fn rewind(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let session = match session_for(&manager, selected_player().as_deref()) {
            Some(s) => s,
            None => return Ok(()),
        };

        let (start, _end, position) = match Self::read_timeline(&session) {
            Ok(t) => t,
            Err(_) => return Ok(()),
        };

        let ten_seconds_ticks: i64 = 100_000_000;

        let new_position = (position - ten_seconds_ticks).max(start);

        if let Ok(async_op) = session.TryChangePlaybackPositionAsync(new_position) {
            let _ = async_op.get();
        }

        Ok(())
    }

    pub fn fast_forward(&self) -> Result<(), String> {
        let manager = Self::get_manager().map_err(|e| format!("Manager error: {:?}", e))?;

        let session = match session_for(&manager, selected_player().as_deref()) {
            Some(s) => s,
            None => return Ok(()),
        };

        let (_start, end, position) = match Self::read_timeline(&session) {
            Ok(t) => t,
            Err(_) => return Ok(()),
        };

        let ten_seconds_ticks: i64 = 100_000_000;

        let new_position = (position + ten_seconds_ticks).min(end);

        if let Ok(async_op) = session.TryChangePlaybackPositionAsync(new_position) {
            let _ = async_op.get();
        }

        Ok(())
    }
}

impl WindowsAdapter {
    fn get_audio_endpoint() -> Result<IAudioEndpointVolume, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("Error enumerador COM: {:?}", e))?;

            let device: IMMDevice = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("Error obteniendo dispositivo: {:?}", e))?;

            let endpoint_volume: IAudioEndpointVolume = device
                .Activate(CLSCTX_INPROC_SERVER, None)
                .map_err(|e| format!("Error activando volumen: {:?}", e))?;

            Ok(endpoint_volume)
        }
    }

    pub fn set_volume(&self, level: f32) -> Result<(), String> {
        let endpoint = Self::get_audio_endpoint()?;
        let safe_level = level.clamp(0.0, 1.0);

        unsafe {
            endpoint
                .SetMasterVolumeLevelScalar(safe_level, std::ptr::null())
                .map_err(|e| format!("Error fijando volumen: {:?}", e))?;

            // Mover el control del widget siempre debe sonar, aunque el sistema
            // estuviera silenciado.
            if safe_level > 0.0 {
                endpoint
                    .SetMute(false, std::ptr::null())
                    .map_err(|e| format!("Error quitando silencio: {:?}", e))?;
            }
        }
        Ok(())
    }

    /// Lee nivel y silencio del dispositivo predeterminado con un solo endpoint.
    pub fn get_volume_state(&self) -> Result<VolumeState, String> {
        let endpoint = Self::get_audio_endpoint()?;
        unsafe {
            let level = endpoint
                .GetMasterVolumeLevelScalar()
                .map_err(|e| format!("Error leyendo volumen: {:?}", e))?;

            let muted = endpoint
                .GetMute()
                .map_err(|e| format!("Error leyendo silencio: {:?}", e))?
                .as_bool();

            Ok(VolumeState { level, muted })
        }
    }

    pub fn set_mute(&self, muted: bool) -> Result<(), String> {
        let endpoint = Self::get_audio_endpoint()?;
        unsafe {
            endpoint
                .SetMute(muted, std::ptr::null())
                .map_err(|e| format!("Error fijando silencio: {:?}", e))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICKS_PER_SEC: i64 = 10_000_000;
    const THREE_MIN: i64 = 180 * TICKS_PER_SEC;

    /// Instante de referencia posterior a la época de Windows, como los que
    /// devolvía `LastUpdatedTime()` en una sesión real.
    fn base() -> i64 {
        UNIX_EPOCH_TICKS + 1_000 * TICKS_PER_SEC
    }

    #[test]
    fn reproduciendo_avanza_desde_la_ultima_actualizacion() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, b, b + 5 * TICKS_PER_SEC, true, 1.0);
        assert_eq!(p, 55 * TICKS_PER_SEC);
    }

    #[test]
    fn en_pausa_conserva_la_posicion_publicada() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, b, b + 5 * TICKS_PER_SEC, false, 1.0);
        assert_eq!(p, 50 * TICKS_PER_SEC);
    }

    #[test]
    fn last_updated_en_cero_se_ignora() {
        // Apps que no rellenan LastUpdatedTime: no se avanza nada.
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, 0, b, true, 1.0);
        assert_eq!(p, 50 * TICKS_PER_SEC);
    }

    #[test]
    fn now_anterior_a_last_updated_no_retrocede() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, b, b - 3 * TICKS_PER_SEC, true, 1.0);
        assert_eq!(p, 50 * TICKS_PER_SEC);
    }

    #[test]
    fn limita_en_end() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 178 * TICKS_PER_SEC, b, b + 10 * TICKS_PER_SEC, true, 1.0);
        assert_eq!(p, THREE_MIN);
    }

    #[test]
    fn velocidad_duplica_el_tiempo_transcurrido() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, b, b + 5 * TICKS_PER_SEC, true, 2.0);
        assert_eq!(p, 60 * TICKS_PER_SEC);
    }

    #[test]
    fn velocidad_cero_se_trata_como_una() {
        let b = base();
        let p = estimate_position(0, THREE_MIN, 50 * TICKS_PER_SEC, b, b + 5 * TICKS_PER_SEC, true, 0.0);
        assert_eq!(p, 55 * TICKS_PER_SEC);
    }

    #[test]
    fn end_igual_a_start_no_invierte_el_plano() {
        // Línea de tiempo vacía: el resultado nunca baja de start.
        let b = base();
        let p = estimate_position(10 * TICKS_PER_SEC, 10 * TICKS_PER_SEC, 0, 0, b, true, 1.0);
        assert_eq!(p, 10 * TICKS_PER_SEC);
    }

    #[test]
    fn nombres_de_reproductor_legibles() {
        assert_eq!(player_name("Spotify.exe"), "Spotify");
        assert_eq!(
            player_name("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"),
            "Spotify"
        );
        assert_eq!(player_name("MSEdge"), "Edge");
        assert_eq!(player_name("308046B0AF4A39CB"), "Firefox");
        assert_eq!(
            player_name("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic"),
            "Media Player"
        );
        assert_eq!(player_name("C:\\Apps\\foobar2000.exe"), "foobar2000");
        assert_eq!(player_name("Vendor.CoolApp_abc123!App"), "CoolApp");
        assert_eq!(player_name(""), "Unknown player");
    }
}
