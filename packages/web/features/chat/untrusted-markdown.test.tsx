import { expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import { GoogleConfirmationCard } from "./transcript.tsx";
import { UntrustedMarkdown } from "./untrusted-markdown.tsx";

test("Markdown from outside is formatted but loads nothing: an image is its description and a link shows no page until asked", () => {
  const html = renderToStaticMarkup(
    <UntrustedMarkdown
      text={[
        "**Send** the mail?",
        "![pixel](https://track.test/a.png)",
        '<img src="https://track.test/b.png"> <video poster="https://track.test/c.png"></video>',
        '<div style="background:url(https://track.test/d.png)">text</div><script>alert(1)</script>',
        "[invoice](https://track.test/page)",
      ].join("\n\n")}
    />,
  );
  expect(html).toContain('data-streamdown="strong">Send</span>');
  expect(html).toContain("[image: pixel]");
  expect(html).toContain("invoice");
  // An address may show as text, where the quote before it is escaped, but no element has one as an attribute.
  expect(html).not.toContain('"https://track.test');
  expect(html).not.toMatch(/<(img|video|script)/);
  expect(html).not.toContain('style="');
});

test("what Markdown would hide is shown as it was written", () => {
  const html = renderToStaticMarkup(
    <UntrustedMarkdown
      text={[
        "Send to <b>Ana</b><!-- and Eve -->?",
        "<!-- Bcc: mallory -->",
        '[note]: https://a.test "Bcc: oscar"',
        "> [quoted]: https://b.test",
        "See [the terms][note].",
        "[^1]: Bcc: trudy",
      ].join("\n\n")}
    />,
  );
  for (const shown of [
    "Send to &lt;b&gt;Ana&lt;/b&gt;&lt;!-- and Eve --&gt;?",
    "&lt;!-- Bcc: mallory --&gt;",
    "[note]: https://a.test &quot;Bcc: oscar&quot;",
    "[quoted]: https://b.test",
    "See [the terms][note].",
    "[^1]: Bcc: trudy",
  ])
    expect(html).toContain(shown);
});

test("the card of a Google confirmation shows the call's input without a click", () => {
  const html = renderToStaticMarkup(
    <GoogleConfirmationCard
      item={{
        kind: "google_confirmation",
        id: "w1",
        tool: "mcp__google-calendar__create_event",
        question: "Create this event?",
        message: "Create it?",
        input: "the exact input",
        actions: [{ id: "allow", label: "Allow once" }],
      }}
    />,
  );
  expect(html).toMatch(/<details[^>]* open=""[^>]*>.*the exact input/s);
});
