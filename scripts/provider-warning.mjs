// What to say at start-up about where documents go. Plain Node, because npm start runs before the
// build; the choice mirrors apps/api/src/config.ts and a test holds the two together.
export function providerWarning(env) {
  const provider =
    env.LLM_PROVIDER ||
    (env.ANTHROPIC_API_KEY ? 'anthropic' : env.GROQ_API_KEY ? 'groq' : env.GEMINI_API_KEY ? 'gemini' : '');
  if (provider === 'groq') {
    return (
      '\nNOTE: answering with Groq. Questions and passages of your documents are sent to Groq,\n' +
      'where they may be logged for a short time.\n'
    );
  }
  if (provider !== 'gemini') return null;
  return (
    "\nWARNING: answering with Google Gemini. On the free tier, Google's terms let it use what is sent\n" +
    '(questions, passages of your documents and cited pages) to improve its products,\n' +
    'and human reviewers may read it. Do not upload anything private.\n'
  );
}
