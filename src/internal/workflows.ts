import { inOrder, stepUsesAnAgent, type WorkflowDeclaration } from '@jive-sh/workflow-platform';
import type { ActivityMeasurements, ActivityRuntime, ActivityWorkflow } from 'skill-sync-managed-runtime/activity';
import { Effect, Option, Predicate, Result, Schema, SchemaTransformation } from 'effect';
import { createHash } from 'node:crypto';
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

const Identifier = Schema.Trim.check(Schema.isBetweenLength(1, 256));
// Check the original object before Record copies its keys. Keep the previous wire treatment of __proto__.
const Parameters = Schema.declare((value): value is Record<string, unknown> => {
  if (!Predicate.isObject(value)) return false;
  const prototype = Reflect.getPrototypeOf(value);
  return prototype === Object.prototype || Predicate.isNull(prototype);
}).pipe(Schema.decodeTo(Schema.Record(Schema.String, Schema.Unknown), SchemaTransformation.transform({
  decode: ({ __proto__: _, ...fields }: Record<string, unknown>) => fields,
  encode: (fields: Record<string, unknown>) => fields,
})));
const WorkflowRequest = Schema.Struct({
  type: Schema.Literal('workflowRequest'), id: Identifier, workflow: Schema.String.check(Schema.makeFilter(isWorkflowSlug)),
  operation: Schema.Literals(['describe', 'getTask', 'listTasks', 'submitEvent']),
  // `direct` marks a client that may submit events. The hub sends it for one with direct access, and leaves it out for one that only reads.
  clientId: Identifier, direct: Schema.optionalKey(Schema.Literal(true)), args: Parameters,
});
export type WorkflowRequest = typeof WorkflowRequest.Type;
const decodeRequest = Schema.decodeUnknownResult(WorkflowRequest, { onExcessProperty: 'error' });

class Unavailable extends Error {}
const invalidArguments = () => new Unavailable('Invalid request arguments.');
function argumentDecoder<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' });
  return (input: unknown): S['Type'] => Result.getOrThrowWith(decode(input), invalidArguments);
}

// An empty Struct accepts any non-nullish value. A record with no possible values accepts only an empty object.
const NoArguments = Schema.Record(Schema.String, Schema.Never);
const describe = argumentDecoder(NoArguments);
const getTask = argumentDecoder(Schema.Struct({ task: Identifier }));
const listTasks = argumentDecoder(Schema.Struct({
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).pipe(Schema.withDecodingDefault(Effect.succeed(25))),
}));
const submitEvent = argumentDecoder(Schema.Struct({
  event: Identifier, fields: Parameters, requestId: Identifier,
}));

