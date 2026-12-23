/**
 * Auto sign-out timing for the shared attendance terminal (/attendance-app).
 *
 * The terminal is one device used by many workers, so a punch session must not
 * outlive the punch: after a successful punch the screen counts down and ends
 * the terminal session on its own (the worker can end it at once with
 * "Done — next person"). A worker filling in the extra-time request after
 * checkout gets longer, and any typing restarts that longer countdown. A
 * session that was opened but never used for a punch also ends when idle.
 *
 * Ending always goes through `/api/auth/logout?scope=terminal`, which clears
 * only the terminal cookie and never an HR/Admin login in the same browser.
 */
export const TERMINAL_AUTO_END_SECONDS = 10;
export const TERMINAL_EXTRA_TIME_SECONDS = 60;
export const TERMINAL_IDLE_SECONDS = 90;

export function terminalAutoEndSeconds(state: { punched: boolean; extraTimeOpen: boolean }) {
  if (!state.punched) return TERMINAL_IDLE_SECONDS;
  return state.extraTimeOpen ? TERMINAL_EXTRA_TIME_SECONDS : TERMINAL_AUTO_END_SECONDS;
}

/** Whole seconds left before `deadline` (never negative); null without a deadline. */
export function secondsLeft(deadline: number | null, now: number | null) {
  if (deadline === null || now === null) return null;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
