import type { NextFunction, Request, Response } from "express";

// Maps a thrown error to the API error body, with the request's correlation id.
export function errorMap(err: { code?: string }, req: Request, res: Response, _next: NextFunction): void {
  res.status(500).json({ code: err.code ?? "INTERNAL", correlationId: req.get("x-correlation-id") });
}
