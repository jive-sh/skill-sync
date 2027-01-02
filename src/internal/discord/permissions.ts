/**
 * WHAT THE BOT MAY DO IN A CHANNEL, worked out as Discord does: the server's permissions of its roles, then the channel's
 * overwrites for @everyone, for its roles, and for itself. Discord gives permissions as decimal strings of 64-bit fields.
 * All pure, and free of anything Node has: the dashboard's invite link is built from what the bot needs.
 */

import { Array as EffectArray, Option } from 'effect';

/** The permissions the watch uses, as Discord's bits. */
export const DISCORD_PERMISSION = {
  ADMINISTRATOR: 1n << 3n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  MANAGE_MESSAGES: 1n << 13n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
} as const;

/** The invite includes the two management permissions used only to delete settled conversations. */
export const BOT_PERMISSIONS: bigint = Object.values(DISCORD_PERMISSION).filter((bit) => bit !== DISCORD_PERMISSION.ADMINISTRATOR).reduce((all, bit) => all | bit, 0n);

export interface Overwrite {
  readonly id: string;
  /** 0 a role, 1 a member. */
  readonly type: number;
  readonly allow: string;
  readonly deny: string;
}

/** The bot's permissions in a channel. @everyone's role has the server's id. */
export const channelPermissions = (input: {
  readonly guild: string;
  readonly member: { readonly id: string; readonly roles: ReadonlyArray<string> };
  readonly roles: ReadonlyArray<{ readonly id: string; readonly permissions: string }>;
  readonly overwrites: ReadonlyArray<Overwrite>;
}): bigint => {
  const { guild, member, roles, overwrites } = input;
  const held = roles.filter((r) => r.id === guild || member.roles.includes(r.id)).reduce((all, r) => all | BigInt(r.permissions), 0n);
  if ((held & DISCORD_PERMISSION.ADMINISTRATOR) !== 0n) return ~0n & ((1n << 64n) - 1n);
  const apply = (permissions: bigint, o: { readonly allow: bigint; readonly deny: bigint }) => (permissions & ~o.deny) | o.allow;
  const everyone = EffectArray.findFirst(overwrites, (o) => o.type === 0 && o.id === guild);
  const ofRoles = overwrites.filter((o) => o.type === 0 && o.id !== guild && member.roles.includes(o.id));
  const ofMember = EffectArray.findFirst(overwrites, (o) => o.type === 1 && o.id === member.id);
  const bits = (maybeOverwrite: Option.Option<Overwrite>) => Option.match(maybeOverwrite, {
    onNone: () => ({ allow: 0n, deny: 0n }),
    onSome: (o) => ({ allow: BigInt(o.allow), deny: BigInt(o.deny) }),
  });
  return [
    bits(everyone),
    ofRoles.reduce((all, o) => ({ allow: all.allow | BigInt(o.allow), deny: all.deny | BigInt(o.deny) }), { allow: 0n, deny: 0n }),
    bits(ofMember),
  ].reduce(apply, held);
};

/** Whether a set of permissions holds every one of some. */
export const holds = (input: { readonly permissions: bigint; readonly needed: bigint }): boolean => (input.permissions & input.needed) === input.needed;
