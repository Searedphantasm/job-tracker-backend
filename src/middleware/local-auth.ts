import type { NextFunction, Request, Response } from "express";

export function createLocalAuthMiddleware(appAuthKey: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "OPTIONS") {
      next();
      return;
    }

    const token = req.header("x-local-auth");

    if (token !== appAuthKey) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }

    next();
  };
}
