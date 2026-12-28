use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PlaybackState {
    Playing,
    Paused,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaMetadata {
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub artwork_url: Option<String>,
    pub duration_ms: Option<u64>,
    pub position_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaSession {
    pub source_app: String,
    pub state: PlaybackState,
    pub metadata: Option<MediaMetadata>,
}

/// Estado del volumen del dispositivo de salida predeterminado de Windows.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct VolumeState {
    pub level: f32,
    pub muted: bool,
}

/// Reproductor con una sesión GSMTC abierta, identificado por su AppUserModelId.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlayerInfo {
    pub id: String,
    pub name: String,
}

/// Payload completo del evento `media-update`. `selected: None` significa automático.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MediaUpdate {
    pub session: Option<MediaSession>,
    pub players: Vec<PlayerInfo>,
    pub selected: Option<PlayerInfo>,
}
