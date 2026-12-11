import { askSchema } from '@cwyd/shared';
import { Router, type Request } from 'express';
import { rateLimit } from '../auth/limits.js';
import { HttpError, requireUser } from '../auth/middleware.js';
import * as chat from './service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function chatRouter(deps: chat.ChatDeps): Router {
  const { db } = deps;
  const router = Router();
  router.use(requireUser(db));
  router.param('id', (_req, _res, next, id: string) => {
    if (!UUID.test(id)) throw new HttpError(404, 'not_found', 'Conversation not found.');
    next();
  });
  // A burst limit on top of the daily caps.
  const askLimit = rateLimit({ windowMs: 60_000, max: 10, key: (req) => req.userId });
  /** One answer at a time per conversation: answers are slow and each one costs money. */
  const answering = new Set<string>();

  router.get('/', async (req, res) => {
    res.json(await chat.listConversations(db, req.userId));
  });

  router.post('/', async (req, res) => {
    res.status(201).json(await chat.createConversation(db, req.userId));
  });

  router.get('/:id/messages', async (req, res) => {
    res.json(await chat.listMessages(db, req.userId, req.params.id));
  });

  router.delete('/:id', async (req, res) => {
    await chat.deleteConversation(db, req.userId, req.params.id);
    res.status(204).end();
  });

  router.post('/:id/ask', askLimit, async (req: Request<{ id: string }>, res) => {
    const parsed = askSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new HttpError(400, 'invalid_input', parsed.error.issues[0]!.message);
    const { question, documentId } = parsed.data;
    const key = `${req.userId}:${req.params.id}`;
    if (answering.has(key)) {
      throw new HttpError(409, 'answer_in_progress', 'This conversation is still answering the last question.');
    }
    answering.add(key);
    try {
      // Refusals (404, 429) are plain JSON errors, before the stream starts and before any model call.
      const earlier = await chat.prepareQuestion(deps, req.userId, req.params.id, question, documentId);

      // A closed connection stops the model calls; the answer is still saved for the next visit.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      const send = (event: string, data: unknown) => {
        if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      try {
        const message = await chat.answerQuestion(deps, req.userId, req.params.id, question, earlier, {
          signal: controller.signal,
          documentId,
          onStage: (stage) => send('stage', { stage }),
        });
        send('done', message);
      } catch (error) {
        // Most likely the conversation was deleted meanwhile. Type and code only in the log.
        const e = error as { name?: string; code?: unknown };
        console.error(`saving an answer failed: ${e?.name} ${typeof e?.code === 'string' ? e.code : ''}`);
        send('error', { code: 'answer_failed', message: 'The answer could not be saved. Please try again.' });
      }
      res.end();
    } finally {
      answering.delete(key);
    }
  });

  return router;
}
