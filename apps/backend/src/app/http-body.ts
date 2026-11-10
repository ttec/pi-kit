import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type Request, type Response, type NextFunction } from 'express';
import { VOICE_AUDIO_REST_MAX_BYTES, WORK_DELIVERY_LIMITS } from '@pi-kit/protocol';

/** Chat runs carry transcript history and inline images; their JSON body has no application size cap. */
export function configureJsonBody(app: NestExpressApplication): void {
  const audioBody = json({ limit: VOICE_AUDIO_REST_MAX_BYTES });
  const voiceWorkBody = json({ limit: WORK_DELIVERY_LIMITS.controlBytes });
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method === 'POST' && /^\/api\/voice-audio\/(?:pair|grant|interrupt)\/?$/i.test(request.path)) {
      audioBody(request, response, next);
    } else if (
      request.method === 'POST' &&
      /^\/api\/(?:(?:peer\/api\/)?work-delivery\/peer|voice-work-delivery\/(?:send|status|saved-status|proposal|proposal-decision))\/?$/i.test(
        request.path,
      )
    ) {
      voiceWorkBody(request, response, next);
    } else next();
  });
  app.useBodyParser('json', { limit: Infinity });
}
