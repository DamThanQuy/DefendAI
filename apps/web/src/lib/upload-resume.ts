export const RESUME_STORAGE_PREFIX = "defendai:chunked-upload:";

export type PendingUpload = {
  id: string;
  filename: string;
  size: number;
  lastModified: number;
  uploadId: string;
  partsExpected: number;
  uploadedParts: number | null;
};

export function resumeKeyFor(file: Pick<File, "name" | "size" | "lastModified">): string {
  return `${RESUME_STORAGE_PREFIX}${file.name}:${file.size}:${file.lastModified}`;
}

export function savedUploadCandidates(storage: Storage): PendingUpload[] {
  const candidates: PendingUpload[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(RESUME_STORAGE_PREFIX)) continue;
    const identity = key.slice(RESUME_STORAGE_PREFIX.length);
    const match = /^(.*):(\d+):(\d+)$/.exec(identity);
    if (!match) continue;
    const [, name, size, lastModified] = match;
    const raw = storage.getItem(key);
    if (!raw) continue;
    try {
      const state = JSON.parse(raw);
      if (!state.uploadId || !Number.isInteger(state.partsExpected) || state.partsExpected < 1) continue;
      candidates.push({
        id: identity,
        filename: name,
        size: Number(size),
        lastModified: Number(lastModified),
        uploadId: state.uploadId,
        partsExpected: state.partsExpected,
        uploadedParts: null,
      });
    } catch {
      // Ignore corrupt local entries without deleting them.
    }
  }
  return candidates;
}

export function matchesPendingFile(file: Pick<File, "name" | "size" | "lastModified">, pending: PendingUpload): boolean {
  return file.name === pending.filename && file.size === pending.size && file.lastModified === pending.lastModified;
}
