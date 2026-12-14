// Signing key files must be readable by their owner (the worker user) only:
// the web process runs as another user in the same group (deploy/README.md).
import fs from "fs";

/** Why `file` is readable by others, with the fix, or null when it isn't (or the platform has no modes). */
export function keyFileProblem(file: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return null;
  const mode = fs.statSync(file).mode & 0o777;
  if ((mode & 0o077) === 0) return null;
  return `${file} can be read by other users (mode ${mode.toString(8).padStart(4, "0")}). Make it readable by the worker user only: chmod 600 ${file}`;
}
