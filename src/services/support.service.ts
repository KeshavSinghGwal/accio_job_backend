import type { Config } from '../config.js';
import type { Db } from '../db/database.js';
import type { AuthUser } from '../lib/auth-types.js';
import { forbidden, notFound } from '../lib/errors.js';
import { haversineKm, round } from '../lib/geo.js';
import type { LocationStore } from '../location/location-store.js';
import { diagnoseDelay, type DelayDiagnosis } from './delay.service.js';
import type { OrderRow } from './order-types.js';
import type { OrderService } from './order.service.js';
import { getOrderRow, type OrderView } from './presenters.js';

export type SupportIntent = 'where_is_my_order' | 'why_is_it_late' | 'order_status' | 'no_order';

export interface SupportAnswer {
  answer: string;
  intent: SupportIntent;
  order_id: string | null;
  status: string | null;
  tools_used: string[];
  data: Record<string, unknown> | null;
  engine: string;
}

const ALL_STATUSES = ['PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

function formatSeconds(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds} seconds`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${minutes}m ${seconds}s`;
}

function etaSentence(view: OrderView): string {
  if (view.eta_seconds === null) return '';
  if (view.eta_seconds === 0) return '';
  const mins = Math.max(1, Math.ceil(view.eta_seconds / 60));
  return ` Current ETA is about ${mins} minute${mins === 1 ? '' : 's'}${view.eta_at ? ` (by ${view.eta_at})` : ''}.`;
}

function describeWhere(view: OrderView, diagnosis: DelayDiagnosis): string {
  switch (view.status) {
    case 'PAYMENT_PENDING':
      return `Order ${view.id} is PAYMENT_PENDING. Payment has not been confirmed yet, so it has not reached ${view.restaurant.name}.`;
    case 'PLACED':
      return `Order ${view.id} is PLACED and waiting for ${view.restaurant.name} to accept it.`;
    case 'ACCEPTED':
      return `Order ${view.id} is ACCEPTED by ${view.restaurant.name} and is being prepared.`;
    case 'READY': {
      if (!view.rider) {
        const tried = Number(diagnosis.evidence.offers_tried ?? 0);
        const hasOffer = Boolean(diagnosis.evidence.active_offer);
        return `Order ${view.id} is READY at ${view.restaurant.name}. No rider has accepted yet: ${
          hasOffer ? 'an offer is out to a nearby rider' : 'dispatch is looking for an available rider'
        } (${tried} offer${tried === 1 ? '' : 's'} sent so far).`;
      }
      const online = view.rider.online ? '' : ' Their location is currently stale.';
      return `Order ${view.id} is READY. Rider ${view.rider.name} has accepted it and is heading to ${view.restaurant.name}.${online}${etaSentence(view)}`;
    }
    case 'PICKED_UP': {
      if (!view.rider) return `Order ${view.id} is PICKED_UP and on the way.`;
      const online = view.rider.online ? '' : ' Their location is currently stale.';
      let distance = '';
      if (view.rider.lat !== null && view.rider.lng !== null) {
        const km = haversineKm(
          { lat: view.rider.lat, lng: view.rider.lng },
          { lat: view.delivery.lat, lng: view.delivery.lng },
        );
        distance = ` They are about ${round(km, 2)} km from the drop-off.`;
      }
      return `Order ${view.id} is PICKED_UP. Rider ${view.rider.name} is on the way to your drop-off.${distance}${online}${etaSentence(view)}`;
    }
    case 'DELIVERED':
      return `Order ${view.id} is DELIVERED (delivered at ${view.delivered_at}).`;
    case 'CANCELLED':
      return `Order ${view.id} is CANCELLED (${view.cancellation?.reason ?? 'no reason recorded'}).`;
    default:
      return `Order ${view.id} is ${view.status}.`;
  }
}

function describeLateness(view: OrderView, diagnosis: DelayDiagnosis): string {
  const eta = etaSentence(view);
  if (diagnosis.delayed) {
    return `Order ${view.id} is ${view.status} and is delayed by about ${formatSeconds(diagnosis.delay_seconds)}. ${diagnosis.summary}${eta}`;
  }
  if (diagnosis.reason === 'ON_TIME') {
    return `Order ${view.id} is DELIVERED. ${diagnosis.summary}`;
  }
  if (diagnosis.reason === 'CANCELLED') {
    return `Order ${view.id} is CANCELLED, so it is no longer in delivery. ${diagnosis.summary}`;
  }
  return `Order ${view.id} is not late right now. It is ${view.status}: ${diagnosis.summary}${eta}`;
}

