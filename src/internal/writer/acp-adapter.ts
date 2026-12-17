/**
 * The Agent Client Protocol adapters skill-sync ships as dependencies (package.json `dependencies`), so a machine needs no
 * install of its own for the agent harness (`comment-watch/harness`) to drive a subscription. Each runs from skill-sync's
 * own install on the user's Node.js.
 */
import { Option } from 'effect';
import { findCommand, findDependencyScript, pathVariableFor } from '../agents/command';
import type { AcpLaunch } from './interface';

/** Each adapter: its npm package, and the command its `bin` names. */
export const ACP_ADAPTERS = {
  claude: { packageName: '@agentclientprotocol/claude-agent-acp', command: 'claude-agent-acp' },
  codex: { packageName: '@agentclientprotocol/codex-acp', command: 'codex-acp' },
} as const;

/**
 * `adapter` started on node, found where the user's terminal finds it though the service manager's PATH lacks it, with
 * `env` and a PATH that has node's folder first (`pathVariableFor`). None where skill-sync's install lacks the adapter or
 * no node is found.
 */
export const acpAdapterLaunch = (input: {
  readonly adapter: (typeof ACP_ADAPTERS)[keyof typeof ACP_ADAPTERS];
  readonly home: string;
  readonly env: Readonly<Record<string, string>>;
}): Option.Option<AcpLaunch> =>
  Option.zipWith(
    findDependencyScript(input.adapter),
    Option.fromUndefinedOr(findCommand({ name: 'node', home: input.home })),
    (script, node) => ({ command: node, args: [script], env: { ...input.env, PATH: pathVariableFor(node) } }),
  );
