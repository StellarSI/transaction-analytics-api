import type { FastifyInstance } from 'fastify';
import { InternalError, UnauthorizedError } from '../errors';
import type { SubscriptionStore, SubscriptionTargetType } from '../repository/subscriptions';
import type { ApiKeyGuard } from '../../auth/middleware';
import type { RateLimitGuard } from '../../auth/rate-limit';
import {
  subscriptionBodySchema,
  subscriptionIdParamsSchema,
  subscriptionListQuerySchema,
  subscriptionUpdateSchema,
  validateRequest,
} from '../validation/schemas';
import type { z } from 'zod';

type SubscriptionBody = z.infer<typeof subscriptionBodySchema>;

export interface SubscriptionRouteOptions {
  /** Storage for subscriptions; REQUIRED in production (wired from src/index.ts). */
  store?: SubscriptionStore;
  /** Authenticates the request with an API key (issue #30). */
  requireApiKey?: ApiKeyGuard;
  /** Applies the per-API-key rate limit (issue #31). */
  rateLimit?: RateLimitGuard;
}

import type { FastifyReply, FastifyRequest } from 'fastify';

function requireStore(options: SubscriptionRouteOptions) {
  if (!options.store) throw new InternalError('Subscription store is not configured');
  return options.store;
}

async function requireKey(
  request: FastifyRequest,
  reply: FastifyReply,
  options: SubscriptionRouteOptions,
) {
  if (!options.requireApiKey) {
    throw new InternalError('API key authentication is not configured');
  }
  const key = await options.requireApiKey(request);
  if (!key) throw new UnauthorizedError('A valid API key is required');
  if (options.rateLimit) await options.rateLimit(request, reply);
  return key;
}

function publicSubscription(subscription: {
  id: string;
  targetType: string;
  targetValue: string;
  url: string;
  events: string[];
  createdAt: string;
}) {
  return {
    id: subscription.id,
    target_type: subscription.targetType,
    target_value: subscription.targetValue,
    url: subscription.url,
    events: subscription.events,
    created_at: subscription.createdAt,
  };
}

export function registerSubscriptionRoutes(
  app: FastifyInstance,
  options: SubscriptionRouteOptions,
  done: (err?: Error) => void,
): void {
  app.post(
    '/subscriptions',
    { preValidation: validateRequest({ body: subscriptionBodySchema }) },
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Fastify supports async route handlers
    async (request, reply) => {
      const requireApiKey = options.requireApiKey;
      if (!requireApiKey) {
        throw new InternalError('API key authentication is not configured');
      }

      const key = await requireApiKey(request);
      if (!key) {
        throw new UnauthorizedError('A valid API key is required');
      }

      if (options.rateLimit) {
        await options.rateLimit(request, reply);
      }

      const body = request.body as SubscriptionBody;
      const store = options.store;
      if (!store) {
        throw new InternalError('Subscription store is not configured');
      }

      const targetType: SubscriptionTargetType = body.target_type;
      const subscription = await store.createSubscription({
        apiKeyId: key.id,
        targetType,
        targetValue: body.target_value,
        url: body.url,
        secret: body.secret,
        events: body.events,
      });

      void reply.code(201);
      return {
        id: subscription.id,
        target_type: subscription.targetType,
        target_value: subscription.targetValue,
        url: subscription.url,
        events: subscription.events,
        created_at: subscription.createdAt,
      };
    },
  );

  // Management routes (issue #56): all scoped to the authenticated key owner.
  app.get(
    '/subscriptions',
    { preValidation: validateRequest({ query: subscriptionListQuerySchema }) },
    async (request, reply) => {
      const key = await requireKey(request, reply, options);
      const query = request.query as { limit: number; offset: number };
      const subscriptions = await requireStore(options).listSubscriptions(key.id, query);
      return reply.send({
        data: subscriptions.map(publicSubscription),
        pagination: { limit: query.limit, offset: query.offset },
      });
    },
  );

  app.get(
    '/subscriptions/:id',
    { preValidation: validateRequest({ params: subscriptionIdParamsSchema }) },
    async (request, reply) => {
      const key = await requireKey(request, reply, options);
      const id = (request.params as { id: string }).id;
      const subscription = await requireStore(options).getSubscription(id, key.id);
      if (!subscription) {
        return reply.code(404).send({
          type: 'about:blank',
          title: 'Not Found',
          status: 404,
          detail: `Unknown subscription ${id}`,
          code: 'not_found',
          instance: request.url,
        });
      }
      return publicSubscription(subscription);
    },
  );

  app.patch(
    '/subscriptions/:id',
    { preValidation: validateRequest({ params: subscriptionIdParamsSchema, body: subscriptionUpdateSchema }) },
    async (request, reply) => {
      const key = await requireKey(request, reply, options);
      const id = (request.params as { id: string }).id;
      const updated = await requireStore(options).updateSubscription(
        id,
        key.id,
        request.body as Record<string, unknown>,
      );
      if (!updated) {
        return reply.code(404).send({
          type: 'about:blank',
          title: 'Not Found',
          status: 404,
          detail: `Unknown subscription ${id}`,
          code: 'not_found',
          instance: request.url,
        });
      }
      return publicSubscription(updated);
    },
  );

  app.delete(
    '/subscriptions/:id',
    { preValidation: validateRequest({ params: subscriptionIdParamsSchema }) },
    async (request, reply) => {
      const key = await requireKey(request, reply, options);
      const id = (request.params as { id: string }).id;
      const deleted = await requireStore(options).deleteSubscription(id, key.id);
      if (!deleted) {
        return reply.code(404).send({
          type: 'about:blank',
          title: 'Not Found',
          status: 404,
          detail: `Unknown subscription ${id}`,
          code: 'not_found',
          instance: request.url,
        });
      }
      return reply.code(204).send();
    },
  );

  done();
}
