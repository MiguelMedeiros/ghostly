import { rmSync } from "node:fs";

/**
 * The files a command under way writes for itself (a backup's store in the clear and its half-written backup, a file
 * save's hidden part), removed if the process leaves before the command's own cleanup: Ctrl-C on a one-shot exits once
 * the profile closed, the command still running. A restore's folder too (the profile in the clear), for a second
 * Ctrl-C that leaves at once.
 */
export const leftOnExit = new Set<string>();
const removeLeft = () => { for (const path of leftOnExit) try { rmSync(path, { recursive: true, force: true }); } catch { /* the others still go */ } };
process.on("exit", removeLeft);

/**
 * SIGTERM and SIGHUP (a service manager's stop, `timeout`, an SSH session that drops) end a process that has no handler
 * of its own for them with no exit at all. A one-shot's command (it answers `interrupted`) and the daemon handle all
 * three and stop as they do, the exit removing these files. With no such handler, while a command's files are under
 * way, either signal removes them, then ends the process by that signal as it would have.
 */
const LEAVING = ["SIGTERM", "SIGHUP"] as const;
const onLeave = (signal: NodeJS.Signals) => {
  if (process.listenerCount(signal) > 1) return;
  removeLeft();
  for (const name of LEAVING) process.off(name, onLeave);
  process.kill(process.pid, signal);
};
export const underWay = (...paths: string[]) => {
  if (!leftOnExit.size) for (const name of LEAVING) process.on(name, onLeave);
  for (const path of paths) leftOnExit.add(path);
};
export const finished = (...paths: string[]) => {
  for (const path of paths) leftOnExit.delete(path);
  if (!leftOnExit.size) for (const name of LEAVING) process.off(name, onLeave);
};
