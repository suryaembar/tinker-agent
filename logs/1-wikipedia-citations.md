# Hide the little citation numbers like [1] in the article

- **Page:** https://en.wikipedia.org/wiki/Pomodoro_Technique
- **Model:** GPT-6 Luna
- **Tools used:** find_elements ×1, test_script ×1, save_extension ×1
- **Run:** 4 model calls, 3 tool calls, 4.7s, 6,706 tokens, $0.0008
- **Sent with every query:** the system prompt (extension/lib/agent.js) and the three tool definitions (extension/lib/tools.js)

**User**

> Request: Hide the little citation numbers like [1] in the article
> 
> Current page: https://en.wikipedia.org/wiki/Pomodoro_Technique
> Title: Pomodoro Technique - Wikipedia

## Query 1

Sent: the request above.

**LLM response**

> I’ll inspect the article’s citation links to identify the exact elements that render the bracketed numbers.

**Tool call:** find_elements (id call_03e41fbad640477ca3c16bafac361f74)

```json
{
  "selector": "sup.reference",
  "text": ""
}
```

**Tool result:** find_elements (id call_03e41fbad640477ca3c16bafac361f74)

```json
{
  "count": 20,
  "examples": [
    {
      "classes": "mw-ref reference",
      "html": "<sup about=\"#mwt6\" class=\"mw-ref reference\" id=\"cite_ref-Cirillo_1-0\" rel=\"dc:references\" typeof=\"mw:Extension/ref\" data-mw=\"{&quot;name&quot;:&quot;ref&quot;,&quot;attrs&quot;:{&quot;name&quot;:&quot",
      "id": "cite_ref-Cirillo_1-0",
      "selector": "#cite_ref-Cirillo_1-0",
      "tag": "sup",
      "text": "[1]",
      "visible": true
    },
    {
      "classes": "mw-ref reference",
      "html": "<sup about=\"#mwt7\" class=\"mw-ref reference\" id=\"cite_ref-Cirillo_1-1\" rel=\"dc:references\" typeof=\"mw:Extension/ref\" data-mw=\"{&quot;name&quot;:&quot;ref&quot;,&quot;attrs&quot;:{&quot;name&quot;:&quot",
      "id": "cite_ref-Cirillo_1-1",
      "selector": "#cite_ref-Cirillo_1-1",
      "tag": "sup",
      "text": "[1]",
      "visible": true
    },
    {
      "classes": "mw-ref reference",
      "html": "<sup about=\"#mwt10\" class=\"mw-ref reference\" id=\"cite_ref-2\" rel=\"dc:references\" typeof=\"mw:Extension/ref\" data-mw=\"{&quot;name&quot;:&quot;ref&quot;,&quot;attrs&quot;:{},&quot;body&quot;:{&quot;id&qu",
      "id": "cite_ref-2",
      "selector": "#cite_ref-2",
      "tag": "sup",
      "text": "[2]",
      "visible": true
    },
    {
      "classes": "mw-ref reference",
      "html": "<sup about=\"#mwt13\" class=\"mw-ref reference\" id=\"cite_ref-3\" rel=\"dc:references\" typeof=\"mw:Extension/ref\" data-mw=\"{&quot;name&quot;:&quot;ref&quot;,&quot;attrs&quot;:{},&quot;body&quot;:{&quot;id&qu",
      "id": "cite_ref-3",
      "selector": "#cite_ref-3",
      "tag": "sup",
      "text": "[3]",
      "visible": true
    },
    {
      "classes": "mw-ref reference",
      "html": "<sup about=\"#mwt16\" class=\"mw-ref reference\" id=\"cite_ref-CirilloHow_4-0\" rel=\"dc:references\" typeof=\"mw:Extension/ref\" data-mw=\"{&quot;name&quot;:&quot;ref&quot;,&quot;attrs&quot;:{&quot;name&quot;:&",
      "id": "cite_ref-CirilloHow_4-0",
      "selector": "#cite_ref-CirilloHow_4-0",
      "tag": "sup",
      "text": "[4]",
      "visible": true
    }
  ]
}
```

## Query 2

Sent: everything above (3 messages).

**LLM response**

> I found the inline markers as `sup.reference`; I’ll test hiding those while leaving the reference list intact.

**Tool call:** test_script (id call_d80c8aae599242a7bea8352952a69655)

```json
{
  "css": "sup.reference { display: none !important; }",
  "js": ""
}
```

**Tool result:** test_script (id call_d80c8aae599242a7bea8352952a69655)

```json
{
  "added": 0,
  "errors": [],
  "hidden": 20,
  "hiddenExamples": [
    "[1]",
    "[1]",
    "[2]"
  ],
  "restyled": 0,
  "textChanged": true
}
```

## Query 3

Sent: everything above (5 messages).

**LLM response**

> The test hid all 20 inline citation markers without removing article content, so I’ll save this for Wikipedia pages.

**Tool call:** save_extension (id call_eb69ff8697434026976fa52df72adf5b)

```json
{
  "name": "Hide Wikipedia Citation Numbers",
  "description": "Hides inline bracketed citation numbers in Wikipedia articles while keeping the reference list.",
  "matches": [
    "https://en.wikipedia.org/*"
  ],
  "css": "sup.reference { display: none !important; }",
  "js": ""
}
```

**Tool result:** save_extension (id call_eb69ff8697434026976fa52df72adf5b)

```json
{
  "saved": true,
  "message": "Saved \"Hide Wikipedia Citation Numbers\". It now runs on every visit."
}
```

## Query 4

Sent: everything above (7 messages).

**Final result**

> Saved. Inline citation numbers such as `[1]` are now hidden on Wikipedia pages; the reference list remains visible.
