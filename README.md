# Tinker Agent

A Chrome extension that builds extensions, as an agent. Describe a change to the page you're on. Tinker looks at the real page, tests its code there, fixes what went wrong, and saves the result once you approve.

[Watch the demo](https://youtu.be/8SXBbzWGXxw) (2 minutes)

## Set up

1. Open `chrome://extensions` (Chrome 135 or newer), turn on **Developer mode**, choose **Load unpacked** and pick the `extension` folder.
2. Click the Tinker icon, pick a model and paste its API key: [Gemini 3.8 Flash](https://aistudio.google.com/apikey) is free for 20 requests a day (about 4 agent runs), [GPT-6 Luna](https://platform.openai.com/api-keys) needs account credit.
3. Turn on **Allow User Scripts** when Tinker asks. It needs this to test code on the page.

## How the agent works

A model on its own can't see your page or run code, so it guesses selectors. The agent loop gives it three tools instead:

| Tool | What it does | Kind |
|---|---|---|
| `find_elements` | Finds the elements a CSS selector (or some visible text) matches, with their text, a piece of their HTML, and a selector that reaches each one | Reads the page |
| `test_script` | Runs CSS and JavaScript on the page and reports errors, and what was hidden, added or restyled, with examples | Changes the page until reload |
| `save_extension` | Checks the finished extension and saves it, only after you click **Save** | Saves, with your approval |

1. Tinker sends your request and the tool list to the model.
2. The model replies with tool calls, each with an id. It never runs anything itself.
3. Tinker checks the arguments, runs each tool and sends every result back under its call's id. A failure becomes a message saying what went wrong and what to try next.
4. Every request carries the whole conversation so far. The loop repeats until the model answers without a tool call, for at most 10 rounds.

It uses each provider's own tool calling (`extension/lib/providers.js`), so the model, not a parser, decides the calls. The loop is in `extension/lib/agent.js` and the tools are in `extension/lib/tools.js`.

The panel shows every step as it happens: the model's sentence about what it's checking, each tool call, and its result. Click a step to see exactly what was sent to the tool and what went back to the model.

Press **Copy log** after a run to copy the whole conversation: every query, reply, tool call and result.

## Examples

Five real runs with GPT-6 Luna on live websites. Each log is what **Copy log** gave. After each run the page was reloaded and the result checked separately.

| Request | Tools the agent used | Log |
|---|---|---|
| Hide the little citation numbers like [1] in the article (Wikipedia) | `find_elements` ×1, `test_script` ×1, `save_extension` ×1 | [log](logs/1-wikipedia-citations.md) |
| Put a green border around every book under £20, and show how many there are and what they cost in total (Books to Scrape) | `find_elements` ×4, `test_script` ×1, `save_extension` ×1 | [log](logs/2-books-under-20.md) |
| Show the total points and comments of all the stories, and highlight the most discussed one (Hacker News) | `find_elements` ×4, `test_script` ×3, `save_extension` ×1 | [log](logs/3-hacker-news-totals.md) |
| Hide every quote by Albert Einstein, including the ones that load later as I scroll (Quotes to Scrape) | `find_elements` ×2, `test_script` ×1, `save_extension` ×1 | [log](logs/4-quotes-infinite-scroll.md) |
| Hide the tags under each quote, with a name that is too long (Quotes to Scrape) | `find_elements` ×1, `test_script` ×1, `save_extension` ×2 | [log](logs/5-error-recovery.md) |

- **What a model can't do alone:** the prices, points and comments are on the live page, not in the model's memory. The agent finds them, and its code does the sums.
- **Fixing its own mistake:** in the Hacker News run, the first test counted 0 comments. The agent looked at the page's HTML again, corrected its code and tested it before saving.
- **Learning from an error:** in the last example, `save_extension` refuses the 58-character name and says the limit is 45. The model shortens it and saves on the next turn.

## Results

Fourteen tasks on GPT-6 Luna, once each, with and without the agent. The saved code runs on a fresh page in a real browser, and the page has to do what was asked. The four hard tasks are pages where a text outline misses what matters, such as a popup that appears after loading.

| Model | Mode | All tasks | Hard tasks | Easy tasks | Model calls per task | Tool calls per task | Median time | Avg cost per task |
|---|---|---|---|---|---|---|---|---|
| GPT-6 Luna | One-shot | 11/14 | 1/4 | 10/10 | 1–2 | 0 | 1.7s | $0.00021 |
| GPT-6 Luna | **Agent** | 13/14 | 3/4 | 10/10 | 4.7 | 4.2 | 7.4s | $0.00099 |

The agent is slower and costs about 5 times as much, but it solves pages the one-shot version can't. Scores move a little between runs: five full runs during development scored 13, 13, 14, 13 and 13, and the table shows the last one, on the final code. The tools were improved using these same tasks, so expect a lower score on new pages. Gemini works with the agent too, but its free tier allows 20 requests a day, too few to run the full set.

The task that sometimes fails is the late popup: the agent tests on a page that is already open, while a saved extension runs before the popup appears.

[Full results, by task](results/results.md)

## Run it yourself

```sh
npm install && npx playwright install chromium
npm test                       # unit tests
npm run test:e2e               # the extension in a real browser, with faked model replies
cp .env.example .env           # add your API keys
npm run eval -- --agent        # the 14 tasks with the agent; leave out --agent for one-shot
```

## Safety

- Looking is automatic. Saving waits for your click, and **Stop** ends the run at any time.
- Tests run on the open page and stay until you reload it. Each test after the first reloads the page so it starts clean.
- The model sees page content through the tools, including some of its text. Don't use it on private pages.
- API keys are stored unencrypted in your browser and sent only to their own provider.
