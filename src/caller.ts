import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { AuthUser } from '@tunako/nest';
import { appRolesOf, type Caller } from './documents.service';

/** The authenticated person plus what the kit's `AuthUser` does not carry: the raw bearer (to call Drive and the others as them) and `app_roles`. */
export const Me = createParamDecorator((_data: unknown, ctx: ExecutionContext): Caller => {
  const req = ctx
    .switchToHttp()
    .getRequest<{ user: AuthUser; headers: Record<string, string | undefined> }>();
  const bearer = req.headers.authorization ?? '';
  return { id: req.user.id, name: req.user.name, kind: req.user.kind, bearer, appRoles: appRolesOf(bearer) };
});
