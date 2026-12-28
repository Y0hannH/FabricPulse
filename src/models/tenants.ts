import type { Tenant } from './types';

/** Names as shown in the tenant pickers: nothing keeps two tenants from sharing a
 *  name, so those that do get the start of their GUID appended. */
export function withDistinctNames(tenants: Tenant[]): Tenant[] {
  const key = (name: string) => name.trim().toLowerCase();
  return tenants.map((tenant) => {
    const twins = tenants.filter((t) => key(t.name) === key(tenant.name));
    if (twins.length === 1) return tenant;
    const short = tenant.tenantId.slice(0, 8);
    const unique = twins.filter((t) => t.tenantId.startsWith(short)).length === 1;
    return { ...tenant, name: `${tenant.name} (${unique ? short : tenant.tenantId})` };
  });
}
