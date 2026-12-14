import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { NO_PREFIX } from './prefix';

/**
 * Same as the kit's `bootstrap` except for the one thing Docs needs: `/wopi/...` lives outside the `/api` prefix
 * and must not fall into the SPA fallback. TODO(platform): `bootstrap(module, { unprefixed: ['wopi/(.*)'] })`.
 */
async function main(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const log = new Logger('tunako-docs');
  app.setGlobalPrefix('api', { exclude: NO_PREFIX });
  app.enableCors({
    origin: Object.values(cfg.appUrls).map((u) => new URL(u).origin),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  });
  // biome-ignore lint/correctness/useHookAtTopLevel: Nest's `app.use*`, not a React hook
  app.useBodyParser('json', { limit: '2mb' });
  const webDir = cfg.webDir;
  if (webDir && existsSync(join(webDir, 'index.html'))) {
    // biome-ignore lint/correctness/useHookAtTopLevel: Nest's `app.use*`, not a React hook
    app.useStaticAssets(webDir, { index: false });
    app.use((req: Request, res: Response, next: NextFunction) => {
      const spa =
        req.method === 'GET' && !/^\/(api|wopi)(\/|$)/.test(req.path) && req.path !== '/config.json';
      if (spa) res.sendFile(join(webDir, 'index.html'));
      else next();
    });
    log.log(`serving SPA from ${webDir}`);
  }
  app.enableShutdownHooks();
  await app.listen(cfg.port, cfg.host);
  log.log(`docs listening on http://${cfg.host}:${cfg.port}`);
}

void main();
