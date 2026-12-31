# @matchwire/mail

[Package map](../README.md) · [Background jobs](../jobs/README.md)

Render a finished plain-text email into matchwire's HTML layout. Delivery and
the message's business meaning belong to callers; this package does not send
SMTP messages or decide when to notify someone.

## Use

```ts
import { renderMailHtml, toSingleLine } from "@matchwire/mail";

const url = "https://example.com/settings";
const name = toSingleLine("Acme\nCorp"); // "Acme Corp"
const text = `${name} changed a setting.\n\n${url}`;
const html = renderMailHtml({ text, locale: "en", actionUrl: url });
```

Send the original `text` alongside `html` from the caller. The renderer escapes
text and turns only the first line equal to `actionUrl` into a button. Without
`actionUrl`, or when no line equals it, the content keeps the same layout
without a button. A trailing signature paragraph becomes the footer. Optional
`jsonLd` supplies structured email markup.

Fold every value that a person wrote with `toSingleLine` before it enters the
text. It replaces each run of line breaks, with the whitespace around it, by
one space, so the value stays inside the line the caller put it in.

Button and fallback labels support `en`, `ja`, `zh-Hans`, and `zh-Hant`.
The shared implementation and its input contract are in
[render-mail-html.ts](src/render-mail-html.ts).

## Checks

From the repository root:

```bash
pnpm --filter @matchwire/mail test
pnpm --filter @matchwire/mail typecheck
```

For local delivery configuration and Mailpit, see
[development setup](../../docs/development/README.md#configure-features).