/**
 * Grounded support agent.
 *
 * The default engine is a small tool-calling planner: it resolves the order,
 * calls the same read/diagnosis functions ops uses, and builds the answer from
 * their return values. When LLM_API_KEY is configured, an OpenAI-compatible
 * model runs a real tool loop over those functions and its answer is only
 * accepted if it called a tool and names the real status without contradicting
 * it. Anything else falls back to the deterministic answer.
 */
export class SupportService {
  private readonly db: Db;
  private readonly config: Config;
  private readonly locations: LocationStore;
  private readonly orders: OrderService;

  constructor(db: Db, config: Config, locations: LocationStore, orders: OrderService) {
    this.db = db;
    this.config = config;
    this.locations = locations;
    this.orders = orders;
  }

  async ask(actor: AuthUser, input: { question: string; order_id?: string }): Promise<SupportAnswer> {
    const question = input.question.trim();
    const order = this.resolveOrder(actor, input.order_id);

    if (!order) {
      return {
        answer:
          "I couldn't find an order on your account yet. Place an order first and I can tell you where it is or why it is running late.",
        intent: 'no_order',
        order_id: null,
        status: null,
        tools_used: [],
        data: null,
        engine: 'rules',
      };
    }

    const lower = question.toLowerCase();
    const intent: SupportIntent = /(late|delay|delayed|stuck|why.*(taking|long|time)|deri|kaha.*(hai|der))/.test(lower)
      ? 'why_is_it_late'
      : /(where|status|track|rider|eta|arriv|how long|kitni der|kab)/.test(lower)
        ? 'where_is_my_order'
        : 'order_status';

    const toolsUsed: string[] = [];
    const callGetOrder = () => {
      toolsUsed.push('get_order');
      return this.orders.getOrder(actor, order.id);
    };
    const callDiagnose = () => {
      toolsUsed.push('diagnose_delay');
      return diagnoseDelay(this.db, this.config, this.locations, order, Date.now());
    };
    const callTimeline = () => {
      toolsUsed.push('get_order_timeline');
      return this.orders.getTimeline(actor, order.id).slice(-15);
    };

    const view = callGetOrder();
    const diagnosis = callDiagnose();
    let timeline: Array<{ type: string; created_at: string }> | undefined;

    let answer: string;
    if (intent === 'why_is_it_late') {
      timeline = callTimeline().map((event) => ({ type: event.type, created_at: event.created_at }));
      answer = describeLateness(view, diagnosis);
    } else {
      answer = describeWhere(view, diagnosis);
      if (diagnosis.delayed) answer += ` It is currently delayed: ${diagnosis.summary}`;
    }

    let engine = 'rules';
    if (this.config.llmApiKey) {
      const llm = await this.tryLlm(actor, order.id, question, view.status, answer);
      if (llm) {
        answer = llm.answer;
        engine = 'llm';
        for (const name of llm.toolsUsed) {
          if (!toolsUsed.includes(name)) toolsUsed.push(name);
        }
      }
    }

    return {
      answer,
      intent,
      order_id: view.id,
      status: view.status,
      tools_used: toolsUsed,
      data: {
        order: view,
        diagnosis,
        ...(timeline ? { timeline } : {}),
      },
      engine,
    };
  }

