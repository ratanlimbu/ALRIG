import express from "express";
import { getCustomer } from "@contract/routes";
import { scheduleNightly } from "./jobs/nightly";

const app = express();
app.get(getCustomer.path, (req, res) => res.json({ id: req.params.id, name: "Contoso" }));
app.listen(3000, () => scheduleNightly());
