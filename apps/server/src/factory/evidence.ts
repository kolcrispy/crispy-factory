import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SettingsValidationError, type FinishEvidence } from "@crispy-factory/contracts";

export const EVIDENCE_MANIFEST_FILE = "manifest.json";
export const MAX_EVIDENCE_IMAGE_BYTES = 10 * 1024 * 1024;

const ALLOWED_EXTENSIONS: Record<string, true> = {
  ".webp": true,
  ".png": true,
  ".jpg": true,
  ".jpeg": true,
  ".gif": true,
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface EvidenceImage {
  file: string;
  caption: string;
}

export interface EvidenceManifest {
  headSha: string;
  notes?: string;
  images: EvidenceImage[];
}

export interface ValidatedEvidence {
  notes?: string;
  images: EvidenceImage[];
}

export interface ResolvedEvidenceImage extends EvidenceImage {
  absolutePath: string;
}

function isContained(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel.length === 0 || rel === "." || isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

function matchesMagic(extension: string, header: Buffer): boolean {
  if (extension === ".png") {
    return (
      header.length >= PNG_SIGNATURE.length &&
      header.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    );
  }
  if (extension === ".webp") {
    return (
      header.length >= 12 &&
      header.toString("ascii", 0, 4) === "RIFF" &&
      header.toString("ascii", 8, 12) === "WEBP"
    );
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (extension === ".gif") {
    const signature = header.toString("ascii", 0, Math.min(6, header.length));
    return signature === "GIF87a" || signature === "GIF89a";
  }
  return false;
}

function readHeader(path: string): Buffer {
  const header = Buffer.alloc(12);
  const fd = openSync(path, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header;
}

function validateImagePath(realDir: string, candidate: string): string {
  const extension = extname(candidate).toLowerCase();
  if (!ALLOWED_EXTENSIONS[extension]) {
    throw new SettingsValidationError(
      "unsupported image type; use .webp, .png, .jpg, .jpeg, or .gif",
    );
  }
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    throw new SettingsValidationError("image file was not found");
  }
  if (!isContained(realDir, realFile)) {
    throw new SettingsValidationError("image file must be inside the evidence directory");
  }
  let size: number;
  try {
    const stat = statSync(realFile);
    if (!stat.isFile()) throw new SettingsValidationError("image path must be a regular file");
    size = stat.size;
  } catch (error) {
    if (error instanceof SettingsValidationError) throw error;
    throw new SettingsValidationError("image file could not be read");
  }
  if (size <= 0) throw new SettingsValidationError("image file must not be empty");
  if (size > MAX_EVIDENCE_IMAGE_BYTES) {
    throw new SettingsValidationError("image file must be at most 10 MiB");
  }
  let header: Buffer;
  try {
    header = readHeader(realFile);
  } catch {
    throw new SettingsValidationError("image file could not be read");
  }
  if (!matchesMagic(extension, header)) {
    throw new SettingsValidationError("image content does not match its file extension");
  }
  const file = relative(realDir, realFile).split(sep).join("/");
  if (file.includes("#")) {
    throw new SettingsValidationError("image path must not contain '#'");
  }
  return file;
}

export function validateSubmittedEvidence(
  evidenceDir: string,
  evidence: FinishEvidence | undefined,
): ValidatedEvidence {
  const notes = evidence?.notes?.trim() ?? "";
  const submittedImages = evidence?.images ?? [];
  if (submittedImages.length === 0) {
    return { ...(notes.length > 0 ? { notes } : {}), images: [] };
  }
  try {
    mkdirSync(evidenceDir, { recursive: true });
  } catch {
    throw new SettingsValidationError("evidence directory is not available");
  }
  let realDir: string;
  try {
    realDir = realpathSync(evidenceDir);
  } catch {
    throw new SettingsValidationError("evidence directory is not available");
  }
  const seenFiles = new Set<string>();
  const images = submittedImages.map((image, index) => {
    const candidate = isAbsolute(image.path) ? resolve(image.path) : resolve(evidenceDir, image.path);
    try {
      const file = validateImagePath(realDir, candidate);
      if (seenFiles.has(file)) {
        throw new SettingsValidationError("duplicate image path");
      }
      seenFiles.add(file);
      return { file, caption: image.caption };
    } catch (error) {
      const message = error instanceof Error ? error.message : "invalid image";
      throw new SettingsValidationError(`evidence.images[${index}]: ${message}`);
    }
  });
  return { ...(notes.length > 0 ? { notes } : {}), images };
}

export function saveEvidenceManifest(evidenceDir: string, manifest: EvidenceManifest): void {
  mkdirSync(evidenceDir, { recursive: true });
  const stored: EvidenceManifest = {
    headSha: manifest.headSha,
    ...(manifest.notes && manifest.notes.trim().length > 0 ? { notes: manifest.notes } : {}),
    images: manifest.images,
  };
  writeFileSync(join(evidenceDir, EVIDENCE_MANIFEST_FILE), JSON.stringify(stored), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function clearEvidenceManifest(evidenceDir: string): void {
  try {
    unlinkSync(join(evidenceDir, EVIDENCE_MANIFEST_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function loadEvidenceManifest(evidenceDir: string, headSha: string): EvidenceManifest | null {
  let raw: string;
  try {
    raw = readFileSync(join(evidenceDir, EVIDENCE_MANIFEST_FILE), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.headSha !== headSha || !Array.isArray(record.images)) return null;
  const images: EvidenceImage[] = [];
  for (const entry of record.images) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const image = entry as Record<string, unknown>;
    if (typeof image.file !== "string" || image.file.trim().length === 0) return null;
    if (typeof image.caption !== "string") return null;
    images.push({ file: image.file, caption: image.caption });
  }
  const notes =
    typeof record.notes === "string" && record.notes.trim().length > 0 ? record.notes : undefined;
  return { headSha, ...(notes ? { notes } : {}), images };
}

export function resolveEvidenceImages(
  evidenceDir: string,
  images: EvidenceImage[],
): ResolvedEvidenceImage[] {
  if (images.length === 0) return [];
  let realDir: string;
  try {
    realDir = realpathSync(evidenceDir);
  } catch {
    return [];
  }
  const resolved: ResolvedEvidenceImage[] = [];
  for (const image of images) {
    if (isAbsolute(image.file)) continue;
    const candidate = resolve(evidenceDir, image.file);
    try {
      const file = validateImagePath(realDir, candidate);
      resolved.push({ file, caption: image.caption, absolutePath: join(realDir, file) });
    } catch {
      // Ignore images that were removed or changed after the finish snapshot.
    }
  }
  return resolved;
}

export function removeEvidenceDir(evidenceDir: string): void {
  rmSync(evidenceDir, { recursive: true, force: true });
}
