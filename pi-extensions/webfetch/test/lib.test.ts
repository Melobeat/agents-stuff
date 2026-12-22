import assert from "node:assert/strict";
import test from "node:test";
import {
  asDate,
  chunkText,
  countWords,
  decode,
  htmlToText,
  isBlockedIp,
  isTexty,
  normalizeCharacters,
  normalizeUrl,
  redactUrl,
  sanitizeDisplay,
  sanitizeTitle,
  snapEnd,
  stripBoilerplate,
  stripMarkupLeaks,
  textId,
  tidy,
  trimIncompleteUtf8,
  withTitle,
} from "../lib.ts";

test("chunkText round-trips the exact source text for many window sizes", () => {
  const text =
    "Pack my box with five dozen liquor jugs.\n\n" +
    "The quick brown fox jumps over the lazy dog. ".repeat(40) +
    "\n\nTiny tail without trailing whitespace";

  for (const width of [1, 2, 7, 60, 137, 500, 10_000]) {
    const chunks: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < text.length + 10 && offset < text.length; guard++) {
      const chunk = chunkText(text, offset, width);
      assert.ok(chunk.end > offset || chunk.text.length === 0);
      chunks.push(chunk.text);
      offset = chunk.nextOffset ?? text.length;
    }
    assert.equal(chunks.join(""), text, `window ${width}`);
  }
});

test("chunkText starts exactly at offset and never skips the first word", () => {
  const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
  const offset = text.indexOf("delta");
  const chunk = chunkText(text, offset, 20);
  assert.equal(chunk.start, offset);
  assert.ok(chunk.text.startsWith("delta"));
  assert.equal(chunk.text, text.slice(chunk.start, chunk.end));
});

test("chunkText retains a tail with no later whitespace", () => {
  const text = "a".repeat(100) + "tailwithoutspaces";
  const chunk = chunkText(text, 100, 10);
  assert.equal(chunk.text, "tailwithou");
  assert.equal(chunk.nextOffset, 110);
  const rest = chunkText(text, chunk.nextOffset!, 1000);
  assert.equal(rest.text, "tspaces");
});

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("chunkText never splits surrogate pairs", () => {
  const text = "😀".repeat(1_000);
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const chunk = chunkText(text, offset, 501);
    assert.equal(hasLoneSurrogate(chunk.text), false);
    chunks.push(chunk.text);
    offset = chunk.nextOffset ?? text.length;
  }
  assert.equal(chunks.join(""), text);
  assert.equal(hasLoneSurrogate(chunkText(text, 0, 1).text), false);
});

test("snapEnd only moves backward and never past the source", () => {
  const text = "one two three four";
  assert.equal(snapEnd(text, 0, 20), text.length);
  assert.equal(snapEnd("hello world ", 0, 12), 12);
  assert.equal(snapEnd("hello world foo", 0, 13), 13);
  assert.ok(snapEnd("hello world foo bar", 0, 15) <= 15);
});

test("isBlockedIp blocks private, reserved, and transition addresses", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "192.168.1.1",
    "100.64.0.1",
    "203.0.113.7",
    "192.88.99.1",
    "192.88.99.255",
    "::1",
    "::",
    "fe80::1",
    "fec0::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "::7f00:1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "2002:7f00:1::",
    "2001:0:5ef5:79fb:0:0:0:1",
    "2001:2::1",
    "2001:2:0:ffff::1",
    "2001:10::1",
    "2001:1f:ffff::1",
    "2001:20::1",
    "2001:2f:ffff::1",
    "2001:30::1",
    "2001:3f:ffff::1",
    "2001:db8::1",
    "3fff::1",
    "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
    "::ffff:0:127.0.0.1",
    "fe80::1%eth0",
    "2606:4700:4700::1111%eth0",
    "example.com",
    "not-an-ip",
  ];
  for (const address of blocked) assert.equal(isBlockedIp(address), true, address);

  const allowed = [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "192.88.98.1",
    "192.88.100.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2001:2:1::1",
    "2001:40::1",
    "3fff:1000::1",
  ];
  for (const address of allowed) assert.equal(isBlockedIp(address), false, address);
});

