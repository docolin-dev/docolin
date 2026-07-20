// Copies text to the clipboard, with a fallback for non-secure contexts.
//
// navigator.clipboard is exposed only in a secure context (HTTPS, or localhost).
// A docolin instance served over plain HTTP, a LAN preview, or some embedded
// webviews has no async Clipboard API, so every copy button would be dead. The
// fallback selects a detached textarea and asks the document to copy it, which
// works without a secure context.

/**
 * Copies `text` to the clipboard. Resolves on success and rejects when both the
 * async Clipboard API and the legacy path fail, so callers can surface an error.
 */
export async function writeClipboard(text: string): Promise<void> {
  // navigator.clipboard is exposed only in a secure context, so gate on that rather than the
  // API object, which the DOM types declare as always present even where it is not.
  if (window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (!legacyCopy(text)) throw new Error("clipboard unavailable");
}

// A detached, off-screen textarea is the smallest node the document copy command
// can select. The prior page selection is saved and restored so copying does not
// clobber a reader's own text selection.
function legacyCopy(text: string): boolean {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  const selection = document.getSelection();
  const saved = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

  textarea.select();
  // execCommand is deprecated, but it is the only synchronous copy available
  // without a secure context, which is this fallback's entire reason to exist.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const ok = document.execCommand("copy");

  document.body.removeChild(textarea);
  if (saved !== null && selection !== null) {
    selection.removeAllRanges();
    selection.addRange(saved);
  }
  return ok;
}
