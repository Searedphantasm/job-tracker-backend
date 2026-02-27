import type { NextFunction, Request, Response } from "express";
import multer from "multer";

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "RESUME_FILE_TOO_LARGE" });
      return;
    }

    res.status(400).json({ error: "INVALID_UPLOAD_PAYLOAD" });
    return;
  }

  console.error(error);
  res.status(500).json({ error: "INTERNAL_SERVER_ERROR" });
}
