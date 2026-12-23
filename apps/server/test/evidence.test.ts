import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  clearEvidenceManifest,
  EVIDENCE_MANIFEST_FILE,
  loadEvidenceManifest,
  MAX_EVIDENCE_IMAGE_BYTES,
  removeEvidenceDir,
  resolveEvidenceImages,
  saveEvidenceManifest,
  validateSubmittedEvidence,
} from "../src/factory/evidence";
import { cleanupPath, makeTempBase } from "./test-helpers";

const headSha = "a".repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF = Buffer.from("GIF89a");

let base: string;

function writeImage(path: string, bytes: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

beforeAll(() => {
  base = makeTempBase("crispy-evidence-");
});

afterAll(async () => {
  await cleanupPath(base);
});

describe("submitted PR evidence validation", () => {
  test("accepts supported images and normalizes relative paths and notes", () => {
    const dir = join(base, "valid");
    writeImage(join(dir, "shots", "shot-1.webp"), WEBP);
    writeImage(join(dir, "shot-2.png"), PNG);
    writeImage(join(dir, "shot-3.jpg"), JPEG);
    writeImage(join(dir, "shot-4.gif"), GIF);

    const validated = validateSubmittedEvidence(dir, {
      notes: "  Ran bun test\nAll passed  ",
      images: [
        { path: "shots/shot-1.webp", caption: "Main view" },
        { path: join(dir, "shot-2.png"), caption: "Absolute inside" },
        { path: "shot-3.jpg", caption: "Jpg" },
        { path: "shot-4.gif", caption: "Gif" },
      ],
    });

    expect(validated).toEqual({
      notes: "Ran bun test\nAll passed",
      images: [
        { file: "shots/shot-1.webp", caption: "Main view" },
        { file: "shot-2.png", caption: "Absolute inside" },
        { file: "shot-3.jpg", caption: "Jpg" },
        { file: "shot-4.gif", caption: "Gif" },
      ],
    });
    expect(validateSubmittedEvidence(join(base, "empty"), undefined)).toEqual({ images: [] });
    expect(validateSubmittedEvidence(join(base, "empty"), { notes: "   " })).toEqual({ images: [] });
  });

  test("rejects path traversal, absolute paths outside, and symlink escapes", () => {
    const dir = join(base, "escape");
    mkdirSync(dir, { recursive: true });
    const outside = join(base, "escape-outside.png");
    writeImage(outside, PNG);

    expect(() =>
      validateSubmittedEvidence(dir, {
        images: [{ path: "../escape-outside.png", caption: "Traversal" }],
      }),
    ).toThrow("inside the evidence directory");
    expect(() =>
      validateSubmittedEvidence(dir, {
        images: [{ path: outside, caption: "Absolute outside" }],
      }),
    ).toThrow("inside the evidence directory");

    const link = join(dir, "linked.png");
    let linked = false;
    try {
      symlinkSync(outside, link, "file");
      linked = true;
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
    if (linked) {
      expect(() =>
        validateSubmittedEvidence(dir, {
          images: [{ path: "linked.png", caption: "Symlink escape" }],
        }),
      ).toThrow("inside the evidence directory");
    }
  });

  test("rejects image filenames containing # and duplicate image paths", () => {
    const dir = join(base, "hash-and-dupes");
    writeImage(join(dir, "shot#1.webp"), WEBP);
    writeImage(join(dir, "shot.webp"), WEBP);

    expect(() =>
      validateSubmittedEvidence(dir, {
        images: [{ path: "shot#1.webp", caption: "Hash" }],
      }),
    ).toThrow("must not contain '#'");
    expect(() =>
      validateSubmittedEvidence(dir, {
        images: [
          { path: "shot.webp", caption: "First" },
          { path: "./shot.webp", caption: "Duplicate" },
        ],
      }),
    ).toThrow("duplicate image path");
  });

  test("rejects unsupported extensions, bad magic bytes, empty files, directories, and oversized files", () => {
    const dir = join(base, "invalid-files");
    writeImage(join(dir, "note.txt"), PNG);
    writeImage(join(dir, "bad.png"), Buffer.from("not a png"));
    writeImage(join(dir, "mismatch.jpg"), PNG);
    writeImage(join(dir, "empty.gif"), Buffer.alloc(0));
    mkdirSync(join(dir, "folder.png"), { recursive: true });

    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "note.txt", caption: "x" }] }),
    ).toThrow("unsupported image type");
    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "bad.png", caption: "x" }] }),
    ).toThrow("does not match its file extension");
    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "mismatch.jpg", caption: "x" }] }),
    ).toThrow("does not match its file extension");
    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "empty.gif", caption: "x" }] }),
    ).toThrow("must not be empty");
    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "folder.png", caption: "x" }] }),
    ).toThrow("regular file");

    const oversized = join(dir, "huge.png");
    writeImage(oversized, PNG);
    const fd = openSync(oversized, "r+");
    try {
      ftruncateSync(fd, MAX_EVIDENCE_IMAGE_BYTES + 1);
      writeSync(fd, PNG, 0, PNG.length, 0);
    } finally {
      closeSync(fd);
    }
    expect(() =>
      validateSubmittedEvidence(dir, { images: [{ path: "huge.png", caption: "x" }] }),
    ).toThrow("10 MiB");
  });

  test("binds manifests to headSha, resolves only valid images, and removes evidence dirs", () => {
    const dir = join(base, "manifest");
    writeImage(join(dir, "shot.webp"), WEBP);
    const manifest = {
      headSha,
      notes: "Verification report",
      images: [{ file: "shot.webp", caption: "UI" }],
    };

    saveEvidenceManifest(dir, manifest);
    expect(JSON.parse(readFileSync(join(dir, EVIDENCE_MANIFEST_FILE), "utf8"))).toEqual(manifest);
    expect(loadEvidenceManifest(dir, headSha)).toEqual(manifest);
    expect(loadEvidenceManifest(dir, "b".repeat(40))).toBeNull();

    const resolved = resolveEvidenceImages(dir, [
      { file: "shot.webp", caption: "UI" },
      { file: "../outside.webp", caption: "Escape" },
    ]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ file: "shot.webp", caption: "UI" });
    expect(resolved[0]?.absolutePath).toBeTruthy();

    clearEvidenceManifest(dir);
    expect(loadEvidenceManifest(dir, headSha)).toBeNull();
    clearEvidenceManifest(dir);

    saveEvidenceManifest(dir, manifest);
    removeEvidenceDir(dir);
    expect(existsSync(dir)).toBe(false);
  });
});
