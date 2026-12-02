import { Router } from "express";
import * as cache from "../cache";
import { tenantOf } from "../auth";

const customers = Router();

customers.get("/customers", (req, res) => {
  const { tenantId } = tenantOf(req);
  res.json(cache.get(`customers:${tenantId}`) ?? []);
});

export default customers;
