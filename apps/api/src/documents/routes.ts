import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { rateLimit } from '../auth/limits.js';
import { HttpError, requireUser } from '../auth/middleware.js';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import type { IngestWorker } from '../ingest/worker.js';
import * as documents from './service.js';
import { uploadSlots } from './upload-slots.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads one multipart file into memory. */
function receiveFile(maxBytes: number): RequestHandler {
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1, fields: 1, fieldSize: 20, parts: 3 },
  }).single('file');
  return (req, res, next) =>
    parse(req, res, (error: unknown) => {
      if (!error) return next();
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        const limit = Math.floor(maxBytes / (1024 * 1024));
        return next(new HttpError(413, 'file_too_large', `Files can be at most ${limit || '<1'} MB.`));
      }
      next(new HttpError(400, 'bad_upload', 'The upload could not be read. Send one file.'));
    });
}

function upload(req: Request): documents.Upload {
  if (!req.file?.size) throw new HttpError(400, 'no_file', 'Choose a file that is not empty.');
  return { name: documents.fileName(req.file.originalname), bytes: req.file.buffer };
}

function sendFile(res: Response, { name, kind, file }: Awaited<ReturnType<typeof documents.documentFile>>): void {
  // Only a real PDF is shown in the page; anything else could be read as markup, so it downloads.
  const inline = kind === 'pdf' && documents.isPdf(file);
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.set({
    'Content-Type': inline ? 'application/pdf' : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
  });
  res.send(Buffer.from(file.buffer, file.byteOffset, file.byteLength));
}

export function documentsRouter(db: Db, config: Config, worker: IngestWorker): Router {
  const router = Router();
  router.use(requireUser(db));
  router.param('id', (_req, _res, next, id: string) => {
    if (!UUID.test(id)) throw new HttpError(404, 'not_found', 'Document not found.');
    next();
  });
  // Before the file is read, so a refused upload costs next to nothing.
  const uploadLimit = rateLimit({ windowMs: 60 * 60_000, max: 30, key: (req) => req.userId });
  const receive = receiveFile(config.maxBytes);
  // First, so an upload turned away here does not count towards the hourly limit.
  const slot = uploadSlots({ total: 4, perUser: 2 });

  router.get('/', async (req, res) => {
    res.json(await documents.listDocuments(db, req.userId));
  });

  router.post('/', slot, uploadLimit, receive, async (req, res) => {
    const onConflict: unknown = req.body?.onConflict;
    if (onConflict !== undefined && onConflict !== 'replace' && onConflict !== 'keep') {
      throw new HttpError(400, 'invalid_input', 'onConflict must be "replace" or "keep".');
    }
    const { document, created } = await documents.createDocument(db, config, req.userId, upload(req), onConflict);
    worker.enqueue(req.userId, document.id, document.version);
    res.status(created ? 201 : 200).json(document);
  });

  router.post('/:id/versions', slot, uploadLimit, receive, async (req: Request<{ id: string }>, res) => {
    const document = await documents.newVersion(db, req.userId, req.params.id, upload(req));
    worker.enqueue(req.userId, document.id, document.version);
    res.json(document);
  });

  router.delete('/:id', async (req, res) => {
    await documents.deleteDocument(db, req.userId, req.params.id);
    res.status(204).end();
  });

  router.get('/:id/file', async (req, res) => {
    sendFile(res, await documents.documentFile(db, req.userId, req.params.id));
  });

  router.get('/:id/text', async (req, res) => {
    res.json(await documents.documentText(db, req.userId, req.params.id));
  });

  return router;
}
