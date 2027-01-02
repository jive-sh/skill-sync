import { Option } from 'effect';

/** What was marked a moment ago, for as long as a window lasts: each mark forgets every one older than that, so none is kept on. */
export class Recent {
  private readonly at = new Map<string, number>();

  /** `window` is in the unit the clock given to each call counts in. */
  constructor(private readonly window: number) {}

  mark(input: { readonly item: string; readonly now: number }): void {
    for (const [item, at] of this.at) if (at <= input.now - this.window) this.at.delete(item);
    this.at.set(input.item, input.now);
  }

  isRecent(input: { readonly item: string; readonly now: number }): boolean {
    return Option.exists(Option.fromUndefinedOr(this.at.get(input.item)), (at) => at > input.now - this.window);
  }

  forget(item: string): void {
    this.at.delete(item);
  }

  /** How many are kept now. */
  get size(): number {
    return this.at.size;
  }
}
