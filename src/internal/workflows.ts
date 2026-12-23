import { inOrder, stepUsesAnAgent, type WorkflowDeclaration } from '@jive-sh/workflow-platform';
import { Effect, Option, Result } from 'effect';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { localPlatform } from './local-platform';
import { isWorkflowSlug, slugOf, type DaemonMessage, type WorkflowGraph } from './wire';

const MAX_WORKFLOW_MESSAGE_BYTES = 64 * 1024;

function workflowGraph(declaration: WorkflowDeclaration): WorkflowGraph {
  const steps = declaration.steps();
  const edges = declaration.graph === undefined ? inOrder(steps) : declaration.graph();
  return {
    name: declaration.name, description: declaration.description,
    steps: steps.map(step => ({
      name: step.name, description: step.description, kind: stepUsesAnAgent(step) ? 'agentic' : 'code',
      workflow: step.workflow === undefined ? null : step.workflow,
    })),
    edges: edges.map(({ from, to, when }) => ({ from, to, when })),
  };
}

/** An external event is part of its workflow's definition. Internal starts, timers and step payloads stay private. */
export interface WorkflowEvent {
  readonly workflow: string;
  readonly event: string;
  readonly description: string;
  /** The fields it takes, described as they stand now. */
  readonly schema: () => Promise<Record<string, unknown>>;
  readonly validate?: (fields: Record<string, unknown>) => void;
  readonly submit: (input: { fields: Record<string, unknown>; requestId: string; arrived: number }) => Promise<unknown>;
}

export interface WorkflowHost {
  readonly platform: ReturnType<typeof localPlatform>;
  readonly events: readonly WorkflowEvent[];
}
const id = z.string().trim().min(1).max(256);
const request = z.strictObject({
  type: z.literal('workflowRequest'), id, workflow: z.string().refine(isWorkflowSlug),
  operation: z.enum(['describe', 'getTask', 'listTasks', 'submitEvent']),
  // `direct` marks a client that may submit events. The hub sends it for one with direct access, and leaves it out for one that only reads.
  clientId: id, direct: z.literal(true).optional(), args: z.record(z.string(), z.unknown()),
});
export type WorkflowRequest = z.infer<typeof request>;
const submission = z.strictObject({
  event: id, fields: z.record(z.string(), z.unknown()), requestId: id,
});
class Unavailable extends Error {}
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// JSON objects have no field order. Array order, including the order of submitted records, is significant.
const canonical = (input: unknown): string => JSON.stringify(input, (_key, value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : value);

/**
 * The workflows this daemon offers over the hub, each by its slug: the hub routes a request here by this machine's key,
 * and shows each workflow to people as `<machine ID>.<slug>`. `machineKey` scopes the submission keys to this machine.
 */
export function workflowDirectory(machineKey: string, hosts: readonly WorkflowHost[]) {
  const entries = hosts.flatMap(({ platform, events }) => platform.steps.declaredWorkflows()
    .filter(d => !d.system && isWorkflowSlug(slugOf(d.name)))
    .map(d => ({
      entry: { workflow: slugOf(d.name), name: d.name, description: d.description },
      platform, events: events.filter(e => e.workflow === d.name),
    })));
  // A new declaration with the same slug must not silently take over an existing one.
  const unique = entries.filter(a => entries.filter(b => b.entry.workflow === a.entry.workflow).length === 1);
  const catalog = unique.map(w => w.entry);

  // Graphs are for the dashboard only. A bad declaration or an oversized graph must not hide the MCP catalog.
  const catalogMessage = (graphOnly: () => ReadonlyArray<WorkflowDeclaration> = () => []): string => {
    const message = { type: 'workflowCatalog', workflows: catalog } as const;
    const encoded = Result.try(() => {
      const declarations = [...hosts.flatMap(({ platform }) => platform.steps.declaredWorkflows()), ...graphOnly()];
      const graphs = declarations.filter(d => !d.system).map(workflowGraph);
      return JSON.stringify({ ...message, graphs } satisfies DaemonMessage);
    });
    return Result.isSuccess(encoded) && Buffer.byteLength(encoded.success) <= MAX_WORKFLOW_MESSAGE_BYTES
      ? encoded.success : JSON.stringify(message);
  };

  const execute = async (input: WorkflowRequest) => {
    const { workflow, args, operation, clientId, direct } = request.parse(input);
    const host = unique.find(w => w.entry.workflow === workflow);
    if (!host) throw new Unavailable('Unknown or ambiguous workflow on this machine.');
    const { entry, platform, events } = host;
    if (operation === 'describe') {
      z.strictObject({}).parse(args);
      return { name: entry.name, description: entry.description, events: await Promise.all(events.map(async ({ event, description, schema }) =>
        ({ event, description, schema: await schema() }))) };
    }
    if (operation === 'submitEvent') {
      if (!direct) throw new Unavailable('This client can only read workflows.');
      const { event, fields, requestId } = submission.parse(args);
      const matches = events.filter(e => e.event === event);
      if (matches.length !== 1) throw new Unavailable('Unknown workflow event.');
      const definition = matches[0]!;
      const stable = key(machineKey, clientId, requestId);
      definition.validate?.(fields);
      const maybeArrived = await Effect.runPromise(platform.bindEvent({
        request: stable, fingerprint: key(workflow, event, canonical(fields)),
      }));
      if (Option.isNone(maybeArrived)) throw new Unavailable('Request ID already bound to a different submission.');
      return definition.submit({ fields, requestId: stable, arrived: maybeArrived.value });
    }
    const filter = operation === 'getTask' ? z.strictObject({ task: id }).parse(args)
      : z.strictObject({ limit: z.int().min(1).max(100).default(25) }).parse(args);
    const tasks = await Effect.runPromise(platform.tasks.taskSummaries({ workflow: entry.name }));
    // Don't serialize notes, raw prompts, local paths or agent inputs.
    const summary = (t: typeof tasks[number]) => ({
      task: String(t.id), status: t.status, tries: t.tries, since: t.since,
    });
    if ('task' in filter) {
      const task = tasks.find(t => String(t.id) === filter.task);
      if (!task) throw new Unavailable('No such task in this workflow.');
      return summary(task);
    }
    return tasks.slice().sort((a, b) => b.since - a.since || b.id - a.id).slice(0, filter.limit).map(summary);
  };
  return { catalog, catalogMessage, execute };
}

/** Confine failures and local diagnostics to the daemon. Correlate replies on the same authenticated socket. */
export async function workflowReply(directory: ReturnType<typeof workflowDirectory>, input: unknown) {
  const decoded = request.safeParse(input);
  if (!decoded.success) return;
  const header = { type: 'workflowResult', id: decoded.data.id } as const;
  try {
    const value = await directory.execute(decoded.data);
    const result = { ...header, ok: true, value } as const;
    if (value !== undefined && Buffer.byteLength(JSON.stringify(result)) <= MAX_WORKFLOW_MESSAGE_BYTES) return result;
    return { ...header, ok: false, error: 'Workflow result too large or unavailable.' } as const;
  } catch (error) {
    const reason = error instanceof Unavailable ? error.message : error instanceof z.ZodError ? 'Invalid request arguments.'
      : 'Workflow could not confirm the request. Retry with the same requestId and fields.';
    return { ...header, ok: false, error: reason } as const;
  }
}
