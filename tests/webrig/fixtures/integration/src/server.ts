import express from "express";
import { startSync } from "./jobs/sync";

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true }));
app.listen(3000, () => startSync());
