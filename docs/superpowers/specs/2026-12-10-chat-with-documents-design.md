# Chat With Your Documents: Design

## Intent
A ViralLens take-home, due 48 hours from the brief. Anyone can sign up, upload documents and
ask questions about them. Reviewers will test it with documents we have not seen. It should be
the first version we would actually ship.

User promises, in priority order:
1. A wrong answer is worse than no answer, and every answer shows its source.
2. Nobody else ever sees a user's documents or anything taken from them.
3. A newer version replaces the old one in answers.
4. Long PDFs full of tables work.
5. Documents written by other people may be hostile.
6. Delete means gone.

**Anti-goals:** a plausible answer with no source; a demo that only works on prepared files.

## Constraints
- TypeScript throughout. Next.js + Tailwind frontend, Express backend.
- No ready-made "chat with your docs" product or template. Secrets stay out of the repo.
- One command starts everything, with no Docker or database install. Deploy-ready.
- One required secret: `ANTHROPIC_API_KEY`.
- Submission: commit history, README, CLAUDE.md and prompts, one real AI mistake and how it
  was caught, demo video (recorded by the candidate; we supply a script).

## Approaches considered
| Approach | Trade-off | Verdict |
|---|---|---|
| Postgres + pgvector, embedded (PGlite) by default, real Postgres via `DATABASE_URL` | One store, so isolation and deletion are single transactions. PGlite is single-process. | **Chosen** |
| Hosted Postgres only (Supabase/Neon) | Production-like, but reviewers need an account and keys. | Rejected |
| SQLite plus a separate vector store | Two stores to keep consistent on delete and replace. | Rejected |

## Architecture
npm workspaces: `apps/web` (Next.js static export), `apps/api` (Express), `packages/shared`
(types and zod schemas). In production Express serves the built frontend and `/api` on one
origin: one process, one port, no CORS. In development Next rewrites `/api` to Express.

After cloning, one command (`npm start`) installs, builds, fetches the local embedding model
into `./data/models` on first run (failing with a clear message if it cannot) and runs. Data
lives in `./data` (gitignored). A Dockerfile and deploy notes (single host with a persistent
disk) are included; no hosted URL is part of v1.

API modules, each testable alone: `auth`, `documents`, `ingest` (extract, chunk, embed),
`retrieval`, `answer` (draft, verify), `db`, `llm` (the only code that calls Anthropic).

## Accounts and privacy
- Email + password (Node `scrypt`), server-side sessions, `httpOnly`, `SameSite=Lax` cookie,
  `Secure` in production. Origin check on state-changing requests.
- Every query is scoped by user id, **and** Postgres row-level security enforces it again, so a
  forgotten `WHERE` returns nothing. Superusers and table owners bypass RLS by default, so each
  request runs in one transaction with `SET LOCAL ROLE app_user` and a transaction-local user id,
  and every table has `FORCE ROW LEVEL SECURITY`. Where the role cannot be created (some hosted
  databases), a separate non-owner connection string is required. A test asserts it is not running
  as a superuser. PGlite has one connection: access goes through one queue, in short transactions.
- Another user's id returns 404, never 403.
- Logs carry ids and timings, never document text, questions or answers.
- Rate limits on sign-up (per IP), sign-in, upload and ask; per-user caps on documents, size and
  daily questions, and a global daily question cap, because anyone can sign up and every question
  costs money.
- No response or retrieval cache shared between users.

## Email verification (added 2026-12-11, at the user's request)
- On when `SMTP_HOST` is set (with `SMTP_USER`, `SMTP_PASS`; `SMTP_PORT` 587 with STARTTLS required, or
  465 for TLS; `SMTP_FROM` defaults to the user). Off otherwise, said in one line at start, so that
  the app still runs with one command. A half-filled setup stops the start.
- Sign-up makes a pending record, not an account or a session. The browser gets a random token; the
  account is created only from that token plus the 6-digit code mailed to the address. Each sign-up is
  separate, so a second one cannot change the password behind another's code.
- The code lasts 10 minutes, dies after 5 wrong tries, works once, and is stored as an HMAC keyed with
  the token. Resend after 60 s. Limits: sends per client and per address, tries per client and per
  address, and mails per day in total.
- An address that already has an account gets the same response; its owner is mailed instead.

## Documents
- PDF, DOCX, TXT, Markdown. Max 25 MB and 500 pages. Type checked by content, not extension.
- PDF text is extracted with positions (pdfjs) and rebuilt into lines and table columns. Page
  columns are read one at a time and never share a chunk; where a layout could be a table, it is
  read across.
  Chunks (about 400 tokens, within the embedder's 512 limit) keep a location (page for PDF;
  section and character range otherwise) and are stored as sentences or table rows, so a
  citation lands on one of those. Tables are split between rows with the header repeated.
- Pages with no text layer (scans) are listed to the user as unreadable. A file with none is
  rejected. No OCR in v1.
- Processing runs in the background with visible status: processing, ready, failed (with a
  reason). Work interrupted by a restart is resumed.
- The original file is stored in the database, so deletion is one transaction.

