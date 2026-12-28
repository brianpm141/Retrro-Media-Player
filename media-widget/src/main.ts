import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { enable, disable, isEnabled } from "@tauri-apps/plugin-autostart";
import { openMenu, isMenuOpen, isMenuOpenFor, refreshOpenMenu, type MenuOption } from "./menu";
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

// Último evento recibido y elección pendiente: mientras no coincida, los eventos
// con la selección anterior se descartan para no volver un instante al viejo.
let lastMediaUpdate: MediaUpdate = { session: null, players: [], selected: null };
let pendingPlayerId: string | null | undefined;

// --- Barra de estado ----------------------------------------------------------
// Los elementos se cachean en DOMContentLoaded; los textos solo se reescriben
// cuando cambian.
let statusStateEl: HTMLElement | null = null;
let statusTimeEl: HTMLElement | null = null;

function setStatusState(text: string): void {
  if (statusStateEl && statusStateEl.textContent !== text) {
    statusStateEl.textContent = text;
  }
}

function formatTime(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = String(totalSec % 60).padStart(2, "0");
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${s}`;
  }
  return `${m}:${s}`;
}

function setStatusTime(text: string): void {
  if (statusTimeEl && statusTimeEl.textContent !== text) {
    statusTimeEl.textContent = text;
  }
}

// --- Inicio con Windows -------------------------------------------------------
// El registro de Windows es la única fuente del estado: no se guarda ninguna copia.
let autostartEnabled: boolean | null = null; // null: no se pudo leer
let autostartBusy = false;

async function refreshAutostart(): Promise<void> {
  try {
    autostartEnabled = await isEnabled();
  } catch (err) {
    console.error("[TS] Error leyendo el inicio con Windows:", err);
    autostartEnabled = null;
  }
  refreshOpenMenu();
}

async function toggleAutostart(): Promise<void> {
  if (autostartBusy || autostartEnabled === null) return;
  autostartBusy = true;
  try {
    if (autostartEnabled) await disable();
    else await enable();
  } catch (err) {
    console.error("[TS] Error cambiando el inicio con Windows:", err);
  } finally {
    autostartBusy = false;
    await refreshAutostart(); // siempre se muestra lo que quedó en Windows
  }
}

// --- Cerrar a la bandeja -------------------------------------------------------
// La preferencia se guarda aquí; Rust la recibe al cargar y en cada cambio.
const CLOSE_TO_TRAY_KEY = "close-to-tray";
let closeToTray = localStorage.getItem(CLOSE_TO_TRAY_KEY) === "true";

async function applyCloseToTray(enabled: boolean): Promise<void> {
  try {
    await invoke("set_close_to_tray", { enabled });
    closeToTray = enabled;
    localStorage.setItem(CLOSE_TO_TRAY_KEY, String(enabled));
  } catch (err) {
    console.error("[TS] Error cambiando el cierre a la bandeja:", err);
  }
}

function optionsMenuOptions(): MenuOption[] {
  return [autostartOption(), {
    label: "Close button hides to tray",
    toggle: true,
    checked: closeToTray,
    action: () => { void applyCloseToTray(!closeToTray); },
  }];
}

function autostartOption(): MenuOption {
  // En dev el plugin no se consulta: registraría target\debug\media-widget.exe,
  // que al arrancar Windows abre una ventana sin contenido.
  if (import.meta.env.DEV) {
    return { label: "Start with Windows (not in dev mode)", disabled: true };
  }
  return {
    label: "Start with Windows",
    toggle: true,
    checked: autostartEnabled === true,
    disabled: autostartEnabled === null || autostartBusy,
    action: () => { void toggleAutostart(); },
  };
}

// --- Selector de reproductor -------------------------------------------------

// Selección efectiva: la pendiente mientras Rust no confirme la nueva.
function currentSelection(): PlayerInfo | null {
  if (pendingPlayerId !== undefined) {
    if (pendingPlayerId === null) return null;
    const known =
      lastMediaUpdate.players.find((p) => p.id === pendingPlayerId) ??
      (lastMediaUpdate.selected?.id === pendingPlayerId ? lastMediaUpdate.selected : null);
    return known ?? { id: pendingPlayerId, name: "Unknown player" };
  }
  return lastMediaUpdate.selected;
}

function isPlayerOpen(id: string): boolean {
  return lastMediaUpdate.players.some((p) => p.id === id);
}

function renderPlayerButton(): void {
  const el = document.getElementById("player-name");
  if (!el) return;
  const sel = currentSelection();
  if (!sel) {
    // Automático: con sesión se muestra qué app está sonando; sin ella, "No player".
    const session = lastMediaUpdate.session;
    if (session) {
      const p = lastMediaUpdate.players.find((x) => x.id === session.source_app);
      el.textContent = `Auto: ${p ? p.name : "Unknown player"}`;
    } else {
      el.textContent = "No player";
    }
    return;
  }
  el.textContent = isPlayerOpen(sel.id) ? sel.name : `${sel.name} (closed)`;
}

function playerMenuOptions(): MenuOption[] {
  const sel = currentSelection();
  const opts: MenuOption[] = [
    { label: "Automatic", checked: sel === null, action: () => choosePlayer(null) },
    { label: "", separator: true },
  ];
  const players = lastMediaUpdate.players;
  if (players.length === 0) {
    opts.push({ label: "No players open", disabled: true });
  }
  for (const p of players) {
    opts.push({ label: p.name, checked: sel?.id === p.id, action: () => choosePlayer(p.id) });
  }
  // El elegido cerrado no está en la lista pero se ve marcado como tal.
  if (sel && !isPlayerOpen(sel.id)) {
    const closed = sel;
    opts.push({ label: `${closed.name} (closed)`, checked: true, action: () => choosePlayer(closed.id) });
  }
  return opts;
}

function renderArrows(): void {
  const cur = currentSelection()?.id ?? lastMediaUpdate.session?.source_app ?? null;
  const others = lastMediaUpdate.players.filter((p) => p.id !== cur).length;
  const prev = document.getElementById("player-prev") as HTMLButtonElement | null;
  const next = document.getElementById("player-next") as HTMLButtonElement | null;
  if (prev) prev.disabled = others === 0;
  if (next) next.disabled = others === 0;
}

function renderPlayerChrome(): void {
  renderPlayerButton();
  renderArrows();
  // Si la lista cambió con el menú de reproductores abierto, se actualiza sin cerrarlo.
  refreshOpenMenu();
}

function choosePlayer(id: string | null): void {
  pendingPlayerId = id;
  renderPlayerChrome();
  invoke("set_player", { id }).catch((err) => {
    console.error("[TS] Error eligiendo reproductor:", err);
    pendingPlayerId = undefined;
    renderPlayerChrome();
  });
}

function stepPlayer(dir: number): void {
  const players = lastMediaUpdate.players;
  if (players.length === 0) return;
  const cur = currentSelection()?.id ?? lastMediaUpdate.session?.source_app ?? null;
  let idx = players.findIndex((p) => p.id === cur);
  if (idx < 0) idx = 0;
  const target = players[(idx + dir + players.length) % players.length];
  if (!target || target.id === cur) return;
  choosePlayer(target.id);
}

// Cuadro de versión con el mismo lenguaje visual. Los textos se escriben con
// textContent; la versión llega de Rust vía getVersion().
let aboutOverlay: HTMLDivElement | null = null;

function showAboutDialog(): void {
  if (aboutOverlay) return;
  const host = document.querySelector<HTMLElement>(".wmp-window");
  if (!host) return;

  const overlay = document.createElement("div");
  overlay.className = "about-overlay";
  const box = document.createElement("div");
  box.className = "about-box";

  const title = document.createElement("div");
  title.className = "about-title";
  title.textContent = "About Retro Media Player";

  const body = document.createElement("div");
  body.className = "about-body";
  const nameLine = document.createElement("div");
  nameLine.textContent = "Retro Media Player";
  const versionLine = document.createElement("div");
  versionLine.textContent = "Version...";
  getVersion()
    .then((v) => {
      versionLine.textContent = `Version ${v}`;
    })
    .catch(() => {
      versionLine.textContent = "Version unknown";
    });
  body.appendChild(nameLine);
  body.appendChild(versionLine);

  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "about-ok";
  ok.textContent = "OK";

  const close = () => {
    overlay.remove();
    aboutOverlay = null;
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  ok.addEventListener("click", close);

  box.appendChild(title);
  box.appendChild(body);
  box.appendChild(ok);
  overlay.appendChild(box);
  host.appendChild(overlay);
  aboutOverlay = overlay;
  document.addEventListener("keydown", onKey, true);
  ok.focus();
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

  setArtwork(null);

  const showEl = document.getElementById("meta-show");
  const authorEl = document.getElementById("meta-author");
  const albumEl = document.getElementById("meta-album");
  if (showEl) showEl.textContent = "No playback";
  if (authorEl) authorEl.textContent = "";
  if (albumEl) albumEl.textContent = "";
  setStatusState("No player");
  setStatusTime("");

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
let volumeLevel = 0; // último nivel mostrado, de 0 a 1

// Arrastre de la barra de duración: mientras dura, la barra muestra esta posición
// y las actualizaciones del reproductor siguen llegando por debajo.
let seekDrag: { positionMs: number; trackKey: string | null } | null = null;
let seekTimer: number | null = null;
let seekReleaseTimer: number | null = null;

const SEEK_STEP_MS = 10_000; // igual que los botones Rewind y Fast Forward
const VOLUME_STEP = 0.05; // por cada paso de la rueda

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
        volumeLevel = p;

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

    // Tras un cambio hecho aquí se ignoran los eventos durante 300 ms y luego se pide
    // el estado real, por si se perdió un cambio externo. Si para entonces hay un
    // arrastre en curso, la relectura se descarta.
    const cancelVolumeResync = () => {
        if (volumeResyncTimer !== null) clearTimeout(volumeResyncTimer);
        volumeResyncTimer = null;
    };

    const scheduleVolumeResync = () => {
        cancelVolumeResync();
        volumeEventsSuppressedUntil = Date.now() + 300;
        volumeResyncTimer = window.setTimeout(async () => {
            volumeResyncTimer = null;
            if (isDraggingVolume) return;
            try {
                const state = await invoke('get_volume_state') as { level: number; muted: boolean };
                // Otro cambio empezó mientras se leía: su propia relectura manda.
                if (isDraggingVolume || volumeResyncTimer !== null) return;
                applyVolumeState(state);
            } catch (err) {
                console.error("[TS] Error releyendo volumen:", err);
            }
        }, 300);
    };

    // Rueda del ratón sobre el widget. Los touchpads envían muchos avances pequeños:
    // se acumulan hasta completar un paso.
    let wheelDelta = 0;
    window.addEventListener('wheel', (e) => {
        if (e.ctrlKey || isDraggingVolume || isMenuOpen() || aboutOverlay) return;
        if (Math.sign(e.deltaY) !== Math.sign(wheelDelta)) wheelDelta = 0;
        wheelDelta += e.deltaY;
        const steps = Math.trunc(wheelDelta / 100);
        if (steps === 0) return;
        wheelDelta -= steps * 100;
        if (isMuted && steps > 0) return; // bajar el volumen no quita el silencio

        const level = Math.max(0, Math.min(1, volumeLevel - steps * VOLUME_STEP));
        applyVolumeState({ level, muted: false });
        sendVolume(level);
        scheduleVolumeResync();
    }, { passive: true });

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
            cancelVolumeResync();
            isDraggingVolume = true;
            handleVolChange(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isDraggingVolume) handleVolChange(e);
        });

        window.addEventListener('mouseup', () => {
            if (!isDraggingVolume) return;
            isDraggingVolume = false;
            scheduleVolumeResync();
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

  // --- Menús de la barra y selector de reproductor ---
  const fileAnchor = document.getElementById("menu-file");
  const playerAnchor = document.getElementById("menu-player");
  const helpAnchor = document.getElementById("menu-help");
  const playerBtn = document.getElementById("player-btn");
  const prevPlayerBtn = document.getElementById("player-prev");
  const nextPlayerBtn = document.getElementById("player-next");

  const menuSpecs: { anchor: HTMLElement; accel: string; options: () => MenuOption[] }[] = [];
  if (fileAnchor) {
    menuSpecs.push({
      anchor: fileAnchor,
      accel: "f",
      options: () => [
        { label: "Minimize", action: () => { win.minimize().catch(() => undefined); } },
        { label: "", separator: true },
        { label: "Exit", action: () => { invoke("quit_app").catch((err) => console.error("[TS] Error al salir:", err)); } },
      ],
    });
  }
  if (playerAnchor) {
    menuSpecs.push({ anchor: playerAnchor, accel: "p", options: playerMenuOptions });
  }
  const optionsAnchor = document.getElementById("menu-options");
  if (optionsAnchor) {
    menuSpecs.push({ anchor: optionsAnchor, accel: "o", options: optionsMenuOptions });
  }
  if (helpAnchor) {
    menuSpecs.push({
      anchor: helpAnchor,
      accel: "h",
      options: () => [{ label: "About Retro Media Player", action: showAboutDialog }],
    });
  }

  for (const spec of menuSpecs) {
    spec.anchor.addEventListener("click", () => openMenu(spec.anchor, spec.options));
    // Con un menú de la barra abierto, pasar sobre otro cambia a ese.
    spec.anchor.addEventListener("mouseenter", () => {
      if (isMenuOpen() && !isMenuOpenFor(spec.anchor)) {
        openMenu(spec.anchor, spec.options);
      }
    });
  }

  playerBtn?.addEventListener("click", () => {
    if (playerBtn) openMenu(playerBtn, playerMenuOptions);
  });
  prevPlayerBtn?.addEventListener("click", () => stepPlayer(-1));
  nextPlayerBtn?.addEventListener("click", () => stepPlayer(1));

  // Alt+F, Alt+P, Alt+O y Alt+H, como indican las letras subrayadas.
  document.addEventListener("keydown", (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const spec = menuSpecs.find((m) => m.accel === e.key.toLowerCase());
    if (spec) {
      e.preventDefault();
      openMenu(spec.anchor, spec.options);
    }
  });

  // Fuera de dev, el estado se lee al cargar y cada vez que la ventana recupera el
  // foco, para reflejar cambios hechos desde el Administrador de tareas.
  if (!import.meta.env.DEV) {
    void refreshAutostart();
    window.addEventListener("focus", () => {
      void refreshAutostart();
    });
  }

  if (closeToTray) void applyCloseToTray(true);

  renderPlayerChrome();

    listen<MediaUpdate>("media-update", (event) => {
        const update = event.payload;
        // Un evento ya emitido puede traer la elección anterior: se ignora hasta
        // que llegue uno que coincida con la pendiente.
        if (pendingPlayerId !== undefined) {
            const arrived = update.selected ? update.selected.id : null;
            if (arrived !== pendingPlayerId) return;
            pendingPlayerId = undefined;
        }
        lastMediaUpdate = update;
        // Menú, botón y flechas se actualizan en cada evento, antes del corte
        // por isCommandPending que hace handleMediaUpdate.
        renderPlayerChrome();
        handleMediaUpdate(update.session);
    }).catch(err => console.error("[TS] Error al iniciar el listener:", err)); 

    // El HTML apunta a /src/assets/default.png, ruta que no existe en la versión
    // compilada (Vite agrega hash al nombre). Se fija desde el módulo importado.
    setArtwork(null);

    statusStateEl = document.getElementById("status-state");
    statusTimeEl = document.getElementById("status-time");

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
            // Stop: pausa y vuelve al inicio (stop_media hace ambas en Rust).
            isPlaying = false;
            playbackOffset = 0;
            playbackStartTime = Date.now();

            invoke('stop_media').catch(err => console.error("[TS ERROR] Fallo IPC:", err));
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

    if (seekTrack) {
        const positionAt = (clientX: number): number => {
            const rect = seekTrack.getBoundingClientRect();
            const thumbWidth = seekTrack.querySelector<HTMLElement>(".seek-thumb")?.offsetWidth ?? 0;
            // El control queda centrado bajo el puntero, igual que lo dibuja animateSeek.
            const percent = (clientX - rect.left - thumbWidth / 2) / (rect.width - thumbWidth);
            return Math.floor(Math.min(1, Math.max(0, percent)) * durationMs);
        };

        const endDrag = () => {
            seekDrag = null;
            seekTrack.classList.remove("is-dragging");
        };

        seekTrack.addEventListener("pointerdown", (e) => {
            if (e.button !== 0 || durationMs <= 0) return;
            // La captura mantiene el arrastre aunque el puntero salga de la ventana.
            seekTrack.setPointerCapture(e.pointerId);
            seekTrack.classList.add("is-dragging");
            seekDrag = { positionMs: positionAt(e.clientX), trackKey: lastTrackKey };
        });

        seekTrack.addEventListener("pointermove", (e) => {
            if (seekDrag) seekDrag.positionMs = positionAt(e.clientX);
        });

        seekTrack.addEventListener("pointerup", (e) => {
            if (!seekDrag) return;
            const sameTrack = seekDrag.trackKey === lastTrackKey;
            const target = positionAt(e.clientX);
            endDrag();
            // Si la canción cambió durante el arrastre, la posición ya no le corresponde.
            if (sameTrack && durationMs > 0) requestSeek(target);
        });

        seekTrack.addEventListener("pointercancel", endDrag);
    }

    // Atajos con la ventana activa. Con un menú o el cuadro About abiertos, las
    // teclas son suyas.
    document.addEventListener("keydown", (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (isMenuOpen() || aboutOverlay) return;

        if (e.key === " ") {
            // Evita que Espacio pulse además el último botón usado con el ratón.
            e.preventDefault();
            if (!e.repeat) (isPlaying ? pauseBtn : playBtn)?.click();
        } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            if (durationMs <= 0 || seekDrag) return;
            const step = e.key === "ArrowLeft" ? -SEEK_STEP_MS : SEEK_STEP_MS;
            requestSeek(Math.min(durationMs, Math.max(0, currentPositionMs() + step)));
        }
    });
});

// Posición estimada en este instante, sin contar un arrastre en curso.
function currentPositionMs(): number {
  const elapsed = isPlaying ? Date.now() - playbackStartTime : 0;
  return Math.min(Math.max(playbackOffset + elapsed, 0), durationMs);
}

// Muestra la posición nueva al momento y la envía 300 ms después de la última
// petición, para que varias pulsaciones seguidas de las flechas se sumen en una.
function requestSeek(positionMs: number): void {
  playbackOffset = positionMs;
  playbackStartTime = Date.now();

  if (seekTimer !== null) clearTimeout(seekTimer);
  if (seekReleaseTimer !== null) clearTimeout(seekReleaseTimer);
  isCommandPending = true;

  seekTimer = window.setTimeout(() => {
    seekTimer = null;
    invoke("seek_media", { positionMs: Math.floor(positionMs) })
      .catch((err) => console.error("[TS ERROR] Fallo IPC (Seek):", err))
      .finally(() => {
        if (seekTimer !== null) return; // ya hay otra petición en espera
        seekReleaseTimer = window.setTimeout(() => {
          seekReleaseTimer = null;
          isCommandPending = false;
        }, 500);
      });
  }, 300);
}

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
    setStatusState(state.state);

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
      const currentPosition = seekDrag
        ? Math.min(seekDrag.positionMs, durationMs)
        : currentPositionMs();

      const percent = currentPosition / durationMs;
      const maxWidth = track.clientWidth - thumb.clientWidth;
      const offset = maxWidth * percent;

      thumb.style.left = `${offset}px`;
      fill.style.width = `${percent * 100}%`;
      // La barra de estado usa la misma posición calculada aquí.
      setStatusTime(`${formatTime(currentPosition)} / ${formatTime(durationMs)}`);
    } else {
      // Sin duración conocida la barra no debe conservar el progreso anterior.
      thumb.style.left = "0px";
      fill.style.width = "0%";
      setStatusTime("");
    }
  }

  requestAnimationFrame(animateSeek);
}

// A cada canción le corresponden cuatro lecturas, a 0, 500, 1500 y 3000 ms del
// cambio: Windows a veces entrega la portada con retraso. No se termina al
// encontrar la primera: se muestra siempre la última recibida, para que un dato
// atrasado de la canción anterior no gane cuando se cambia rápido de canción.
let artworkAttempt = 0;

// Portada y fondo desenfocado cambian siempre juntos. Con null se muestra la
// imagen por defecto, que llena el marco y no necesita fondo.
function setArtwork(src: string | null) {
  const img = document.getElementById("track-image") as HTMLImageElement | null;
  const bg = document.getElementById("track-image-bg") as HTMLImageElement | null;
  if (img) {
    img.src = src ?? defaultArtwork;
    img.classList.toggle("is-default", src === null);
  }
  if (bg) {
    if (src) bg.src = src;
    else bg.removeAttribute("src");
    bg.hidden = src === null;
  }
}

async function refreshArtwork(trackKey: string) {
  const attempt = ++artworkAttempt;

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
      setArtwork(artwork);
      gotArtwork = true;
    } else if (!gotArtwork) {
      // Sin portada todavía para esta canción: imagen por defecto, y se sigue intentando.
      setArtwork(null);
    }
  }
}