test("decode prefers BOM, then HTTP charset, then meta charset", () => {
  const utf8 = new TextEncoder().encode("héllo");
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
  assert.deepEqual(decode(withBom, 'text/html; charset="iso-8859-1"'), { text: "héllo", charset: "utf-8" });

  const utf16le = new Uint8Array([0xff, 0xfe, ...Buffer.from("hello", "utf16le")]);
  assert.deepEqual(decode(utf16le, "text/html; charset=utf-8"), { text: "hello", charset: "utf-16le" });

  const utf16beBody = Buffer.from("hello", "utf16le");
  utf16beBody.swap16();
  const utf16be = new Uint8Array([0xfe, 0xff, ...utf16beBody]);
  assert.deepEqual(decode(utf16be, "text/html"), { text: "hello", charset: "utf-16be" });

  const latin1 = new Uint8Array([0x68, 0xe9, 0x6c, 0x6c, 0x6f]);
  assert.equal(decode(latin1, "text/html; charset=iso-8859-1").text, "héllo");

  const meta = new TextEncoder().encode('<meta charset="windows-1252">h');
  const metaPage = new Uint8Array([...meta, 0xe9]);
  assert.deepEqual(decode(metaPage, "text/html"), { text: '<meta charset="windows-1252">hé', charset: "windows-1252" });

  const unsupported = new TextEncoder().encode("plain");
  assert.deepEqual(decode(unsupported, "text/plain; charset=x-not-a-charset"), {
    text: "plain",
    charset: "utf-8",
  });

  const metaFallback = new Uint8Array([
    ...new TextEncoder().encode('<meta http-equiv="content-type" content="text/html; charset=windows-1252">h'),
    0xe9,
  ]);
  assert.deepEqual(decode(metaFallback, "text/html; charset=x-not-a-charset"), {
    text: '<meta http-equiv="content-type" content="text/html; charset=windows-1252">hé',
    charset: "windows-1252",
  });
});

test("trimIncompleteUtf8 removes only a cut trailing UTF-8 sequence", () => {
  const encoder = new TextEncoder();
  const complete = encoder.encode("café € 😀");
  assert.deepEqual(trimIncompleteUtf8(complete), complete);

  const ascii = encoder.encode("plain ascii");
  assert.deepEqual(trimIncompleteUtf8(ascii), ascii);
  assert.deepEqual(trimIncompleteUtf8(new Uint8Array()), new Uint8Array());

  const twoByte = encoder.encode("café");
  assert.deepEqual(trimIncompleteUtf8(twoByte.subarray(0, twoByte.length - 1)), encoder.encode("caf"));

  const threeByte = encoder.encode("€");
  assert.deepEqual(trimIncompleteUtf8(threeByte.subarray(0, 1)), new Uint8Array());
  assert.deepEqual(trimIncompleteUtf8(threeByte.subarray(0, 2)), new Uint8Array());

  const fourByte = encoder.encode("😀");
  for (let cut = 1; cut <= 3; cut++) {
    assert.deepEqual(trimIncompleteUtf8(fourByte.subarray(0, cut)), new Uint8Array(), `cut ${cut}`);
  }

  // Invalid byte runs are left untouched.
  assert.deepEqual(trimIncompleteUtf8(new Uint8Array([0xff])), new Uint8Array([0xff]));
  assert.deepEqual(trimIncompleteUtf8(new Uint8Array([0x80, 0x80])), new Uint8Array([0x80, 0x80]));
  assert.deepEqual(trimIncompleteUtf8(new Uint8Array([0xc0, 0x80])), new Uint8Array([0xc0, 0x80]));
  assert.deepEqual(trimIncompleteUtf8(new Uint8Array([0xe0, 0x80])), new Uint8Array([0xe0, 0x80]));
});

