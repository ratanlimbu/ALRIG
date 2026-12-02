import express from "express";
import customers from "./routes/customers";
import { errorMap } from "./errors/map";
import { scheduleNightly } from "./jobs/nightly";

const app = express();
app.use(express.json());
app.use("/api", customers);
app.use(errorMap);
app.listen(3000, () => scheduleNightly());
