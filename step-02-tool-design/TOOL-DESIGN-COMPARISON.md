# A bad tool and a good one: `save` vs `create_note`

Both tools do the same job: they store a note in Workers KV. The bad one is in [`src/bad-create-note.ts`](src/bad-create-note.ts) and is never registered. The good one is `create_note` in [`src/server.ts`](src/server.ts).

## What the model sees

A model never reads your code. All it gets is the `tools/list` entry, so this is the whole of what it has to go on:

**Bad**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "data": { "type": "string" }, "type": { "type": "string" } },
    "required": ["data"]
  }
}
```

**Good** (shortened)

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Saves a new note with a title, text and tag, and returns it with its new ID. Each call saves a separate note, so calling it twice saves two copies. It never changes an existing note.",
  "inputSchema": {
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 100, "description": "Short title, 1 to 100 characters, e.g. 'Call back Ali Traders about late order'." },
      "body":  { "type": "string", "minLength": 1, "maxLength": 5000, "description": "Full text of the note, 1 to 5,000 characters." },
      "tag":   { "enum": ["customer", "order", "product", "supplier", "general"], "default": "general" }
    },
    "required": ["title", "body"]
  },
  "outputSchema": { "...": "the note, with its id" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Side by side

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| **Name** | A generic verb that fits "save this file" or "save my settings" as well as a note | A verb plus the object, matching its siblings `list_notes`, `get_note` and `delete_note` |
| **Description** | None | Says what it does, what it returns, and what it doesn't do |
| **Parameters** | `data` and `type`: the model has to guess what goes in each | `title`, `body` and `tag`, each with a description and an example |
| **Limits** | Any string, even an empty one or a whole document | 1 to 100 and 1 to 5,000 characters, after trimming |
| **Choices** | Free text, so you get `Customer`, `customer note`, `misc`… | An enum of five values, with a default |
| **Result** | `"ok"` | A short summary with the ID, plus the full note in `structuredContent` |
| **Annotations** | None, so the host has to assume the worst | It writes, isn't destructive, isn't idempotent, and stays inside your account |
| **Errors** | A store failure reaches the model as raw internal text | A next step: "check `list_notes` before trying again, so it isn't saved twice" |

## Why the good version gets called correctly more often

There are four points where a tool call can go wrong. The good design helps at each one.

1. **Choosing the tool.** The model matches the user's words against tool names and descriptions. "Jot down that Ali Traders wants a callback" matches *note*, *saves a new note* and *title*. The only thing `save` offers is its name, which is just as good a match for "save this as a PDF". On a server with other tools, a vague name gets picked for the wrong request, or skipped for the right one.
2. **Filling in the arguments.** A named field with a description and an example tells the model what goes where. With `data`, it has to guess whether the title goes inside, so you get notes titled with the first 30 characters of the body. The enum and the length limits mean a bad value is rejected with a message saying how to fix it (`tag must be one of: …`), so the model corrects itself on the next call. With the loose schema, the bad value is just stored.
3. **Using the result.** `create_note` returns the new ID, so "now delete that note" works on the next turn. After a bare `"ok"`, the model has nothing to refer back to.
4. **Safety and trust.** Annotations let Claude and ChatGPT decide when to ask the user first. A tool with no annotations is treated as possibly destructive and possibly reaching the outside world, so the user may be asked to approve even a harmless save. Users then learn to approve everything without reading, and the prompt stops protecting them on the delete that matters.

There's also a quieter cost. `save` doesn't write the metadata that `list_notes` relies on, so every note it creates shows up as unreadable in the list. A badly designed tool can break good tools that share its data.

## Check it yourself

This comparison is reasoning, not measurement. To see the difference, try the same plain-language requests against both versions in Claude and ChatGPT (step 7 of this step's README does this for the good tools). Count how often each one picks the right tool and fills in the right arguments. Register only one version at a time, so the two aren't competing in the same tool list.
