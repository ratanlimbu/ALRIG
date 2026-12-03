import express from "express";
import customers from "./routes/customers";
import { errorMap } from "./errors";

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/api", customers);
app.use(errorMap);
app.listen(3000);
