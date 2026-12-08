import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

/**
 * Ask GitHub's latest release (latest.json, signature-checked against the
 * public key in tauri.conf.json) whether a newer Doughjo is out. Null when
 * this is the newest.
 */
export function checkForUpdate(): Promise<Update | null> {
  return check();
}

/** Download and install (passive installer), then restart. */
export async function installAndRestart(update: Update): Promise<void> {
  await update.downloadAndInstall();
  await relaunch();
}

export type { Update };
