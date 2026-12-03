export interface Scope {
  tenantId: string;
  companyId: string;
}

const companies = new Map<string, string>();

// Binds a request to its tenant and company.
export function scopeOf(req: { auth: Record<string, string> }): Scope {
  const claims = req.auth;
  return { tenantId: claims.tid, companyId: companies.get(claims.email) ?? "" };
}
