/**
 * HOW A DELIVERY REACHES AN AGENT: one interface every route implements, which Comment watch › Deliver comments › Tell
 * calls (`send.ts`). Which route a conversation takes is its dispatch experiment assignment (`experiment.ts`); the routes
 * themselves, each agent's concretion, are supplied where the watch is started (`service.ts`).
 */
import { Data, type Effect, type Option } from 'effect';
import type { ServiceUnavailable } from '../source/interface';
import type { KnownEvent, WatchStoreError } from '../store/interface';
import type { Run } from '../store/dispatch';
import type { Delivery } from '../t3';

/** Only a dedicated named Slack approval may carry an isolated prompt. Corrections have no action. */
export interface ApprovedTurn {
  readonly prompt: string;
  /** Pending means the same idempotent review can be checked again. Undefined selects the harness on the first check only. */
  readonly reviewAction?: {
    readonly key: string;
    /** A lost result may be reported, but it never authorizes another action. */
    readonly unconfirmed: string;
    readonly check: () => Promise<string | undefined | { readonly pending: true }>;
  };
}

/** One delivery to hand to an agent, as Tell has it. */
export interface DispatchTurn {
  readonly delivery: Delivery;
  readonly approval?: ApprovedTurn;
  /** The original comments the delivery holds. */
  readonly items: ReadonlyArray<KnownEvent>;
  /** The experiment run the delivery claims; none for a delivery of no routed comment (a worker approval or recovery). */
  readonly run: Option.Option<Run>;
  /** Whether the delivery claims a single turn: claimed once, so a retry checks the original turn instead of sending again. */
  readonly exclusive: boolean;
  /** Records the dispatch, immediately before anything leaves the watch. An exclusive run that was already claimed fails here. */
  readonly beforeSend: Effect.Effect<void, WatchStoreError>;
  /** Called when a turn that ran on its own ends, so Deliver runs again and collects its result. */
  readonly wake: () => void;
}

/** What became of a turn: handed over, still running, or drafted for the watch to post. */
export type Dispatched = Data.TaggedEnum<{
  /** The agent has the delivery and replies through `skill-sync reply` itself. */
  Accepted: {};
  /** The original turn has no result yet: Tell tries again when it is woken, or on its next turn. */
  Waiting: {};
  /** The agent's draft for the run's comment, which the watch binds to that comment, checks and posts as usual. */
  Drafted: { readonly text: string };
}>;
export const Dispatched = Data.taggedEnum<Dispatched>();

export interface IDispatcher {
  dispatch(turn: DispatchTurn): Effect.fn.Return<Dispatched, ServiceUnavailable | WatchStoreError>;
  /** Lets go of what the dispatcher kept for a delivery (a receipt), once Tell has recorded it as told. */
  release(delivery: string): void;
}

/** Every route a delivery can take on this machine. */
export interface DispatchRoutes {
  /** The experiment's variants that can run here, by name. */
  readonly variants: ReadonlyMap<string, IDispatcher>;
  /** The experiment's variants that cannot run here, each with why: new conversations use t3 in their place. */
  readonly unavailable: ReadonlyMap<string, string>;
}