/** Describe the validated fields, including bounds applied after trimming, in the format clients receive. */
export function workflowEventFields<S extends Schema.ConstraintDecoder<Record<string, unknown>>>(fields: S) {
  return {
    validate: argumentDecoder(fields),
    schema: async () => ({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {},
      ...Schema.toJsonSchemaDocument(Schema.toType(fields), { onExcessProperty: 'error' }).schema,
    }),
  };
}
export const noEventFields = workflowEventFields(NoArguments);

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
      return JSON.stringify({ ...message, graphs, workflowActivity: true } satisfies DaemonMessage);
    });
    return Result.isSuccess(encoded) && Buffer.byteLength(encoded.success) <= MAX_WORKFLOW_MESSAGE_BYTES
      ? encoded.success : JSON.stringify(message);
  };

  const execute = async (input: WorkflowRequest) => {
    const { workflow, args, operation, clientId, direct } = Result.getOrThrowWith(decodeRequest(input), invalidArguments);
    const host = unique.find(w => w.entry.workflow === workflow);
    if (!host) throw new Unavailable('Unknown or ambiguous workflow on this machine.');
    const { entry, platform, events } = host;
    if (operation === 'describe') {
      describe(args);
      return { name: entry.name, description: entry.description, events: await Promise.all(events.map(async ({ event, description, schema }) =>
        ({ event, description, schema: await schema() }))) };
    }
    if (operation === 'submitEvent') {
      if (!direct) throw new Unavailable('This client can only read workflows.');
      const { event, fields, requestId } = submitEvent(args);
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
    const filter = operation === 'getTask' ? getTask(args) : listTasks(args);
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
  const activityMessage = async (input: unknown, graphOnly?: WorkflowHost['platform']) => {
    if (!Schema.is(ActivityRequest)(input)) return;
    const { id, workflow } = input;
    const unavailable = JSON.stringify({ type: 'workflowActivityUnavailable', id } satisfies DaemonMessage);
    const platforms = hosts.map(host => host.platform);
    if (graphOnly) platforms.push(graphOnly);
    const matches = platforms.flatMap(platform => platform.steps.declaredWorkflows()
      .filter(d => !d.system && d.name === workflow).map(declaration => ({ platform, declaration })));
    if (matches.length !== 1) return unavailable;
    const { platform, declaration } = matches[0]!;
    const result = await Effect.runPromiseExit(platform.activity(declaration));
    if (result._tag === 'Failure') return unavailable;
    return activityFrame({ id, ...result.value }) ?? unavailable;
  };
  return { catalog, catalogMessage, activityMessage, execute };
}

const ActivityRequest = Schema.Struct({
  type: Schema.Literal('workflowActivityRequest'),
  id: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  workflow: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
});

/** Cap only task details. Counts and historical distributions always describe all records. */
export function activityFrame({ id, workflow, runtime }: { id: string; workflow: ActivityWorkflow; runtime: ActivityRuntime }) {
  const encode = (runtime: ActivityRuntime) => JSON.stringify({ type: 'workflowActivity', id, workflow, runtime } satisfies DaemonMessage);
  const full = encode(runtime);
  if (Buffer.byteLength(full) <= MAX_WORKFLOW_MESSAGE_BYTES) return full;
  for (const limit of [100, 25, 5, 1, 0]) {
    const shorten = (value: ActivityMeasurements): ActivityMeasurements => ({
      ...value,
      ...(value.running && value.running.length > limit && { running: value.running.slice(0, limit), runningCount: value.runningCount ?? value.running.length }),
      ...(value.queued && value.queued.length > limit && { queued: value.queued.slice(0, limit), queuedCount: value.queuedCount ?? value.queued.length }),
    });
    const group = (items: ActivityRuntime['steps']) =>
      Object.fromEntries(Object.entries(items).map(([key, value]) => [key, shorten(value)]));
    const frame = encode({
      ...runtime, workflow: shorten(runtime.workflow), steps: group(runtime.steps), edges: group(runtime.edges),
      ...(runtime.ends && { ends: group(runtime.ends) }),
    });
    if (Buffer.byteLength(frame) <= MAX_WORKFLOW_MESSAGE_BYTES) return frame;
  }
  return undefined;
}

/** Confine failures and local diagnostics to the daemon. Correlate replies on the same authenticated socket. */
export async function workflowReply(directory: ReturnType<typeof workflowDirectory>, input: unknown) {
  const decoded = decodeRequest(input);
  if (Result.isFailure(decoded)) return;
  const header: { type: 'workflowResult'; id: string } = { type: 'workflowResult', id: decoded.success.id };
  try {
    const value = await directory.execute(decoded.success);
    const result = { ...header, ok: true, value } as const;
    if (value !== undefined && Buffer.byteLength(JSON.stringify(result)) <= MAX_WORKFLOW_MESSAGE_BYTES) return result;
    return { ...header, ok: false, error: 'Workflow result too large or unavailable.' } as const;
  } catch (error) {
    const reason = error instanceof Unavailable ? error.message
      : 'Workflow could not confirm the request. Retry with the same requestId and fields.';
    return { ...header, ok: false, error: reason } as const;
  }
}
