const base = import.meta.env.VITE_BC_BASE_URL ?? "";

export async function listSalesOrders(companyId: string, token: string) {
  const res = await fetch(`${base}/api/v2.0/companies(${companyId})/salesOrders`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json();
}
