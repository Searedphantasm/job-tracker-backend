import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { env } from "../config/env.js";

const MAX_RESUME_FILE_SIZE_BYTES = 25 * 1024 * 1024;

const allowedMimeTypesByExtension: Record<string, Set<string>> = {
  pdf: new Set(["application/pdf", "application/octet-stream"]),
  tex: new Set(["application/x-tex", "text/x-tex", "text/plain", "application/octet-stream"]),
  zip: new Set([
    "application/zip",
    "application/x-zip-compressed",
    "multipart/x-zip",
    "application/octet-stream",
  ]),
};

export type ResumeUploadFileInput = {
  originalName: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
};

export type StoredResumeFile = {
  storagePath: string;
  originalFileName: string;
  extension: "pdf" | "tex" | "zip";
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
};

export async function ensureResumeStorageDir(): Promise<void> {
  await fs.mkdir(env.resumeStorageDir, { recursive: true });
}

export function normalizeResumeList(input?: string[]): string[] {
  if (!input) {
    return [];
  }

  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const raw of input) {
    const cleaned = raw.trim().replace(/\s+/g, " ");

    if (!cleaned) {
      continue;
    }

    const key = cleaned.toLowerCase();

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    normalized.push(cleaned);
  }

  return normalized;
}

export function normalizeResumeStrategy(
  strategy: string | undefined,
  versionLabel: string | undefined,
): string {
  const normalizedStrategy = strategy?.trim();

  if (normalizedStrategy) {
    return normalizedStrategy;
  }

  const normalizedVersion = versionLabel?.trim();

  if (normalizedVersion) {
    return normalizedVersion;
  }

  return "General";
}

export async function storeResumeFile(args: {
  resumeId: string;
  file: ResumeUploadFileInput;
  previousStoragePath: string | null;
  overwrite: boolean;
}): Promise<StoredResumeFile> {
  validateResumeFile(args.file);

  await ensureResumeStorageDir();

  const extension = getValidatedExtension(args.file.originalName);

  if (args.previousStoragePath && !args.overwrite) {
    throw new Error("RESUME_FILE_EXISTS_CONFIRM_REQUIRED");
  }

  const relativePath = path.posix.join(args.resumeId, `${Date.now()}-${crypto.randomUUID()}.${extension}`);
  const absolutePath = resolveResumeStoragePath(relativePath);

  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, args.file.buffer);

  if (args.previousStoragePath && args.overwrite && args.previousStoragePath !== relativePath) {
    await removeStoredResumeFile(args.previousStoragePath);
  }

  return {
    storagePath: relativePath,
    originalFileName: sanitizeOriginalFileName(args.file.originalName),
    extension,
    mimeType: normalizeMimeType(args.file.mimeType, extension),
    sizeBytes: args.file.size,
    checksumSha256: crypto.createHash("sha256").update(args.file.buffer).digest("hex"),
  };
}

export async function removeStoredResumeFile(storagePath: string): Promise<void> {
  const absolutePath = resolveResumeStoragePath(storagePath);

  try {
    await fs.unlink(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export async function statStoredResumeFile(storagePath: string): Promise<{ absolutePath: string; sizeBytes: number }> {
  const absolutePath = resolveResumeStoragePath(storagePath);

  let stats;

  try {
    stats = await fs.stat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("RESUME_FILE_NOT_FOUND");
    }

    throw error;
  }

  if (!stats.isFile()) {
    throw new Error("RESUME_FILE_NOT_FOUND");
  }

  return {
    absolutePath,
    sizeBytes: stats.size,
  };
}

function validateResumeFile(file: ResumeUploadFileInput): void {
  if (!file || !file.buffer) {
    throw new Error("RESUME_FILE_REQUIRED");
  }

  if (file.size <= 0) {
    throw new Error("RESUME_FILE_EMPTY");
  }

  if (file.size > MAX_RESUME_FILE_SIZE_BYTES) {
    throw new Error("RESUME_FILE_TOO_LARGE");
  }

  const extension = getValidatedExtension(file.originalName);
  const normalizedMimeType = normalizeMimeType(file.mimeType, extension);

  if (!allowedMimeTypesByExtension[extension].has(normalizedMimeType)) {
    throw new Error("RESUME_FILE_TYPE_NOT_ALLOWED");
  }
}

function getValidatedExtension(originalName: string): "pdf" | "tex" | "zip" {
  const extension = path.extname(originalName).toLowerCase().replace(".", "");

  if (extension === "pdf" || extension === "tex" || extension === "zip") {
    return extension;
  }

  throw new Error("RESUME_FILE_TYPE_NOT_ALLOWED");
}

function resolveResumeStoragePath(storagePath: string): string {
  const normalized = storagePath.trim().replace(/\\/g, "/");

  if (!normalized || normalized.startsWith("/") || normalized.includes("..")) {
    throw new Error("INVALID_RESUME_FILE_PATH");
  }

  const baseDir = path.resolve(env.resumeStorageDir);
  const absolutePath = path.resolve(baseDir, normalized);
  const boundary = `${baseDir}${path.sep}`;

  if (absolutePath !== baseDir && !absolutePath.startsWith(boundary)) {
    throw new Error("INVALID_RESUME_FILE_PATH");
  }

  return absolutePath;
}

function sanitizeOriginalFileName(fileName: string): string {
  const cleaned = fileName
    .trim()
    .replace(/[\\/]/g, "-")
    .replace(/[^a-zA-Z0-9._\- ]/g, "_")
    .slice(0, 180);

  return cleaned || "resume-file";
}

function normalizeMimeType(mimeType: string, extension: "pdf" | "tex" | "zip"): string {
  const normalized = mimeType.trim().toLowerCase();

  if (!normalized) {
    if (extension === "pdf") {
      return "application/pdf";
    }

    if (extension === "tex") {
      return "text/plain";
    }

    return "application/zip";
  }

  return normalized;
}
