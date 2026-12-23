import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import defaultArtwork from "./assets/default.png";

// Espejo en TypeScript de las estructuras que envía src-tauri/src/core/media.rs.
interface PlayerInfo {
  id: string;
  name: string;
}

interface MediaMetadata {
  title: string;
  artist: string;
  album: string | null;
  artwork_url: string | null;
  duration_ms: number | null;
  position_ms: number | null;
}

interface MediaSession {
  source_app: string;
  state: string;
  metadata: MediaMetadata | null;
}

interface MediaUpdate {
  session: MediaSession | null;
  players: PlayerInfo[];
  selected: PlayerInfo | null;
}

// Los siete botones de transporte se desactivan cuando no hay reproductor.
// El de silencio queda fuera a propósito: el volumen del sistema siempre manda.
const TRANSPORT_ARIA_LABELS = [
  "Play",
  "Pause",
  "Stop",
  "Skip Back",
  "Rewind",
  "Fast Forward",
  "Skip Fwd",
];

function setTransportDisabled(disabled: boolean) {
  for (const label of TRANSPORT_ARIA_LABELS) {
    const btn = document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
  }
}

// Estado sin reproductor abierto: se aplica al arrancar y cuando Rust informa
// session null (por ejemplo, al cerrar Spotify).
function showNoPlayback() {
  isPlaying = false;
  durationMs = 0;
  playbackOffset = 0;
  lastTrackKey = null;
  artworkAttempt++; // cancela las lecturas de portada en curso

  const img = document.getElementById("track-image") as HTMLImageElement | null;
  if (img) {
    img.src = defaultArtwork;
    img.classList.add("is-default");
  }

  const showEl = document.getElementById("meta-show");
  const authorEl = document.getElementById("meta-author");
  const albumEl = document.getElementById("meta-album");
  if (showEl) showEl.textContent = "No playback";
  if (authorEl) authorEl.textContent = "";
  if (albumEl) albumEl.textContent = "";

  // Volumen y silencio no se tocan: hablan con el sistema, no con el reproductor.
  setTransportDisabled(true);
}

let lastTrackKey: string | null = null;
let isPlaying = false;
let durationMs = 0;
let playbackStartTime = 0; 
let playbackOffset = 0; 

let isCommandPending = false;
let isDraggingVolume = false;
let isMuted = false;

// Sincronización de volumen: los eventos volume-update se ignoran durante el
// arrastre y hasta 300 ms después de soltar; luego se pide el estado real una vez.
let volumeEventsSuppressedUntil = 0;
let volumeInvokeInFlight = false;
let pendingVolumeLevel: number | null = null;
let volumeResyncTimer: number | null = null;

