import { Inject, Injectable } from '@nestjs/common';
import { Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { forbidden } from './util';

export type Level = 'reader' | 'commenter' | 'editor' | 'owner';

/**
 * Who may do what, answered by OpenFGA on Drive's `file` (Docs has no type of its own): `viewer`, `can_comment`,
 * `can_edit`, `owner`. Asked at every call and again at every WOPI request, never trusted from a token alone.
 */
@Injectable()
export class Access {
  readonly org: string;

  constructor(
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) cfg: TunakoConfig,
  ) {
    this.org = `organization:${cfg.org}`;
  }

  isAdmin = (userId: string) => this.fga.check(`user:${userId}`, 'admin', this.org);

  async requireAdmin(userId: string): Promise<void> {
    if (!(await this.isAdmin(userId))) forbidden('administrators only');
  }

  /** The best level the user has on the file, or null when they may not even view it. */
  async level(userId: string, fileId: string): Promise<Level | null> {
    const object = `file:${fileId}`;
    const user = `user:${userId}`;
    const [owner, edit, comment, view] = await this.fga.batchCheck(
      (['owner', 'can_edit', 'can_comment', 'viewer'] as const).map((relation) => ({
        user,
        relation,
        object,
      })),
    );
    if (owner) return 'owner';
    if (edit) return 'editor';
    if (comment) return 'commenter';
    return view ? 'reader' : null;
  }

  /** Whoever may create documents, by the admin's `whoCreates`: managers are the directors, HR and admins. */
  async mayCreate(userId: string, who: 'everyone' | 'managers' | 'admins'): Promise<boolean> {
    if (who === 'everyone') return true;
    const user = `user:${userId}`;
    if (await this.fga.check(user, 'admin', this.org)) return true;
    if (who === 'admins') return false;
    return (await this.fga.check(user, 'director', this.org)) || (await this.fga.check(user, 'hr', this.org));
  }

  /** May the user edit this Drive folder? (create a file in it, save as next to a document). */
  mayEditFolder = (userId: string, folderId: string) =>
    this.fga.check(`user:${userId}`, 'can_edit', `folder:${folderId}`);

  /** Which of these ids the user may view, in one round trip. */
  async viewable(userId: string, fileIds: string[]): Promise<Set<string>> {
    if (fileIds.length === 0) return new Set();
    const answers = await this.fga.batchCheck(
      fileIds.map((id) => ({ user: `user:${userId}`, relation: 'viewer', object: `file:${id}` })),
    );
    return new Set(fileIds.filter((_, i) => answers[i]));
  }
}
