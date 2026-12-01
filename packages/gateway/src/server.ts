import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { WebSocketGateway, type OnGatewayConnection } from '@nestjs/websockets';
import type { WebSocket } from 'ws';
import { ApplicationError } from '@hh/contracts';
import { createLogger } from '@hh/observability';
import type { GatewayDependencies, GatewayHandle, GatewayOptions } from './api.js';
import {
  ApiErrorFilter,
  AccountController,
  AuthGuard,
  ConversationController,
  DrainInterceptor,
  HealthController,
  PluginController,
  PetController,
  publicError,
  respond,
  observeHttp,
} from './http.js';
import { GATEWAY, type GatewayContext, type GatewayRequest } from './nest-context.js';
import { createSyncHandler } from './sync.js';
import { createApplicationHandler } from './routes.js';
import type { GatewayServices } from './ports.js';

export async function startGateway(
  options: GatewayOptions,
  input?: GatewayDependencies | GatewayServices,
): Promise<GatewayHandle> {
  const dependencies = input && 'status' in input ? (input as GatewayDependencies) : undefined;
  const services = dependencies
    ? dependencies.services && { ...dependencies.services, authenticate: dependencies.authenticate }
    : (input as GatewayServices | undefined);
  const featureHandler = services ? createApplicationHandler(services) : undefined;
  if (options.host !== '127.0.0.1' && options.host !== '::1')
    throw new Error('Gateway currently supports loopback addresses only');
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
    throw new Error('Gateway port must be an integer between 0 and 65535');
  let serviceOrigin = '';
  const log = createLogger('gateway');
  const originAllowed = (origin: string | undefined) =>
    !origin || origin === serviceOrigin || (options.allowedOrigins ?? []).includes(origin);
  const context: GatewayContext = {
    dependencies,
    active: new Set(),
    draining: false,
    health: {
      service: 'hh-proactive-pa',
      status: 'ok',
      stage: dependencies || services ? 'mvp' : 'scaffold',
      agentExecution:
        dependencies?.status.execution === 'debug_echo'
          ? 'debug_echo'
          : dependencies?.status.execution === 'external' || services?.conversations
            ? 'external'
            : 'not_configured',
    },
  };
  const sync = dependencies ? createSyncHandler(options, dependencies) : undefined;
  @WebSocketGateway({
    path: '/v1/sync',
    maxPayload: 16_384,
    perMessageDeflate: false,
    verifyClient: (info: { req: IncomingMessage }) => {
      const accepted = !context.draining && originAllowed(info.req.headers.origin);
      if (!accepted)
        log.warn('ws.upgrade_rejected', {
          reason: context.draining ? 'draining' : 'origin_not_allowed',
        });
      return accepted;
    },
  })
  class SyncGateway implements OnGatewayConnection {
    handleConnection(client: WebSocket) {
      sync?.connect(client);
    }
  }
  @Module({
    controllers: [
      HealthController,
      AccountController,
      ConversationController,
      PluginController,
      PetController,
    ],
    providers: [{ provide: GATEWAY, useValue: context }, AuthGuard, ...(sync ? [SyncGateway] : [])],
  })
  class GatewayModule {}
  const app = await NestFactory.create(GatewayModule, {
    logger: false,
    abortOnError: false,
    bodyParser: false,
  });
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new ApiErrorFilter(context));
  app.useGlobalInterceptors(new DrainInterceptor(context));
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.use((request: GatewayRequest, response: ServerResponse, next: () => void) => {
    request.requestId = randomUUID();
    observeHttp(request, response, dependencies?.onHttpError ?? services?.onHttpError);
    response.setHeader('X-Request-Id', request.requestId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!originAllowed(request.headers.origin)) {
      respond(response, services && !dependencies ? 401 : 403, {
        error: publicError(
          new ApplicationError('forbidden', 'Origin not allowed'),
          request.requestId,
        ),
      });
      return;
    }
    if (request.headers.origin) {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      response.setHeader('Vary', 'Origin');
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Agent-Id',
        'Access-Control-Max-Age': '600',
      });
      response.end();
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (
      featureHandler &&
      pathname.startsWith('/v1/') &&
      (!dependencies ||
        pathname === '/v1/debug/traces' ||
        /^\/v1\/(memories|memory-store|diagnostics|goals-tasks\/version|goal-updates|chat|memory(?:-documents)?|decision-settings|model-usage|background-budget|model-configurations|model-providers|runtime-profiles|runtime-hook|runtime-extension|runtime-tools|computer-use|goals|tasks|schedules|events|channel-applications|connections|authorization|delivery)(\/|$)/.test(
          pathname,
        ))
    ) {
      if (context.draining) {
        response.writeHead(503);
        response.end();
        return;
      }
      const pending = featureHandler(request, response).catch((error: unknown) => {
        request.httpError = error;
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
      context.active.add(pending);
      void pending.finally(() => context.active.delete(pending));
      return;
    }
    next();
  });
  const server = app.getHttpServer() as Server;
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  try {
    await app.listen(options.port, options.host);
  } catch (error) {
    await sync?.close();
    await app.close().catch(() => undefined);
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    await app.close();
    throw new Error('Gateway did not expose a TCP address');
  }
  serviceOrigin =
    'http://' + (options.host === '::1' ? '[::1]' : options.host) + ':' + address.port;
  log.info('gateway.listening', { url: serviceOrigin });
  let closing: Promise<void> | undefined;
  return {
    url: serviceOrigin,
    close() {
      closing ??= (async () => {
        context.draining = true;
        log.info('gateway.draining');
        const force = setTimeout(() => server.closeAllConnections(), 10_000);
        force.unref();
        try {
          await sync?.close();
          await Promise.allSettled([...context.active]);
          await app.close();
          log.info('gateway.closed');
        } finally {
          clearTimeout(force);
        }
      })();
      return closing;
    },
  };
}
