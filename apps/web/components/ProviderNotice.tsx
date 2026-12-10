import type { UserDto } from '@cwyd/shared';

/** Shown while answers come from Gemini's free tier, whose terms allow what is sent to be read. */
export function ProviderNotice({ user }: { user: UserDto }) {
  if (user.llmProvider !== 'gemini') return null;
  return (
    <p role="note" className="border-line bg-accent-soft border-b px-3 py-1.5 text-xs">
      Answers use Google Gemini&rsquo;s free tier. Google may use your questions and the parts of your documents sent with them
      to improve its products, and people may read them. Do not upload anything private.
    </p>
  );
}
