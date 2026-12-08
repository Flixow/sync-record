/**
 * Makes a download link carry the media token of the moment it is used, not of the moment it was drawn: the token lasts hours and is
 * renewed in the background, and a page that stays open longer would otherwise offer a link the server refuses. The address is set before
 * the browser follows or offers it (press, keyboard focus, click); `build` is asked for it each time.
 */
export function freshHref(link: HTMLAnchorElement, build: () => string): HTMLAnchorElement {
  const renew = (): void => link.setAttribute("href", build());
  for (const type of ["pointerdown", "focus", "click"]) link.addEventListener(type, renew);
  return link;
}
