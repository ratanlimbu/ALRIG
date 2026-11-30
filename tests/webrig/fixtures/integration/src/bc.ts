const base = process.env.BC_BASE_URL ?? "";

export async function listCustomers(companyId: string, token: string) {
  const res = await fetch(`${base}/api/v2.0/companies(${companyId})/customers`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.json();
}
