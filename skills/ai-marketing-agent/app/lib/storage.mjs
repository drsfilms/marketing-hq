// The app's stored files (R2 on Cloudflare, ./.data/files elsewhere), through the shared client.
//   brain/brain.tgz                      long-term memory, shared by every thread
//   runs/<run>/workspace.tgz             the work folder as that run left it
//   runs/<run>/session.jsonl.gz          the Claude Code session as that run left it
//   runs/<run>/outbox/<n>.<ext>          files a run delivered (their names are in runs.out_files)
//   runs/<run>/shared/<n>.<ext>          files a run lent to a tool, until the run ends
// A run writes only under its own runs/<run>/. The thread points at the files of its last run that finished, so a run
// that was given up on (watchdog) cannot overwrite the thread.
export { get as getBuffer, put as putBuffer, remove, share, unshare } from "@app/client/files";
import { get } from "@app/client/files";

export const keys = {
  brain: "brain/brain.tgz",
  runWorkspace: (run) => `runs/${run}/workspace.tgz`,
  runSession: (run) => `runs/${run}/session.jsonl.gz`,
  outbox: (run, n, name) => `runs/${run}/outbox/${n}${ext(name)}`,
  shared: (run, n, name) => `runs/${run}/shared/${n}${ext(name)}`,
};
/** The extension of a file name, plain letters and digits only, or nothing. */
const ext = (name) => (/\.[A-Za-z0-9]{1,8}$/.exec(String(name)) || [""])[0].toLowerCase();

export const exists = async (key) => (await get(key)) !== null;
