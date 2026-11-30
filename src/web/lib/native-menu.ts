/** Fields where the browser's own context menu does real work (copy, paste, spellcheck). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") !== null;
}

/**
 * Keeps the browser's own context menu (Back, Reload, Inspect ...) from opening on the surface of an editor. It listens on the
 * root, so every child counts: gaps, labels, the toolbar, the player. The editor's own menu is opened by handlers deeper in the
 * tree, which run first and are not affected. Editable fields keep the native menu. `active` lets the editor switch it off
 * while it is not an editor (the other steps of the page are ordinary pages).
 */
export function suppressNativeContextMenu(root: HTMLElement, active: () => boolean = () => true): void {
  root.addEventListener("contextmenu", (event) => {
    if (!active() || isEditableTarget(event.target)) return;
    event.preventDefault();
  });
}
