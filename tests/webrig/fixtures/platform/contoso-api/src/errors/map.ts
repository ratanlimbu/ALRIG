import type { NextFunction, Request, Response } from "express";
import { ErrorCode } from "@contract/errors";

// Maps a thrown error to the API error body.
export function errorMap(err: Error, _req: Request, res: Response, _next: NextFunction): void {
  if (err.message === "Customer not found") {
    res.status(404).json({ code: ErrorCode.CustomerNotFound, message: err.message });
    return;
  }
  res.status(500).json({ code: ErrorCode.Internal, correlationId: res.locals.correlationId });
}
