export interface Route {
  method: string;
  path: string;
}

export function defineRoute(route: Route): Route {
  return route;
}

export const getCustomer = defineRoute({ method: "GET", path: "/customers/:id" });