window.addEventListener("DOMContentLoaded", async () => {
  const win = await getCurrentWindow();

  const minimizeBtn = document.getElementById("minimize");
  const closeBtn = document.getElementById("close");
  const playBtn = document.querySelector('button[aria-label="Play"]') as HTMLElement | null;
  const pauseBtn = document.querySelector('button[aria-label="Pause"]') as HTMLElement | null;
  const stopBtn = document.querySelector('button[aria-label="Stop"]') as HTMLElement | null;
  const prevBtn = document.querySelector('button[aria-label="Skip Back"]') as HTMLElement | null;
  const rewindBtn = document.querySelector('button[aria-label="Rewind"]') as HTMLElement | null;
  const fastForwardBtn = document.querySelector('button[aria-label="Fast Forward"]') as HTMLElement | null;
  const nextBtn = document.querySelector('button[aria-label="Skip Fwd"]') as HTMLElement | null;
  
  const volContainer = document.querySelector(".volume-wedge-container") as HTMLElement | null;
  const volFill = document.querySelector(".volume-wedge-fill") as HTMLElement | null;
  const volHandle = document.querySelector(".volume-handle") as HTMLElement | null;
  const muteBtn = document.getElementById("mute-btn");
  const volLabel = document.getElementById("vol-label");
  const speakerIcon = document.getElementById("speaker-icon");

    const applyVolumeState = (state: { level: number; muted: boolean }) => {
        isMuted = state.muted;
        const p = Math.max(0, Math.min(1, state.level));

        if (state.muted) {
            if (volFill) volFill.style.width = "0%";
            if (volHandle) volHandle.style.left = "0px";
            if (volLabel) {
                volLabel.textContent = "MUTE";
                volLabel.style.color = "#ff5555";
            }
            if (speakerIcon) speakerIcon.style.opacity = "0.3";
            return;
        }

        if (volFill) volFill.style.width = `${p * 100}%`;
        if (volHandle) volHandle.style.left = `${p * 100}%`;
        if (volLabel) {
            volLabel.textContent = `${Math.round(p * 100)}%`;
            volLabel.style.color = "";
        }
        if (speakerIcon) {
            speakerIcon.style.opacity = (p === 0) ? "0.3" : "1";
        }
    };

    // Envía un solo set_volume a la vez: los comandos son asíncronos y podrían
    // terminar en desorden. Si llegan más movimientos con uno pendiente, se guarda
    // solo el último nivel y se envía al terminar.
    const sendVolume = (level: number) => {
        pendingVolumeLevel = level;
        if (volumeInvokeInFlight) return;
        volumeInvokeInFlight = true;

        const pump = () => {
            const next = pendingVolumeLevel;
            pendingVolumeLevel = null;
            if (next === null) {
                volumeInvokeInFlight = false;
                return;
            }
            invoke('set_volume', { level: next })
                .catch(err => console.error("[TS] Error volumen:", err))
                .finally(() => {
                    if (pendingVolumeLevel === null) volumeInvokeInFlight = false;
                    else pump();
                });
        };
        pump();
    };

    if (volContainer) {
        const handleVolChange = (e: MouseEvent) => {
            const rect = volContainer.getBoundingClientRect();
            const clickX = Math.max(0, e.clientX - rect.left);
            const percent = Math.min(1, clickX / rect.width);

            // Mover el control del widget siempre se escucha: Rust quita el silencio.
            applyVolumeState({ level: percent, muted: false });
            sendVolume(percent);
        };

        volContainer.addEventListener('mousedown', (e) => {
            // Un arrastre nuevo cancela la relectura pendiente del anterior.
            if (volumeResyncTimer !== null) {
                clearTimeout(volumeResyncTimer);
                volumeResyncTimer = null;
            }
            isDraggingVolume = true;
            handleVolChange(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isDraggingVolume) handleVolChange(e);
        });

        window.addEventListener('mouseup', () => {
            if (!isDraggingVolume) return;
            isDraggingVolume = false;
            volumeEventsSuppressedUntil = Date.now() + 300;
            // Pasados 300 ms, se pide el estado real por si se ignoró un cambio externo.
            // Si para entonces hay otro arrastre en curso, la relectura se descarta.
            volumeResyncTimer = window.setTimeout(async () => {
                volumeResyncTimer = null;
                if (isDraggingVolume) return;
                try {
                    const state = await invoke('get_volume_state') as { level: number; muted: boolean };
                    if (isDraggingVolume) return; // otro arrastre empezó mientras se leía
                    applyVolumeState(state);
                } catch (err) {
                    console.error("[TS] Error releyendo volumen:", err);
                }
            }, 300);
        });
    }

    if (muteBtn) {
        muteBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            try {
                // Invierte el silencio real de Windows; el nivel anterior lo
                // conserva el sistema, así que no hay que guardarlo aquí.
                await invoke('set_mute', { muted: !isMuted });
            } catch (err) {
                console.error("[TS] Error en Mute:", err);
            }
        });
    } else {
        console.error("[TS] ERROR: No se encontró el botón mute-btn en el DOM al cargar la app.");
    }

    // El listener se registra antes de pedir el estado inicial para no perder cambios.
    try {
        await listen("volume-update", (event: any) => {
            if (isDraggingVolume) return;
            if (Date.now() < volumeEventsSuppressedUntil) return;
            applyVolumeState(event.payload);
        });
    } catch (err) {
        console.error("[TS] Error al iniciar el listener de volumen:", err);
    }

    invoke('get_volume_state')
        .then((state: any) => applyVolumeState(state))
        .catch(err => console.error("[TS] Error leyendo vol inicial:", err));

  minimizeBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    await win.minimize();
  });

  closeBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    await win.close();
  });

    listen<MediaUpdate>("media-update", (event) => {
        handleMediaUpdate(event.payload.session);
    }).catch(err => console.error("[TS] Error al iniciar el listener:", err)); 

    // El HTML apunta a /src/assets/default.png, ruta que no existe en la versión
    // compilada (Vite agrega hash al nombre). Se fija desde el módulo importado.
    const artworkImg = document.getElementById("track-image") as HTMLImageElement | null;
    if (artworkImg) artworkImg.src = defaultArtwork;

    requestAnimationFrame(animateSeek);

    if (playBtn) {
            playBtn.addEventListener('click', (e) => {
                e.preventDefault(); 
                if (isCommandPending) return;
                isCommandPending = true;
                if (!isPlaying) {
                    isPlaying = true; 
                    playbackStartTime = Date.now(); 
                }

                invoke('play_media').catch(err => console.error("[TS ERROR] Fallo IPC:", err));
                
                setTimeout(() => { isCommandPending = false; }, 500); 
            });
        }

    if (pauseBtn) {
        pauseBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;
            if (isPlaying) {
                isPlaying = false;
                playbackOffset += (Date.now() - playbackStartTime);
            }

            invoke('pause_media').catch(err => console.error("[TS ERROR] Fallo IPC:", err));
            setTimeout(() => { isCommandPending = false; }, 500); 

        });
    }

    if (stopBtn) {
        stopBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;
            if (isPlaying) {
                isPlaying = false;
                playbackOffset += (Date.now() - playbackStartTime);
            }

            invoke('pause_media').catch(err => console.error("[TS ERROR] Fallo IPC:", err));
            setTimeout(() => { isCommandPending = false; }, 500); 

        });
    }

    if (prevBtn) {
        prevBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;

            invoke('previous_media').catch(err => console.error("[TS ERROR] Fallo IPC (Previous):", err));
            setTimeout(() => { isCommandPending = false; }, 500); 

        });
    }

    if (rewindBtn) {
        rewindBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;

            invoke('rewind_media').catch(err => console.error("[TS ERROR] Fallo IPC (Rewind):", err));
            setTimeout(() => { isCommandPending = false; }, 500); 
        });
    }

    if (fastForwardBtn) {
        fastForwardBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;

            invoke('fast_forward_media').catch(err => console.error("[TS ERROR] Fallo IPC (Fast Forward):", err));
            setTimeout(() => { isCommandPending = false; }, 500); 
        });
    }

    if (nextBtn) {
        nextBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (isCommandPending) return;
            isCommandPending = true;

            invoke('next_media').catch(err => console.error("[TS ERROR] Fallo IPC (Next):", err));
            setTimeout(() => { isCommandPending = false; }, 500); 
        });
    }


    const seekTrack = document.querySelector(".seek-track") as HTMLElement | null;
    let seekTimeout: number | null = null; 

    if (seekTrack) {
        seekTrack.addEventListener('click', (e) => {
            if (durationMs <= 0) return;

            const rect = seekTrack.getBoundingClientRect();
            const clickX = Math.max(0, e.clientX - rect.left); 
            const percent = Math.min(1, clickX / rect.width);
            const newPositionMs = Math.floor(percent * durationMs);

            playbackOffset = newPositionMs;
            playbackStartTime = Date.now();

            if (seekTimeout) clearTimeout(seekTimeout);

            isCommandPending = true;

            seekTimeout = window.setTimeout(() => {
                invoke('seek_media', { positionMs: newPositionMs })
                    .then(() => {
                    setTimeout(() => { isCommandPending = false; }, 500); 
                    })
                    .catch(err => {
                        console.error("[TS ERROR] Fallo IPC (Seek):", err);
                        isCommandPending = false; 
                    });
            }, 300);
        });
    }
});