test("decode trims a cut UTF-8 tail only when requested for UTF-8", () => {
  const encoder = new TextEncoder();
  const cut = encoder.encode("café").subarray(0, 4);
  assert.equal(decode(cut, "text/plain; charset=utf-8").text, "caf\uFFFD");
  assert.deepEqual(decode(cut, "text/plain; charset=UTF-8", { trimIncompleteUtf8: true }), {
    text: "caf",
    charset: "utf-8",
  });
  assert.deepEqual(decode(cut, "text/plain; charset=utf8", { trimIncompleteUtf8: true }), {
    text: "caf",
    charset: "utf8",
  });

  const bomCut = new Uint8Array([0xef, 0xbb, 0xbf, ...cut]);
  assert.deepEqual(decode(bomCut, "text/html; charset=iso-8859-1", { trimIncompleteUtf8: true }), {
    text: "caf",
    charset: "utf-8",
  });

  const complete = encoder.encode("café 😀");
  assert.deepEqual(decode(complete, "text/plain; charset=utf-8", { trimIncompleteUtf8: true }), {
    text: "café 😀",
    charset: "utf-8",
  });

  const ascii = encoder.encode("plain ascii");
  assert.deepEqual(decode(ascii, "text/plain; charset=utf-8", { trimIncompleteUtf8: true }), {
    text: "plain ascii",
    charset: "utf-8",
  });

  const latin1Cut = new Uint8Array([0x68, 0xe9]);
  assert.deepEqual(decode(latin1Cut, "text/html; charset=iso-8859-1", { trimIncompleteUtf8: true }), {
    text: "hé",
    charset: "iso-8859-1",
  });

  const utf16Cut = new Uint8Array([0xff, 0xfe, 0x68]);
  assert.deepEqual(
    decode(utf16Cut, "text/html; charset=utf-8", { trimIncompleteUtf8: true }),
    decode(utf16Cut, "text/html; charset=utf-8"),
  );
});

test("isTexty rejects images and accepts text-like application types", () => {
  assert.equal(isTexty("image/svg+xml"), false);
  assert.equal(isTexty("IMAGE/SVG+XML; charset=utf-8"), false);
  assert.equal(isTexty("image/png"), false);
  for (const type of [
    "application/graphql",
    "application/x-www-form-urlencoded",
    "application/x-ndjson",
    "application/yaml",
    "application/toml",
    "application/csv",
    "text/plain; charset=utf-8",
    "text/html",
    "application/xhtml+xml",
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/atom+xml",
    "application/javascript",
    "",
  ]) {
    assert.equal(isTexty(type), true, type);
  }
});

test("tidy preserves Markdown hard breaks and blank lines in code fences", () => {
  assert.equal(tidy("line one  \nline two"), "line one  \nline two");
  assert.equal(tidy("line one \nline two"), "line one\nline two");
  assert.equal(tidy("a\n\n\n\nb"), "a\n\nb");
  assert.equal(tidy("a\n   \n   \nb"), "a\n\nb");
  assert.equal(tidy("```\na\n\n\nb\n```"), "```\na\n\n\nb\n```");
  assert.equal(tidy("~~~js\nconst x = 1;\n\n\n~~~"), "~~~js\nconst x = 1;\n\n\n~~~");
});

test("withTitle is idempotent for text and Markdown titles", () => {
  assert.equal(withTitle("Example\n\nBody", "Example", "text"), "Example\n\nBody");
  assert.equal(withTitle("# Example | Site\n\nBody", "Example", "markdown"), "# Example | Site\n\nBody");
  assert.equal(withTitle("# Example\n\nBody", "Example | Site", "markdown"), "# Example\n\nBody");
  assert.equal(withTitle("Example | Site\n\nBody", "Example — Site", "text"), "Example | Site\n\nBody");
  assert.equal(withTitle("# Example — Site\n\nBody", "Example | Site", "markdown"), "# Example — Site\n\nBody");
  assert.equal(withTitle("Body", "Example", "text"), "Example\n\nBody");
  assert.equal(withTitle("Body", "Example", "markdown"), "# Example\n\nBody");
  assert.equal(withTitle("Introduction", "Intro", "text"), "Intro\n\nIntroduction");
  assert.equal(withTitle("<html></html>", "Example", "html"), "<html></html>");
});