  private resolveOrder(actor: AuthUser, orderId?: string): OrderRow | null {
    if (orderId) {
      const order = getOrderRow(this.db, orderId);
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');
      if (!this.orders.canView(actor, order)) throw forbidden('You do not have access to this order');
      return order;
    }

    const filter = this.scopeFilter(actor);
    const active = this.db
      .prepare(
        `SELECT * FROM orders ${filter.where ? `${filter.where} AND` : 'WHERE'} status NOT IN ('DELIVERED', 'CANCELLED')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(...filter.params) as OrderRow | undefined;
    if (active) return active;

    const latest = this.db
      .prepare(`SELECT * FROM orders ${filter.where} ORDER BY created_at DESC LIMIT 1`)
      .get(...filter.params) as OrderRow | undefined;
    return latest ?? null;
  }

  private scopeFilter(actor: AuthUser): { where: string; params: unknown[] } {
    if (actor.role === 'customer') return { where: 'WHERE customer_id = ?', params: [actor.id] };
    if (actor.role === 'restaurant') return { where: 'WHERE restaurant_id = ?', params: [actor.id] };
    if (actor.role === 'rider') return { where: 'WHERE assigned_rider_id = ?', params: [actor.id] };
    return { where: '', params: [] };
  }

  private async tryLlm(
    actor: AuthUser,
    orderId: string,
    question: string,
    actualStatus: string,
    fallbackAnswer: string,
  ): Promise<{ answer: string; toolsUsed: string[] } | null> {
    const toolsUsed: string[] = [];

    const runTool = (name: string, args: Record<string, unknown>): unknown => {
      const requested = typeof args.order_id === 'string' ? args.order_id : orderId;
      if (requested !== orderId) return { error: 'That order is not accessible in this conversation.' };

      if (name === 'get_order') {
        toolsUsed.push(name);
        return this.orders.getOrder(actor, orderId);
      }
      if (name === 'diagnose_delay') {
        const row = getOrderRow(this.db, orderId);
        if (!row) return { error: 'Order not found' };
        toolsUsed.push(name);
        return diagnoseDelay(this.db, this.config, this.locations, row, Date.now());
      }
      if (name === 'get_order_timeline') {
        toolsUsed.push(name);
        return this.orders.getTimeline(actor, orderId).slice(-15);
      }
      return { error: `Unknown tool: ${name}` };
    };

    const tools = [
      {
        type: 'function',
        function: {
          name: 'get_order',
          description: 'Fetch the real order: status, rider, timestamps and ETA.',
          parameters: {
            type: 'object',
            properties: { order_id: { type: 'string', description: `The order id, which is ${orderId}` } },
            required: ['order_id'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'diagnose_delay',
          description: 'Classify whether the order is delayed, by how long, and the concrete reason from timestamps.',
          parameters: {
            type: 'object',
            properties: { order_id: { type: 'string', description: `The order id, which is ${orderId}` } },
            required: ['order_id'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_order_timeline',
          description: 'Fetch the audit trail of events for the order.',
          parameters: {
            type: 'object',
            properties: { order_id: { type: 'string', description: `The order id, which is ${orderId}` } },
            required: ['order_id'],
          },
        },
      },
    ];

    const messages: Array<Record<string, unknown>> = [
      {
        role: 'system',
        content:
          'You are Tomato support for one customer conversation. Answer only from tool results. Never guess a status, rider, ETA or reason. ' +
          `The order in scope is ${orderId}. Always call at least one tool before answering. ` +
          `If the tools do not contain the answer, say so plainly. Mention the exact status string returned by get_order. ` +
          'Keep the reply under 90 words, in the language the customer used.',
      },
      { role: 'user', content: question },
      { role: 'assistant', content: `I will check order ${orderId} using the tools.` },
    ];

    try {
      for (let turn = 0; turn < 4; turn++) {
        const response = await fetch(`${this.config.llmBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.config.llmApiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: this.config.llmModel,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0,
          }),
          signal: AbortSignal.timeout(8_000),
        });

        if (!response.ok) return null;
        const payload = (await response.json()) as {
          choices?: Array<{ message?: { role?: string; content?: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> } }>;
        };
        const message = payload.choices?.[0]?.message;
        if (!message) return null;

        if (message.tool_calls && message.tool_calls.length > 0) {
          messages.push(message as unknown as Record<string, unknown>);
          for (const call of message.tool_calls) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
            } catch {
              args = {};
            }
            const result = runTool(call.function.name, args);
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(result).slice(0, 12_000),
            });
          }
          continue;
        }

        const content = typeof message.content === 'string' ? message.content.trim() : '';
        if (!content || toolsUsed.length === 0) return null;

        // Grounding check: the reply must name the true status and must not
        // assert a different lifecycle status.
        const mentionsActual = new RegExp(`\\b${actualStatus}\\b`).test(content);
        const otherStatuses = ALL_STATUSES.filter(
          (status) => status !== actualStatus && new RegExp(`\\b${status}\\b`).test(content),
        );
        if (!mentionsActual || otherStatuses.length > 0) return null;

        // The deterministic answer is still computed and kept as a safety net.
        void fallbackAnswer;
        return { answer: content, toolsUsed: [...new Set(toolsUsed)] };
      }
    } catch {
      return null;
    }

    return null;
  }
}
