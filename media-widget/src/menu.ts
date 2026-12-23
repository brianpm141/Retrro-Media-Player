// Menú emergente reutilizable con estética Windows 98.
// Un solo panel abierto a la vez; se construye siempre con textContent porque los
// nombres de los reproductores llegan de otras aplicaciones.

export interface MenuOption {
  label?: string;
  action?: () => void;
  checked?: boolean;
  disabled?: boolean;
  separator?: boolean;
}

let popup: HTMLDivElement | null = null;
let anchor: HTMLElement | null = null;
let builder: (() => MenuOption[]) | null = null;

function rows(): HTMLButtonElement[] {
  if (!popup) return [];
  return Array.from(popup.querySelectorAll<HTMLButtonElement>(".menu-row:not(:disabled)"));
}

function closeMenu(): void {
  if (!popup) return;
  popup.remove();
  popup = null;
  anchor?.classList.remove("is-open");
  anchor = null;
  builder = null;
  document.removeEventListener("mousedown", onDocMouseDown, true);
  document.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("blur", closeMenu);
}

export function isMenuOpen(): boolean {
  return popup !== null;
}

export function isMenuOpenFor(target: HTMLElement): boolean {
  return anchor === target && popup !== null;
}

export function openMenu(target: HTMLElement, options: MenuOption[] | (() => MenuOption[])): void {
  if (anchor === target && popup) {
    closeMenu(); // pulsar de nuevo el ancla lo cierra
    return;
  }
  closeMenu();

  const host = document.querySelector<HTMLElement>(".wmp-window");
  if (!host) return;

  builder = typeof options === "function" ? options : () => options;
  popup = document.createElement("div");
  popup.className = "menu-popup";
  popup.setAttribute("role", "menu");
  renderRows();
  host.appendChild(popup);
  anchor = target;
  anchor.classList.add("is-open");
  position(host);

  const first = rows()[0];
  first?.focus();

  document.addEventListener("mousedown", onDocMouseDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", closeMenu);
}

// Reconstruye las filas del panel abierto sin cerrarlo (p. ej. la lista de
// reproductores cambia mientras el menú está visible).
export function refreshOpenMenu(): void {
  if (!popup || !builder) return;
  renderRows();
  const host = document.querySelector<HTMLElement>(".wmp-window");
  if (host) position(host);
}

function renderRows(): void {
  if (!popup || !builder) return;
  popup.textContent = "";
  for (const option of builder()) {
    if (option.separator) {
      const sep = document.createElement("div");
      sep.className = "menu-sep";
      popup.appendChild(sep);
      continue;
    }
    const row = document.createElement("button");
    row.type = "button";
    row.className = "menu-row";
    if (option.checked) row.classList.add("is-checked");
    if (option.disabled) row.disabled = true;
    row.setAttribute("role", "menuitem");
    row.textContent = option.label ?? "";
    row.addEventListener("click", () => {
      if (option.disabled) return;
      const action = option.action;
      closeMenu();
      action?.();
    });
    popup.appendChild(row);
  }
}

function position(host: HTMLElement): void {
  if (!popup || !anchor) return;
  const hostRect = host.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();
  const width = popup.offsetWidth;
  let left = anchorRect.left - hostRect.left;
  // El panel nunca sale de la ventana.
  if (left + width > hostRect.width - 2) {
    left = Math.max(2, hostRect.width - width - 2);
  }
  popup.style.left = `${left}px`;
  popup.style.top = `${anchorRect.bottom - hostRect.top + 1}px`;
}

function onDocMouseDown(event: MouseEvent): void {
  const target = event.target as Node | null;
  if (!target || !popup) return;
  if (popup.contains(target)) return;
  if (anchor && anchor.contains(target)) return; // el click en el ancla hace toggle
  closeMenu();
}

function onKeyDown(event: KeyboardEvent): void {
  if (!popup) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const list = rows();
  if (list.length === 0) return;
  event.preventDefault();
  const current = list.indexOf(document.activeElement as HTMLButtonElement);
  const delta = event.key === "ArrowDown" ? 1 : -1;
  const next = (current + delta + list.length) % list.length;
  list[next]?.focus();
}
