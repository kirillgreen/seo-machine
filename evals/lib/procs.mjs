// Every child process the runner starts (agent runs and judge calls), so a crash,
// Ctrl-C or SIGTERM can kill them instead of leaving orphans.

export const children = new Set();

export function track(child) {
  children.add(child);
  child.once('close', () => children.delete(child));
  child.once('error', () => { if (child.pid === undefined) children.delete(child); });
  return child;
}

export function killAll(signal = 'SIGTERM') {
  for (const child of children) {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}
