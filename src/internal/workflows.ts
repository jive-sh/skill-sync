import { inOrder, stepUsesAnAgent, type WorkflowDeclaration } from '@jive-sh/workflow-platform';
import type { ActivityMeasurements, ActivityRuntime, ActivityWorkflow } from 'skill-sync-managed-runtime/activity';
import { Array as EffectArray, Effect, Option, Predicate, Result, Schema } from 'effect';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { localPlatform } from './local-platform';
import { isWorkflowSlug, slugOf, type DaemonMessage, type WorkflowGraph } from './wire';

const MAX_WORKFLOW_MESSAGE_BYTES = 64 * 1024;

function workflowGraph(declaration: WorkflowDeclaration): WorkflowGraph {
  const steps = declaration.steps();
  const edges = Option.match(Option.fromUndefinedOr(declaration.graph), {
    onNone: () => inOrder(steps),
    onSome: (buildGraph) => buildGraph.call(declaration),
  });
  return {
    name: declaration.name, description: declaration.description,
    steps: steps.map(step => ({
      name: step.name, description: step.description, kind: stepUsesAnAgent(step) ? 'agentic' : 'code',
      workflow: Option.getOrNull(Option.fromUndefinedOr(step.workflow)),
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
  Predicate.isObject(value) && !Array.isArray(value)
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
      return JSON.stringify({ ...message, graphs, workflowActivity: true } satisfies DaemonMessage);
    });
    return Result.isSuccess(encoded) && Buffer.byteLength(encoded.success) <= MAX_WORKFLOW_MESSAGE_BYTES
      ? encoded.success : JSON.stringify(message);
  };

  const execute = async (input: WorkflowRequest) => {
    const { workflow, args, operation, clientId, direct } = request.parse(input);
    const maybeHost = EffectArray.findFirst(unique, (w) => w.entry.workflow === workflow);
    if (Option.isNone(maybeHost)) throw new Unavailable('Unknown or ambiguous workflow on this machine.');
    const { entry, platform, events } = maybeHost.value;
    if (operation === 'describe') {
      z.strictObject({}).parse(args);
      return { name: entry.name, description: entry.description, events: await Promise.all(events.map(async ({ event, description, schema }) =>
        ({ event, description, schema: await schema() }))) };
    }
    if (operation === 'submitEvent') {
      if (!direct) throw new Unavailable('This client can only read workflows.');
      const { event, fields, requestId } = submission.parse(args);
      const matches = events.filter(e => e.event === event);
      const maybeDefinition = matches.length === 1 ? EffectArray.head(matches) : Option.none();
      if (Option.isNone(maybeDefinition)) throw new Unavailable('Unknown workflow event.');
      const definition = maybeDefinition.value;
      const stable = key(machineKey, clientId, requestId);
      const maybeValidate = Option.fromUndefinedOr(definition.validate);
      if (Option.isSome(maybeValidate)) maybeValidate.value(fields);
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
      const maybeTask = EffectArray.findFirst(tasks, (t) => String(t.id) === filter.task);
      if (Option.isNone(maybeTask)) throw new Unavailable('No such task in this workflow.');
      return summary(maybeTask.value);
    }
    return tasks.slice().sort((a, b) => b.since - a.since || b.id - a.id).slice(0, filter.limit).map(summary);
  };
  const activityMessage = async (input: unknown, graphOnly?: WorkflowHost['platform']): Promise<string | undefined> => {
    if (!Schema.is(ActivityRequest)(input)) return Option.getOrUndefined(Option.none());
    const { id, workflow } = input;
    const unavailable = JSON.stringify({ type: 'workflowActivityUnavailable', id } satisfies DaemonMessage);
    const platforms = [
      ...hosts.map(host => host.platform),
      ...Option.toArray(Option.fromUndefinedOr(graphOnly)),
    ];
    const matches = platforms.flatMap(platform => platform.steps.declaredWorkflows()
      .filter(d => !d.system && d.name === workflow).map(declaration => ({ platform, declaration })));
    const maybeMatch = matches.length === 1 ? EffectArray.head(matches) : Option.none();
    if (Option.isNone(maybeMatch)) return unavailable;
    const { platform, declaration } = maybeMatch.value;
    const result = await Effect.runPromiseExit(platform.activity(declaration));
    if (result._tag === 'Failure') return unavailable;
    return Option.getOrElse(activityFrameOption({ id, ...result.value }), () => unavailable);
  };
  return { catalog, catalogMessage, activityMessage, execute };
}

const ActivityRequest = Schema.Struct({
  type: Schema.Literal('workflowActivityRequest'),
  id: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  workflow: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
});

/** Cap only task details. Counts and historical distributions always describe all records. */
export function activityFrameOption({ id, workflow, runtime }: { id: string; workflow: ActivityWorkflow; runtime: ActivityRuntime }): Option.Option<string> {
  const encode = (runtime: ActivityRuntime) => JSON.stringify({ type: 'workflowActivity', id, workflow, runtime } satisfies DaemonMessage);
  const full = encode(runtime);
  if (Buffer.byteLength(full) <= MAX_WORKFLOW_MESSAGE_BYTES) return Option.some(full);
  for (const limit of [100, 25, 5, 1, 0]) {
    const shorten = (value: ActivityMeasurements): ActivityMeasurements => {
      let next: ActivityMeasurements = value;
      const maybeRunning = Option.filter(Option.fromNullishOr(value.running), (list) => list.length > limit);
      if (Option.isSome(maybeRunning)) {
        const running = maybeRunning.value;
        next = {
          ...next,
          running: running.slice(0, limit),
          runningCount: Option.getOrElse(Option.fromNullishOr(value.runningCount), () => running.length),
        };
      }
      const maybeQueued = Option.filter(Option.fromNullishOr(value.queued), (list) => list.length > limit);
      if (Option.isSome(maybeQueued)) {
        const queued = maybeQueued.value;
        next = {
          ...next,
          queued: queued.slice(0, limit),
          queuedCount: Option.getOrElse(Option.fromNullishOr(value.queuedCount), () => queued.length),
        };
      }
      return next;
    };
    const group = (items: ActivityRuntime['steps']) =>
      Object.fromEntries(Object.entries(items).map(([key, value]) => [key, shorten(value)]));
    const baseRuntime: ActivityRuntime = {
      ...runtime,
      workflow: shorten(runtime.workflow),
      steps: group(runtime.steps),
      edges: group(runtime.edges),
    };
    const maybeEnds = Option.fromNullishOr(runtime.ends);
    const frame = encode(Option.isSome(maybeEnds) ? { ...baseRuntime, ends: group(maybeEnds.value) } : baseRuntime);
    if (Buffer.byteLength(frame) <= MAX_WORKFLOW_MESSAGE_BYTES) return Option.some(frame);
  }
  return Option.none();
}

/** Cap only task details. Counts and historical distributions always describe all records. */
export function activityFrame(input: { id: string; workflow: ActivityWorkflow; runtime: ActivityRuntime }): string | undefined {
  return Option.getOrUndefined(activityFrameOption(input));
}

/** Confine failures and local diagnostics to the daemon. Correlate replies on the same authenticated socket. */
export async function workflowReply(directory: ReturnType<typeof workflowDirectory>, input: unknown) {
  const decoded = request.safeParse(input);
  if (!decoded.success) return Option.getOrUndefined(Option.none());
  const header = { type: 'workflowResult', id: decoded.data.id } as const;
  try {
    const value = await directory.execute(decoded.data);
    const result = { ...header, ok: true, value } as const;
    if (Option.isSome(Option.fromUndefinedOr(value)) && Buffer.byteLength(JSON.stringify(result)) <= MAX_WORKFLOW_MESSAGE_BYTES) return result;
    return { ...header, ok: false, error: 'Workflow result too large or unavailable.' } as const;
  } catch (error) {
    const reason = error instanceof Unavailable ? error.message : error instanceof z.ZodError ? 'Invalid request arguments.'
      : 'Workflow could not confirm the request. Retry with the same requestId and fields.';
    return { ...header, ok: false, error: reason } as const;
  }
}
