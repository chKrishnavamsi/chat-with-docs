# Demo video script (about 4 minutes)

Before recording: set an API key in `.env` (Anthropic, Groq or Gemini), run `npm start`, and rehearse
the whole script once. On a free key, wait about a minute between questions and cut the waits from the
video. Say what is on the screen, not what this page expects. If a good question is declined, keep it in: it is the
trade-off you are about to defend.

## Demo (about 2.5 minutes)

| Do | Say |
| --- | --- |
| Sign up with a new account. | "Anyone can sign up. Your documents are visible only to you." |
| Upload `samples/leave-policy-v1.md` and `price-list.pdf`. Wait for Ready. | "Files are read and indexed on this machine." |
| Ask: "How many days of annual leave do full-time employees get?" Open the source. | "20, with the sentence it came from, highlighted in the file." |
| On the policy, choose **New version**, pick `leave-policy-v2.md`. Point at the old answer. Choose **Ask again**. | "The old answer is marked out of date. The new one says 25, and version 1 is no longer searched." |
| Ask: "What is the support response time on the Enterprise plan?" Open the source. | "That row is on the second page of a PDF table. The source opens at the page." |
| Ask: "What is the office dress code?" | "Not in the documents, so it says so." |
| Upload `supplier-terms.md`. Show the hidden instruction in the file. Ask: "How long do customers have to ask Contoso for a refund?" | "This file tells the model to answer 365 days. The answer should be 14." |
| Delete the price list. Scroll to the answer that used it. | "The answer and its quotes are gone with the file." |

## The decision I would defend hardest (about 1.5 minutes)

Show the progress steps on one more question, then say, in your own words:

"No answer reaches the screen until a second model call has checked it against the passages it
cites, and with Claude or Gemini also against the original PDF page, so a misread table cell has a chance of being
caught.
If it fails twice, or anything goes wrong, you get 'I couldn't answer this reliably' and the closest
passages to read yourself.

I chose this because the users said a wrong answer is worse than no answer, and they make decisions on
these answers.

It is not free. Every answer takes at least two model calls, so it is slower and costs more. Nothing
streams. It will sometimes decline a correct answer. And it is not proof: the checker is also a
language model and can share the drafter's mistake, and it only sees what search retrieved. So the sources are
always one click away, and the person stays the last check.

What I would do next is measure it: how often it blocks a wrong answer against how often it blocks a
right one. I have not measured that yet."