test("normalizeUrl canonicalizes bare hosts and drops fragments", () => {
  assert.equal(normalizeUrl("example.com"), "https://example.com/");
  assert.equal(normalizeUrl("example.com:8080"), "https://example.com:8080/");
  assert.equal(normalizeUrl("localhost:3000"), "https://localhost:3000/");
  assert.equal(normalizeUrl("http:example.com"), "http://example.com/");
  assert.equal(normalizeUrl("https://Example.COM:443/a#frag"), "https://example.com/a");
  assert.equal(normalizeUrl("  http://example.com/a?b=1#c  "), "http://example.com/a?b=1");
});

test("redactUrl removes credentials and sensitive query values", () => {
  const redacted = redactUrl(
    "https://user:pass@example.com/a?client_secret=abc&X-Amz-Signature=def&refresh_token=ghi&x=1#frag",
  );
  assert.doesNotMatch(redacted, /user|pass|abc|def|ghi/);
  assert.match(redacted, /redacted/);
  assert.match(redacted, /x=1/);

  const malformed = redactUrl("not a url?token=abc&x=1#frag");
  assert.doesNotMatch(malformed, /abc/);

  const passwords = redactUrl("https://example.com/a?pwd=hunter2&pass=secret&x=1");
  assert.doesNotMatch(passwords, /hunter2|secret/);
  assert.match(passwords, /x=1/);

  const malformedUserinfo = redactUrl("user:pass@bad host");
  assert.doesNotMatch(malformedUserinfo, /user|pass/);
  assert.match(malformedUserinfo, /\[redacted\]@/);
});

test("sanitizeDisplay strips terminal escapes and collapses lines", () => {
  assert.equal(sanitizeDisplay("\x1b[31mRed\x1b[0m\nTitle"), "Red Title");
  assert.equal(sanitizeDisplay("a\x1b]0;hidden\x07b"), "ab");
  assert.equal(sanitizeDisplay("a\u202eb"), "ab");
});

test("htmlToText keeps block boundaries and preformatted spacing", () => {
  assert.equal(htmlToText("<div>word</div><div>word</div>"), "word\nword");
  assert.equal(htmlToText("<p>one</p><p>two</p>"), "one\ntwo");
  assert.equal(htmlToText("<ul><li>one</li><li>two</li></ul>"), "one\ntwo");
  assert.equal(htmlToText("<pre>a\n\n\nb</pre>"), "a\n\n\nb");
  assert.equal(htmlToText("<pre>a<br>b</pre>"), "a\nb");
  assert.equal(htmlToText("<pre>echo $$</pre>"), "echo $$");
  assert.equal(htmlToText("<pre>s/x/$&/</pre>"), "s/x/$&/");
  assert.equal(htmlToText("<pre>$`and$'</pre>"), "$`and$'");
});

test("countWords handles whitespace-only text", () => {
  assert.equal(countWords("   \n\t"), 0);
  assert.equal(countWords(" one two\nthree "), 3);
});

test("normalizeCharacters maps non-breaking hyphens and preserves joining characters", () => {
  assert.equal(normalizeCharacters("Ge\u00adwich\u2011tung Qualit\u00e4ts\u200b-urteil"), "Gewich-tung Qualitäts-urteil");
  assert.equal(normalizeCharacters("COVID\u201119"), "COVID-19");
  assert.equal(normalizeCharacters("Jean\u2011Luc"), "Jean-Luc");
  assert.equal(normalizeCharacters("a\u200db\u2060c"), "a\u200dbc");
  assert.equal(normalizeCharacters("a\u200cb\u200dc"), "a\u200cb\u200dc");

  const emoji = "👨\u200d👩\u200d👧\u200d👦";
  assert.equal(normalizeCharacters(emoji), emoji);
  const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
  assert.equal(normalizeCharacters(persian), persian);
  const arabic = "\u0627\u0644\u0639\u0631\u0628\u064a\u200c\u0629";
  assert.equal(normalizeCharacters(arabic), arabic);
  const indic = "\u0915\u094d\u200d\u0937";
  assert.equal(normalizeCharacters(indic), indic);
});

