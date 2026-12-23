import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import defaultArtwork from "./assets/default.png";

let lastTrackKey: string | null = null;
let lastArtwork: string | null = null;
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
            window.setTimeout(async () => {
                try {
                    applyVolumeState(await invoke('get_volume_state') as { level: number; muted: boolean });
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

    listen("media-update", (event: any) => {
        handleMediaUpdate(event.payload);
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

async function handleMediaUpdate(state: any) {
  if (isCommandPending) return;

  try {
    if (!state || !state.metadata) return;

    const metadata = state.metadata;
    const wasPlaying = isPlaying;

    isPlaying = state.state === "Playing";

    // La duración puede llegar como 0 al cambiar de título y completarse después,
    // así que se relee en cada actualización, no solo al cambiar la canción.
    durationMs = metadata.duration_ms || 0;

    const trackKey = `${metadata.title ?? ""}|${metadata.artist ?? ""}|${metadata.album ?? ""}`;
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

// A cada canción le corresponden un intento inmediato y reintentos a los
// 500, 1500 y 3000 ms: Windows a veces entrega la portada con retraso.
let artworkAttempt = 0;

async function refreshArtwork(trackKey: string) {
  const attempt = ++artworkAttempt;
  const img = document.getElementById("track-image") as HTMLImageElement | null;
  if (!img) return;

  const canceled = () => attempt !== artworkAttempt || trackKey !== lastTrackKey;

  for (const delay of [0, 500, 1500, 3000]) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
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

    if (artwork && artwork !== lastArtwork) {
      // Portada nueva para esta canción: se muestra y terminan los reintentos.
      lastArtwork = artwork;
      img.src = artwork;
      img.classList.remove("is-default");
      return;
    }
    if (!artwork) {
      // Sin portada todavía: imagen por defecto y siguiente intento.
      lastArtwork = null;
      img.src = defaultArtwork;
      img.classList.add("is-default");
    }
    // Si coincide con la anterior se deja la visible y se sigue intentando:
    // puede ser un dato atrasado o el mismo álbum.
  }
}

