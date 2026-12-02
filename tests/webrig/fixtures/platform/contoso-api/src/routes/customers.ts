import { Router } from "express";
import * as store from "../shared-state/store";
import { scopeOf } from "../auth/scope";

const customers = Router();

customers.get("/customers/:id", async (req, res) => {
  const { tenantId, companyId } = scopeOf(req);
  res.json(await store.get(`customer:${tenantId}:${companyId}:${req.params.id}`));
});

customers.get("/customers/:id/invoices", async (req, res) => {
  const { tenantId } = scopeOf(req);
  res.json(await store.get(`invoices:${tenantId}:${req.params.id}`));
});

customers.delete("/customers/:id", async (req, res) => {
  const { tenantId, companyId } = scopeOf(req);
  await store.set(`customer:${tenantId}:${companyId}:${req.params.id}`, "");
  res.status(204).end();
});

export default customers;