async function handleMediaUpdate(state: MediaSession | null) {
  if (isCommandPending) return;

  try {
    if (!state || !state.metadata) {
      showNoPlayback();
      return;
    }

    // Puede volver la misma canción de antes (se reabrió el reproductor): los
    // botones se activan y los campos se repintan en cada sesión válida.
    setTransportDisabled(false);

    const metadata = state.metadata;
    const wasPlaying = isPlaying;

    isPlaying = state.state === "Playing";

    // La duración puede llegar como 0 al cambiar de título y completarse después,
    // así que se relee en cada actualización, no solo al cambiar la canción.
    durationMs = metadata.duration_ms || 0;

    // source_app forma parte de la clave: cambiar de reproductor renueva la
    // portada aunque sea la misma canción.
    const trackKey = `${state.source_app}|${metadata.title ?? ""}|${metadata.artist ?? ""}|${metadata.album ?? ""}`;
    const trackChanged = trackKey !== lastTrackKey;

    let expectedPosition = playbackOffset;
    if (wasPlaying) {
      expectedPosition += (Date.now() - playbackStartTime);
    }

    const currentRealPosition = metadata.position_ms || 0;
    const diff = Math.abs(currentRealPosition - expectedPosition);

    // El dato de Rust ya es la posición estimada al instante actual, así que una
    // diferencia pequeña es ruido: solo se resincroniza al cambiar de canción, de
    // estado de reproducción o cuando la desviación supera los 500 ms.
    if (diff > 500 || isPlaying !== wasPlaying || trackChanged) {
      playbackOffset = currentRealPosition;
      playbackStartTime = Date.now();
    }

    if (trackChanged) {
      lastTrackKey = trackKey;
      // No se espera a los reintentos: handleMediaUpdate debe seguir pintando.
      void refreshArtwork(trackKey);
    }

    const showEl = document.getElementById("meta-show");
    const authorEl = document.getElementById("meta-author");
    const albumEl = document.getElementById("meta-album");

    if (showEl && showEl.textContent !== metadata.title) {
      showEl.textContent = metadata.title || "";
    }

    if (authorEl && authorEl.textContent !== metadata.artist) {
      authorEl.textContent = metadata.artist || "";
    }

    // Rust ya envía el álbum; si la canción nueva no lo informa, se vacía.
    if (albumEl && albumEl.textContent !== (metadata.album || "")) {
      albumEl.textContent = metadata.album || "";
    }
  } catch (err) {
    console.error("Update error:", err);
  }
}