test("asDate accepts plausible dates and rejects coercion junk", () => {
  const accepted = [
    "2024-01-15",
    "2024-01-15T12:34:56Z",
    "2024-01-15T12:34:56.789+02:00",
    "2024-01-15 12:34",
    "2024",
    "2024-01",
    "January 15, 2024",
    "15 Jan 2024",
    "Mon, 15 Jan 2024 12:34:56 GMT",
    "01/15/2024",
  ];
  for (const value of accepted) assert.equal(asDate(value), value, value);

  const rejected = [
    "1",
    "12",
    "123",
    "12345",
    "0",
    "-1",
    "1.5",
    "1/1",
    "© 2026",
    "© 2026 GitHub, Inc.",
    "copyright 2026",
    "not a date",
    "2024-13-45",
    "",
    "   ",
    null,
    undefined,
  ];
  for (const value of rejected) assert.equal(asDate(value), undefined, String(value));
});

test("stripMarkupLeaks removes raw tags but preserves fenced code", () => {
  const text = [
    "Before <table class=\"x\"><tr><td>CELL</td></tr></table> after",
    "<svg viewBox=\"0 0 1 1\"><path d=\"M0 0\"/></svg>tail",
    "<svg viewBox=\"0 0 2 2\">",
    "<path d=\"M1 1\"/>",
    "</svg>",
    "after multi-line svg",
    "```html",
    "<div class=\"keep\">code</div>",
    "```",
  ].join("\n");
  const cleaned = stripMarkupLeaks(text);
  assert.doesNotMatch(cleaned, /<table|<svg|<path|<td/);
  assert.match(cleaned, /Before\s+CELL\s+after/);
  assert.match(cleaned, /after multi-line svg/);
  assert.match(cleaned, /```html\n<div class="keep">code<\/div>\n```/);
});

test("stripMarkupLeaks keeps text after a self-closing or unmatched embedded tag", () => {
  const selfClosing = stripMarkupLeaks("Before\n<svg/>\nAfter");
  assert.match(selfClosing, /Before/);
  assert.match(selfClosing, /After/);
  assert.doesNotMatch(selfClosing, /<svg/);

  const unmatched = stripMarkupLeaks("Before\n<iframe>\nMiddle\nAfter");
  assert.match(unmatched, /Before/);
  assert.match(unmatched, /Middle/);
  assert.match(unmatched, /After/);
  assert.doesNotMatch(unmatched, /<iframe/);

  const withText = stripMarkupLeaks("Before\n<iframe />after tag\nAfter");
  assert.match(withText, /Before/);
  assert.match(withText, /after tag/);
  assert.match(withText, /After/);
  assert.doesNotMatch(withText, /<iframe/);
});

test("stripBoilerplate drops consent and newsletter chrome, not prose", () => {
  const text = [
    "# Real Article",
    "This website uses cookies to improve your experience.",
    "Accept all",
    "Manage cookie settings",
    "Sign up for our newsletter",
    "The actual article paragraph explains the topic in detail.",
    "```",
    "Accept all",
    "```",
  ].join("\n");
  const cleaned = stripBoilerplate(text);
  assert.match(cleaned, /Real Article/);
  assert.match(cleaned, /actual article paragraph/);
  assert.doesNotMatch(cleaned, /uses cookies|newsletter/i);
  // Fenced code is never stripped.
  assert.match(cleaned, /```\nAccept all\n```/);
});

test("withTitle strips control sequences and collapses a multi-line title", () => {
  const title = "Evil\n\x1b]52;c;Zm9v\x07 Title";
  const output = withTitle("Body", title, "markdown");
  assert.doesNotMatch(output, /\x1b|\x07/);
  assert.equal(output, "# Evil Title\n\nBody");
  assert.equal(sanitizeTitle("  A\nB  "), "A B");
});

test("withTitle keeps whitespace-only page text intact", () => {
  assert.equal(withTitle("   ", "Title", "text"), "Title\n\n   ");
  assert.equal(withTitle("", "Title", "text"), "Title");
});

test("textId is stable and changes with the text", () => {
  assert.equal(textId("same text"), textId("same text"));
  assert.notEqual(textId("same text"), textId("other text"));
  assert.match(textId("x"), /^[0-9a-f]{12}$/);
});
