/**
 * Whose environment a `foreman doctor` line describes. The CLI runs in a shell whose FOREMAN_SKILLS_DIR,
 * FOREMAN_LOCAL_ONLY and Claude CLI sign-in need not be the daemon's (a launchd job has its own), and a value read
 * here used to print as though it were the daemon's: an agent's shell without FOREMAN_SKILLS_DIR reported
 * "skills: off" for a daemon that serves skills.
 */

export const SHELL_ENV = "this shell's environment";

/**
 * The doctor lines for one value the daemon reports. `daemon` is what /api/doctor answered for it, undefined when a
 * daemon from an older build answered without it, null when no daemon answered. The daemon's value comes first,
 * labelled `daemon`; this shell's follows only where it differs. With no daemon, this shell's value alone. Every
 * line is labelled; a value the daemon did not report is said to be missing, never filled in from this shell.
 */
export function whoseLines(name: string, shell: string, daemon: string | null | undefined): string[] {
  const here = `${name} (${SHELL_ENV}): ${shell}`;
  if (daemon === null) return [here];
  if (daemon === undefined) {
    return [`${name} (daemon): not reported (the daemon runs a build from before /api/doctor reported it; restart it)`, here];
  }
  const theirs = `${name} (daemon): ${daemon}`;
  return daemon === shell ? [theirs] : [theirs, here];
}
