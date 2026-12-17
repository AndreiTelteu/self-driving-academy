/**
 * Fatal-error surface.
 *
 * Imported first by `src/main.js`. Any uncaught error or rejected promise puts
 * the boot overlay back on screen with the message, instead of leaving the user
 * staring at a frozen canvas. `crash()` is exported so async boot stages can
 * fail deliberately and visibly.
 */
const loading = document.getElementById('loading');
const stage = document.getElementById('stage');

/** @param {unknown} message */
export function crash(message) {
  const text = String(message);
  globalThis.FAIL = text;
  if (loading) {
    loading.hidden = false;
    loading.style.opacity = '1';
  }
  if (stage) stage.textContent = text;
}

addEventListener('error', (event) => crash(event.message));
addEventListener('unhandledrejection', (event) => crash(event.reason));
