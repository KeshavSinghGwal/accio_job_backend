export type RealtimeEvent = Record<string, unknown> & { type: string; order_id: string };
export type Subscriber = (event: RealtimeEvent) => void;

/** In-process pub/sub keyed by order id. SSE handlers register one subscriber each. */
export class RealtimeBroker {
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  subscribe(orderId: string, subscriber: Subscriber): () => void {
    let set = this.subscribers.get(orderId);
    if (!set) {
      set = new Set();
      this.subscribers.set(orderId, set);
    }
    set.add(subscriber);

    return () => {
      const current = this.subscribers.get(orderId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) this.subscribers.delete(orderId);
    };
  }

  publish(orderId: string, event: RealtimeEvent): void {
    const set = this.subscribers.get(orderId);
    if (!set) return;

    for (const subscriber of set) {
      try {
        subscriber(event);
      } catch {
        // A dead SSE socket must never break a status change or dispatch.
      }
    }
  }

  hasSubscribers(orderId: string): boolean {
    return (this.subscribers.get(orderId)?.size ?? 0) > 0;
  }

  subscriberCount(orderId: string): number {
    return this.subscribers.get(orderId)?.size ?? 0;
  }

  closeAll(): void {
    this.subscribers.clear();
  }
}
