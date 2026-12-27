import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes a JSON payload to `targetPath` atomically: the payload is serialized
 * to a uniquely named temporary file in the target directory, then renamed
 * onto the target path so readers never observe a partially written file.
 *
 * The target directory is created recursively when missing. On any failure
 * the temporary file is removed and the error is rethrown, leaving each
 * caller to apply its own error-handling policy.
 */
export function writeJsonFileAtomically(targetPath: string, payload: unknown): void {
  const targetDirectory = path.dirname(targetPath);
  if (!fs.existsSync(targetDirectory)) {
    fs.mkdirSync(targetDirectory, { recursive: true });
  }

  const serializedPayload = JSON.stringify(payload, null, 2);
  const temporaryFilePath = `${targetPath}.tmp.${Date.now()}.${randomUUID()}`;
  try {
    fs.writeFileSync(temporaryFilePath, serializedPayload, 'utf-8');
    fs.renameSync(temporaryFilePath, targetPath);
  } catch (writeError) {
    if (fs.existsSync(temporaryFilePath)) {
      try {
        fs.unlinkSync(temporaryFilePath);
      } catch {
        // Ignore cleanup errors; the original write error is what matters.
      }
    }
    throw writeError;
  }
}