function animateSeek() {
  const track = document.querySelector(".seek-track") as HTMLElement | null;
  const thumb = document.querySelector(".seek-thumb") as HTMLElement | null;
  const fill = document.querySelector(".seek-fill") as HTMLElement | null;

  if (track && thumb && fill) {
    if (durationMs > 0) {
      let currentPosition = playbackOffset;

      if (isPlaying) {
        currentPosition += (Date.now() - playbackStartTime);
      }

      const percent = Math.min(Math.max(currentPosition / durationMs, 0), 1);
      const maxWidth = track.clientWidth - thumb.clientWidth;
      const offset = maxWidth * percent;

      thumb.style.left = `${offset}px`;
      fill.style.width = `${percent * 100}%`;
    } else {
      // Sin duración conocida la barra no debe conservar el progreso anterior.
      thumb.style.left = "0px";
      fill.style.width = "0%";
    }
  }

  requestAnimationFrame(animateSeek);
}

// A cada canción le corresponden cuatro lecturas, a 0, 500, 1500 y 3000 ms del
// cambio: Windows a veces entrega la portada con retraso. No se termina al
// encontrar la primera: se muestra siempre la última recibida, para que un dato
// atrasado de la canción anterior no gane cuando se cambia rápido de canción.
let artworkAttempt = 0;

async function refreshArtwork(trackKey: string) {
  const attempt = ++artworkAttempt;
  const img = document.getElementById("track-image") as HTMLImageElement | null;
  if (!img) return;

  const canceled = () => attempt !== artworkAttempt || trackKey !== lastTrackKey;
  const started = Date.now();
  let gotArtwork = false;

  for (const target of [0, 500, 1500, 3000]) {
    const wait = target - (Date.now() - started);
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (canceled()) return;
    }

    let artwork: string | null = null;
    try {
      artwork = await invoke("get_artwork_only");
    } catch (e) {
      console.error("Artwork load error:", e);
    }
    // La clave se compara DESPUÉS de cada await: una respuesta tardía no debe
    // sustituir la portada de la canción nueva.
    if (canceled()) return;

    if (artwork) {
      // Última portada recibida hasta ahora: es la que queda visible.
      img.src = artwork;
      img.classList.remove("is-default");
      gotArtwork = true;
    } else if (!gotArtwork) {
      // Sin portada todavía para esta canción: imagen por defecto, y se sigue intentando.
      img.src = defaultArtwork;
      img.classList.add("is-default");
    }
  }
}

