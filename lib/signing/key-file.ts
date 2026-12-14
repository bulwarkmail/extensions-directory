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

/**
 * A signing key that can't be used. The message is what an extension's
 * author may see (a failed publish is stored on their submission); `detail`
 * names the setting and the server's path, for the log and the audit entry.
 */
export class SigningKeyError extends Error {
  constructor(readonly detail: string) {
    super("the directory's signing key is not set up");
    this.name = "SigningKeyError";
  }
}

/**
 * The key file named by `envName`, read. A file others can read is refused
 * when `strict`, else logged. A missing or unreadable file is a SigningKeyError.
 */
export function readKeyFile(envName: string, file: string, strict: boolean): string {
  let problem: string | null;
  let text: string;
  try {
    problem = keyFileProblem(file);
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new SigningKeyError(`${envName}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (problem && strict) throw new SigningKeyError(`${envName}: ${problem}`);
  if (problem) console.warn(`${envName}: ${problem}`);
  return text;
}
