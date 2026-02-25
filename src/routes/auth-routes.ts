import { Router } from "express";
import { z } from "zod";

export function createAuthRouter(appAuthKey: string): Router {
  const router = Router();

  router.post("/login", (req, res) => {
    const schema = z.object({ passcode: z.string().min(1) });
    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "INVALID_PAYLOAD" });
      return;
    }

    if (parsed.data.passcode !== appAuthKey) {
      res.status(401).json({ error: "INVALID_PASSCODE" });
      return;
    }

    res.json({ ok: true, token: appAuthKey });
  });

  return router;
}
