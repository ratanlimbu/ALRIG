// Binds a request to its tenant by the tenant id claim.
export function tenantOf(req: { auth: Record<string, string> }): { tenantId: string } {
  return { tenantId: req.auth.tid };
}
