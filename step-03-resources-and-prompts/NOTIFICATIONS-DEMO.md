# Watching a resource list-changed notification (Windows, `curl.exe`)

`create_note` and `delete_note` announce a change with
`handler.notify.resourcesChanged()`, which publishes
`notifications/resources/list_changed` onto the handler's in-process event bus.

A notification reaches a client only when that client:

1. holds an open **`subscriptions/listen`** stream, and
2. asked for `resourcesListChanged` in the stream's `notifications` filter, and
3. is connected to the **same handler instance** that published the change
   (in production, the same running Worker isolate).

Clients that are not listening are not broken: they simply call
`resources/list` again the next time they need the list, which is why a
best-effort notification is enough for this step.

> The request bodies below are piped in as PowerShell here-strings (`@' ... '@`)
> because Windows PowerShell 5.1 mangles double quotes passed directly to a
> native command such as `curl.exe`. `--data-binary "@-"` reads the body from
> that pipe, so the JSON arrives exactly as written.

## Run the two commands

Start the local Worker in one terminal:

```powershell
cd step-03-resources-and-prompts
npm run dev
```

Leave it running. Then start **command 1** in a second terminal. It holds the
subscription stream open, prints the acknowledgement and then any
notifications, and stops by itself after 30 seconds (`--max-time 30`):

```powershell
@'
{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"notifications":{"resourcesListChanged":true}}}
'@ | curl.exe -N -sS http://127.0.0.1:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -H "MCP-Protocol-Version: 2026-07-28" `
  -H "Mcp-Method: subscriptions/listen" `
  --data-binary "@-" `
  --max-time 30
```

While that command is still streaming, run **command 2** in a third terminal.
It creates a note through the ordinary `create_note` tool:

```powershell
@'
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Karachi Foods","content":"Ali wants a price list by Friday."}}}
'@ | curl.exe -sS http://127.0.0.1:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  --data-binary "@-"
```

## What you see

Command 1 acknowledges the subscription immediately:

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},...}}
```

and, right after command 2 succeeds, the change notification:

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":1}}}
```

Deleting that note with `delete_note` produces the same notification again. A
failed call produces nothing, because the server announces only completed
writes: `create_note` notifies after its KV write succeeds, `delete_note` after
the note is really gone.

## Why the same handler instance matters

The handler keeps its open subscriptions in memory, in the instance that serves
them. Two consequences:

- The open `subscriptions/listen` stream and the `create_note` call must land
  on the same running isolate. In local development there is only one, so the
  demo always works.
- In production, an isolate handling `create_note` would publish to its own,
  empty listener list, so a client attached to another isolate would not hear
  it. That is fine here: clients re-list when they need fresh data. Step 11
  (Durable Objects) is where state and notifications become shared across
  isolates.

The `subscriptions/listen` request is a modern-revision request, so it carries
the 2026-07-28 envelope in `_meta` and the matching `MCP-Protocol-Version` and
`Mcp-Method` headers. The `create_note` call needs none of that: tools are
served on the compatibility path too.