## Versions and deletion
- "Upload new version" on a document makes a new version. Uploading a file whose name already
  exists asks: replace it, or keep both. Nothing is replaced without that choice. The old version stops being searched the moment the upload is accepted, and its
  file, text and vectors are deleted. If processing fails, the document shows failed; the old
  version does not come back.
- Delete removes the file, chunks and vectors, **and** redacts the text and quotes of every
  past answer that used that document. The user's own questions stay until they delete the chat.
- Answers from a superseded version are labelled as such, and excluded from later model context.
- A superseded citation shows its stored quote, with no link to the (deleted) original.
- An answer in flight re-checks its sources still exist before it is saved.
- Users can delete a conversation, a document, or their whole account.
- Known limit, stated in the README: database pages and any host backups are reclaimed later,
  not instantly.

## Answering
1. **Rewrite** a follow-up into a standalone search question (`claude-haiku-5-5`). Only this
   step sees chat history, and never redacted or superseded answers.
2. **Retrieve:** vector search (local `bge-small-en-v1.5`, so no document text goes to an
   embedding company) plus Postgres full-text search, merged by reciprocal rank fusion, within
   the user's current documents. Neighbouring chunks are included.
3. **Draft** (`claude-sonnet-5-5`) with the Anthropic citations feature: each source chunk is a
   document made of sentence or row blocks, so quoted text is verbatim from what we supplied.
   The drafter sees only the standalone question and the sources. When they do not support an
   answer it replies with a fixed marker, shown as "not found in your documents".
4. **Approve** (`claude-opus-5-5`, chief approver): receives the question, the draft, the cited
   chunks and, for PDFs, only the cited original pages (at most 5), to catch misread tables.
   Effort `high`. Returns a structured approve, or reject with reasons.
5. A rejected draft gets one revision. A second rejection, an uncited claim (a sentence with
   facts or figures and no citation), a model refusal, a timeout (about 60 s) or any API error
   ends in "I couldn't answer this reliably", with the closest passages to read directly. So does a
   revision that says "not found" after a rejected answer.

The user sees progress stages, not a stream of unverified text. Each citation shows document,
version, location and quote. It opens the original at that page for PDFs, and the extracted
text with the quote highlighted for other types.

**Hostile documents:** document text is passed only as source blocks, never as instructions.
The models get no tools and no web access. Answers render as plain text and safe Markdown with
no links or images, so nothing can leak out through a URL. The approver also rejects answers
that follow instructions found in a document.

Models are set by environment variables.

## Second provider: Google Gemini (added 2026-12-11)
So that the app can run at no cost. `llm/gemini.ts` implements the same interface with the
`@google/genai` Interactions API; `LLM_PROVIDER`, or else whichever key is set (Anthropic first),
chooses. It replaces "one required secret" with one of `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`.

- No native citations: sources are escaped text between per-request random tags, the drafter returns
  JSON naming source and block numbers, invalid ones are dropped and quotes are cut from our text.
  The uncited-claim check and approver gate are unchanged.
- Fail closed: a safety block is a refusal (drafter) or a rejection (approver); unreadable or
  unfinished output is an error (drafter) or a rejection (approver).
- `store: false` on every request. The free tier's terms still allow Google to use the content and
  human reviewers to read it, so the web app and `npm start` say so.

## Third provider: Groq (added 2026-12-11)
Gemini's free limits ran out too fast. `llm/groq.ts` uses the `groq-sdk` chat completions API with strict
JSON schema output; `GROQ_API_KEY` joins the keys, and unset `LLM_PROVIDER` picks Anthropic, then Groq,
then Gemini. Framing, citation checks and fail-closed behaviour are shared with Gemini (`llm/tagged.ts`).

- Different default models for rewrite, draft and approve, because the token limit is per model.
- Each request is held to an estimated `GROQ_MAX_INPUT_TOKENS`: the drafter gets the best-ranked sources
  that fit, under their original numbers. The approver gets every cited source or rejects without a call.
- Text only: no PDF pages go to the approver.
- Reasoning is kept out of replies. Only server faults are retried, never rate limits.
- Groq may log inputs and outputs for up to 30 days; the web app and `npm start` say where data goes.

## Screens
Sign up / sign in. One workspace: document list (upload, status, new version, delete) beside a
chat with citations, and a source viewer. Usable on a phone.

## Testing
- Test-first with a fake LLM and fake embedder: isolation between two users (including RLS with
  the `WHERE` removed), version replacement, deletion and redaction, chunking of tables,
  rejection and refusal paths.
- An evaluation script with sample documents (tables, a newer version, an injected
  instruction, unanswerable questions) run against the real API once a key is present.
- A browser walkthrough of the whole flow before submission.

## Not building (v1)
OCR, sharing or teams, password reset, streaming, other file types,
a job queue service, billing. Each gets its reason in the README.

## Build workflow
Superpowers subagent-driven development: a builder agent per task, then **Opus 5.5 as chief
approver** reviews it against this document before the next task starts, and again over the
whole branch at the end. Rules go in `CLAUDE.md`; real AI mistakes are logged in
`docs/ai-log.md` as they happen.

## Left to the builder
Chunk sizes, retrieval counts, rate limit values, UI styling, library versions.
