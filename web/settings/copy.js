// Copying a line of text for the owner (browser). `navigator.clipboard` exists only on secure pages, and a
// Tailscale address is plain http, so there is a fallback: select the text in the page and ask the owner to copy.

/**
 * @param {string} text the text to put on the clipboard
 * @param {HTMLElement|null} [shown] the element that shows this text (selected when the clipboard cannot be used)
 * @returns {Promise<'copied'|'selected'>}
 */
export async function copyText(text, shown = null) {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return 'copied';
    }
  } catch {
    // fall through to the next way
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'fd-set-offscreen';
    const host = shown?.closest('dialog') ?? document.body;
    host.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (ok) return 'copied';
  } catch {
    // fall through
  }
  if (shown) {
    const range = document.createRange();
    range.selectNodeContents(shown);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
  return 'selected';
}
