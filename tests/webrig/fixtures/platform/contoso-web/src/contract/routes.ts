export interface Route {
  method: string;
  path: string;
}

export function defineRoute(route: Route): Route {
  return route;
}

export const getCustomer = defineRoute({ method: "GET", path: "/customers/:id" });
export const listInvoices = defineRoute({ method: "GET", path: "/customers/:id/invoices" });
export const createOrder = defineRoute({ method: "POST", path: "/orders" });
