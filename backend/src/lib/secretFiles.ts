import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Helpers for handing secrets to child processes through short-lived files instead of argv
// (argv is world-readable via `ps` / /proc/<pid>/cmdline).
//
// POSIX: the directory is created 0o700 and the file 0o600, so only the current user (and root)
// can read it. Windows ignores POSIX modes; there the protection comes from os.tmpdir() living in
// the user's profile (%LOCALAPPDATA%\Temp), whose ACL already restricts access to that user.

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// docker reads --env-file with bufio.Scanner, whose default max line is 64 KiB.
const MAX_ENV_LINE_BYTES = 64 * 1024 - 1;
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export interface EnvFileVar {
  key: string;
  value: string | null | undefined;
}

/**
 * Writes `contents` to a fresh file in a private temp dir, calls fn(filePath) and always removes
 * the directory afterwards (also when fn throws). Resolves to fn's result.
 *
 * options.fileName must be a plain name; options.mode defaults to 0o600 (use 0o700 for an
 * executable helper script that holds no secret).
 */
export async function withTempSecretFile<T>(
  contents: string | Buffer,
  fn: (filePath: string) => Promise<T> | T,
  { fileName = "secret", mode = 0o600 }: { fileName?: string; mode?: number } = {},
): Promise<T> {
  if (!SAFE_FILE_NAME.test(fileName) || fileName === "." || fileName === "..") {
    throw new Error("withTempSecretFile: invalid fileName");
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "devforge-secret-"));
  try {
    // mkdtemp already creates the dir 0o700 on POSIX; no chmod needed (and a no-op on Windows).
    const filePath = path.join(dir, fileName);
    await writeFile(filePath, contents, { mode, flag: "wx" });
    return await fn(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error: NodeJS.ErrnoException) => {
      console.error("Unable to remove temporary secret directory:", error?.code ?? error?.message);
    });
  }
}

/**
 * Formats variables for `docker run --env-file`: one KEY=VALUE per line.
 * docker's env-file format has no quoting or escaping (quotes are literal) and cannot express
 * multi-line values, so values containing CR, LF or NUL are rejected. Errors name the key only,
 * never the value.
 *
 */
export function formatEnvFile(vars: ReadonlyArray<EnvFileVar> | null | undefined): string {
  const lines: string[] = [];
  for (const { key, value } of vars ?? []) {
    if (typeof key !== "string" || !ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid environment variable name "${String(key).slice(0, 100)}"`);
    }
    const text = value == null ? "" : String(value);
    if (/[\r\n\0]/.test(text)) {
      throw new Error(
        `Environment variable "${key}" contains a line break or NUL character, which docker --env-file does not support`,
      );
    }
    const line = `${key}=${text}`;
    if (Buffer.byteLength(line, "utf8") > MAX_ENV_LINE_BYTES) {
      throw new Error(`Environment variable "${key}" is too long for docker --env-file (max 64 KiB per line)`);
    }
    lines.push(line);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
