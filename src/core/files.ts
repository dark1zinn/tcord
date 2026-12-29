/** Small private files: read whole, replaced whole. */
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** A file as something to read and write whole; null is no file. */
export const textFile = (
  file: string,
): { read(): Promise<string | null>; write(text: string | null): Promise<void> } => ({
  read: () => readText(file),
  write: (text) => (text === null ? rm(file, { force: true }) : writePrivate(file, text)),
});

/** Replace `file` in one step, readable by its owner only. A link to it stays a link. */
export async function writePrivate(file: string, text: string): Promise<void> {
  let target = file;
  try {
    target = await realpath(file);
  } catch (error) {
    if (!missing(error)) throw error;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  }
  const temporary = join(dirname(target), `.${basename(target)}.${crypto.randomUUID()}`);
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
