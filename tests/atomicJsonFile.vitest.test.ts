import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeJsonFileAtomically } from '../src/lib/atomicJsonFile.js';

describe('writeJsonFileAtomically', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-json-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('writes pretty-printed JSON and leaves no temporary file behind', () => {
    const targetPath = path.join(tempDir, 'snapshot.json');

    writeJsonFileAtomically(targetPath, { version: 1, items: ['a', 'b'] });

    expect(fs.readFileSync(targetPath, 'utf-8')).toBe(
      JSON.stringify({ version: 1, items: ['a', 'b'] }, null, 2)
    );
    expect(fs.readdirSync(tempDir)).toEqual(['snapshot.json']);
  });

  it('creates the target directory recursively when missing', () => {
    const targetPath = path.join(tempDir, 'nested', 'deeper', 'snapshot.json');

    writeJsonFileAtomically(targetPath, { ok: true });

    expect(JSON.parse(fs.readFileSync(targetPath, 'utf-8'))).toEqual({ ok: true });
  });

  it('overwrites an existing target file', () => {
    const targetPath = path.join(tempDir, 'snapshot.json');
    fs.writeFileSync(targetPath, '{"stale":true}', 'utf-8');

    writeJsonFileAtomically(targetPath, { fresh: true });

    expect(JSON.parse(fs.readFileSync(targetPath, 'utf-8'))).toEqual({ fresh: true });
    expect(fs.readdirSync(tempDir)).toEqual(['snapshot.json']);
  });

  it('removes the temporary file and rethrows when rename fails', () => {
    const targetPath = path.join(tempDir, 'snapshot.json');
    fs.writeFileSync(targetPath, '{"original":true}', 'utf-8');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(() => writeJsonFileAtomically(targetPath, { next: true })).toThrow(
      'EACCES: permission denied'
    );

    expect(fs.readdirSync(tempDir)).toEqual(['snapshot.json']);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('{"original":true}');
  });

  it('removes the temporary file and rethrows when the write fails', () => {
    const targetPath = path.join(tempDir, 'snapshot.json');
    const originalWriteFileSync = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((...args: unknown[]) => {
      // Simulate a partial write so a temporary file exists when it fails.
      (originalWriteFileSync as (...innerArgs: unknown[]) => void)(args[0], 'partial', 'utf-8');
      throw new Error('ENOSPC: no space left on device');
    });

    expect(() => writeJsonFileAtomically(targetPath, { next: true })).toThrow(
      'ENOSPC: no space left on device'
    );

    expect(fs.readdirSync(tempDir)).toEqual([]);
  });
});
