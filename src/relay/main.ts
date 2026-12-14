import { startRelay } from './isolated';

/* ISOLATED-world relay entry. It exports nothing, so the bundle defines no global. */

if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
  try {
    startRelay(window, document, chrome.runtime);
  } catch {
    // fail open: the hook gets no channel and lets calls through
  }
}
