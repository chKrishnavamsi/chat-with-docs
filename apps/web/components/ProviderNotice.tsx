import type { UserDto } from '@cwyd/shared';

const NOTICES = {
  // The free tier's terms allow what is sent to be read.
  gemini:
    'Answers use Google Gemini’s free tier. Google may use your questions and the parts of your documents sent with ' +
    'them to improve its products, and people may read them. Do not upload anything private.',
  groq:
    'Answers use Groq. Your questions and the passages from your documents that go with them are sent to Groq, ' +
    'where they may be logged for a short time.',
};

/** Says where documents go, while answers come from a free provider. */
export function ProviderNotice({ user }: { user: UserDto }) {
  if (!user.llmProvider) return null;
  return (
    <p role="note" className="border-line bg-accent-soft border-b px-3 py-1.5 text-xs">
      {NOTICES[user.llmProvider]}
    </p>
  );
}
