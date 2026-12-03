import { ForbiddenError } from '@mergecrew/domain';
import { installationAuthorizer } from './installation-authorizer';

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';

function fakePrisma(bindings: Array<{ organizationId: string; installationId: string }>) {
  const scopes: string[] = [];
  return {
    scopes,
    withTenant: async (orgId: string, fn: (tx: any) => Promise<any>) => {
      scopes.push(orgId);
      return fn({
        orgGithubInstallation: {
          findFirst: async ({ where }: any) =>
            bindings.some(
              (b) => b.organizationId === orgId && b.organizationId === where.organizationId && b.installationId === where.installationId,
            )
              ? { id: 'b' }
              : null,
        },
      });
    },
  };
}

describe('installationAuthorizer (API GitHub providers)', () => {
  const prisma = fakePrisma([{ organizationId: ORG_A, installationId: '187802178' }]);

  it('allows the org that owns the installation', async () => {
    await expect(installationAuthorizer(prisma as any, ORG_A)('187802178')).resolves.toBeUndefined();
    expect(prisma.scopes.at(-1)).toBe(ORG_A);
  });

  it("403s another org, an unknown id and malformed ids", async () => {
    await expect(installationAuthorizer(prisma as any, ORG_B)('187802178')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(installationAuthorizer(prisma as any, ORG_A)('1')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(installationAuthorizer(prisma as any, ORG_A)('manual')).rejects.toBeInstanceOf(ForbiddenError);
  });
});
