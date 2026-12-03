import { describe, expect, it } from "vitest";
import type {
  Address,
  Identity,
  ReplySource,
  SendAgainSource,
} from "../../../platform/tauri/bindings";
import {
  accountForNew,
  attachmentSize,
  MAX_ATTACHMENT_BYTES,
  emailHtml,
  defaultIdentity,
  forwardSubject,
  forwardHtml,
  forwardText,
  hasChanges,
  newDraft,
  quoteHtml,
  quoteText,
  replyDraft,
  resumedDraft,
  replyRecipients,
  replySubject,
  sendAgainDraft,
  sendAgainLines,
  sendProblem,
  switchedKind,
  canSwitchKind,
  toOutgoing,
  trimSignature,
  withIdentity,
  withSelection,
  preferredIdentity,
} from "./draft";

const a = (email: string, name: string | null = null): Address => ({ name, email });
const ME = 1;
const OTHER = 2;
const identities: Identity[] = [
  {
    accountId: ME,
    email: "me@x.example",
    name: "Me",
    isPrimary: true,
    isDefault: true,
    signature: null,
    viaSmtp: false,
  },
  {
    accountId: ME,
    email: "alias@x.example",
    name: "Alias",
    isPrimary: false,
    isDefault: false,
    signature: null,
    viaSmtp: false,
  },
  {
    accountId: OTHER,
    email: "work@y.example",
    name: "Work",
    isPrimary: true,
    isDefault: true,
    signature: null,
    viaSmtp: false,
  },
];
const date = () => "Thu, Oct 9";

function source(over: Partial<ReplySource> = {}): ReplySource {
  return {
    messageId: 10,
    accountId: ME,
    threadId: 5,
    from: a("jane@z.example", "Jane"),
    to: [a("me@x.example"), a("bob@z.example", "Bob")],
    cc: [a("carol@z.example")],
    replyTo: [],
    subject: "Lunch",
    date: 0,
    text: "Noon?\n\nJ",
    html: null,
    attachments: [],
    inlineImages: [],
    ...over,
  };
}

describe("formatting in sent mail", () => {
  it("adds no gaps around lists and no font of its own", () => {
    expect(emailHtml('<ul><li><p>One</p></li></ul><ol start="3"><li><p>Two</p></li></ol>')).toBe(
      '<ul style="margin:0;padding-left:1.5em"><li><p style="margin:0">One</p></li></ul>' +
        '<ol start="3" style="margin:0;padding-left:1.5em"><li><p style="margin:0">Two</p></li></ol>',
    );
  });
  it("gives tables thin lines and drops the editor's sizing", () => {
    const editor =
      '<table style="min-width: 50px"><colgroup><col style="min-width: 25px"><col style="min-width: 25px"></colgroup>' +
      '<tbody><tr><th colspan="1" rowspan="1"><p>Who</p></th></tr><tr><td colspan="1" rowspan="1"><p>Sam</p></td></tr></tbody></table>';
    const out = emailHtml(editor);
    expect(out).not.toContain("colgroup");
    expect(out).not.toContain("min-width");
    expect(out).toContain(
      '<table style="border-collapse:collapse"><tbody><tr><th style="border:1px solid',
    );
    expect(out).toContain('<p style="margin:0">Sam</p></td>');
  });
});

describe("starting font", () => {
  it("wraps what was written in the chosen font, and nothing else", () => {
    expect(emailHtml("<p>Hi</p>", { font: "Georgia, serif", size: "" })).toBe(
      '<div style="font-family:Georgia, serif"><p style="margin:0">Hi</p></div>',
    );
    expect(emailHtml("<p>Hi</p>", { font: "'Times New Roman', Times, serif", size: "18px" })).toBe(
      '<div style="font-family:\'Times New Roman\', Times, serif;font-size:18px"><p style="margin:0">Hi</p></div>',
    );
  });
  it("leaves mail as before with no font chosen or nothing written", () => {
    expect(emailHtml("<p>Hi</p>")).toBe('<p style="margin:0">Hi</p>');
    expect(emailHtml("", { font: "Georgia, serif", size: "" })).toBe("");
  });
  it("sends the signature and quote outside the wrapper", () => {
    const d = {
      ...newDraft(identities, ME, "me@x.example"),
      html: "<p>Hi</p>",
      quote: "<blockquote>q</blockquote>",
    };
    const html = toOutgoing(d, { font: "Georgia, serif", size: "" }).html ?? "";
    expect(html.indexOf("</div>")).toBeLessThan(html.indexOf("<blockquote>"));
  });
});

describe("preferredIdentity", () => {
  it("finds the chosen address, or none if it's gone", () => {
    expect(preferredIdentity(identities, null)).toBeUndefined();
    expect(preferredIdentity(identities, { accountId: ME, email: "ALIAS@x.example" })?.email).toBe(
      "alias@x.example",
    );
    expect(
      preferredIdentity(identities, { accountId: OTHER, email: "alias@x.example" }),
    ).toBeUndefined();
  });
});

describe("withSelection", () => {
  const original = source({ html: "<p>Noon?</p><p>J</p>", inlineImages: [7] });
  it("quotes just the selected text, as plain text", () => {
    const cut = withSelection(original, "  Noon?\u00a0Sure\r\n ");
    expect(cut.text).toBe("Noon? Sure");
    expect(cut.html).toBeNull();
    expect(cut.inlineImages).toEqual([]);
    const reply = replyDraft("reply", cut, [], "me@x.example");
    expect(reply.quote).toContain("Noon? Sure");
    expect(reply.quote).not.toContain("<p>J</p>");
    expect(reply.to).toEqual([a("jane@z.example", "Jane")]);
  });
  it("keeps the whole message when only spaces are selected", () => {
    expect(withSelection(original, " \n ")).toBe(original);
  });
});

describe("replyRecipients", () => {
  const mine = ["me@x.example", "alias@x.example"];

  it("reply goes to the sender only", () => {
    expect(replyRecipients(source(), false, mine)).toEqual({
      to: [a("jane@z.example", "Jane")],
      cc: [],
    });
  });

  it("reply honours Reply-To", () => {
    const s = source({ replyTo: [a("list@z.example")] });
    expect(replyRecipients(s, false, mine).to).toEqual([a("list@z.example")]);
  });

  it("reply all: the sender in To, everyone else but me in Cc, without repeats", () => {
    const s = source({ cc: [a("carol@z.example"), a("ALIAS@x.example"), a("bob@z.example")] });
    expect(replyRecipients(s, true, mine)).toEqual({
      to: [a("jane@z.example", "Jane")],
      cc: [a("bob@z.example", "Bob"), a("carol@z.example")],
    });
  });

  it("reply all moves the original's other To people to Cc", () => {
    const s = source({ to: [a("me@x.example"), a("bob@z.example"), a("dan@z.example")] });
    expect(replyRecipients(s, true, mine)).toEqual({
      to: [a("jane@z.example", "Jane")],
      cc: [a("bob@z.example"), a("dan@z.example"), a("carol@z.example")],
    });
  });

  it("reply all to a Reply-To list keeps the sender out of To", () => {
    const s = source({ replyTo: [a("list@z.example")], to: [a("bob@z.example")] });
    expect(replyRecipients(s, true, mine)).toEqual({
      to: [a("list@z.example")],
      cc: [a("bob@z.example"), a("carol@z.example")],
    });
  });

  it("replying to my own sent mail goes to its recipients again", () => {
    const s = source({
      from: a("me@x.example"),
      to: [a("bob@z.example")],
      cc: [a("carol@z.example")],
    });
    expect(replyRecipients(s, false, mine)).toEqual({ to: [a("bob@z.example")], cc: [] });
    expect(replyRecipients(s, true, mine)).toEqual({
      to: [a("bob@z.example")],
      cc: [a("carol@z.example")],
    });
  });

  it("when only Cc'd people are left, they become the To", () => {
    const s = source({
      from: a("me@x.example"),
      to: [a("me@x.example")],
      cc: [a("carol@z.example")],
    });
    expect(replyRecipients(s, true, mine)).toEqual({ to: [a("carol@z.example")], cc: [] });
  });
});

describe("subjects", () => {
  it("adds Re: and Fwd: once", () => {
    expect(replySubject("Lunch")).toBe("Re: Lunch");
    expect(replySubject("RE: Lunch")).toBe("RE: Lunch");
    expect(forwardSubject("Lunch")).toBe("Fwd: Lunch");
    expect(forwardSubject("Fw: Lunch")).toBe("Fw: Lunch");
    expect(forwardSubject("Re: Lunch")).toBe("Fwd: Re: Lunch");
  });
});

describe("quoting", () => {
  it("quotes the original's own HTML in Gmail's quote block", () => {
    expect(quoteHtml(source({ html: "<table><tr><td><b>Noon?</b></td></tr></table>" }), date)).toBe(
      '<div class="gmail_quote"><p>On Thu, Oct 9, Jane &lt;jane@z.example&gt; wrote:</p>' +
        '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">' +
        "<table><tr><td><b>Noon?</b></td></tr></table></blockquote></div>",
    );
  });

  it("plain-text originals are quoted as escaped paragraphs", () => {
    expect(quoteHtml(source({ text: "a <b>\n\nJ" }), date)).toContain(
      "<p>a &lt;b&gt;</p><p>J</p></blockquote>",
    );
  });

  it("the text copy quotes each line behind >", () => {
    expect(quoteText(source(), date)).toBe(
      "On Thu, Oct 9, Jane <jane@z.example> wrote:\n> Noon?\n>\n> J",
    );
  });

  it("forwards carry the original's headers", () => {
    expect(forwardText(source(), date)).toBe(
      "---------- Forwarded message ---------\nFrom: Jane <jane@z.example>\nDate: Thu, Oct 9\n" +
        "Subject: Lunch\nTo: me@x.example, Bob <bob@z.example>\nCc: carol@z.example\n\nNoon?\n\nJ",
    );
    expect(forwardHtml(source({ html: "<i>x</i>" }), date)).toContain(
      "Cc: carol@z.example</p><i>x</i>",
    );
  });

  it("sending puts the quote after what was written, in both copies", () => {
    const d = replyDraft("reply", source(), identities, "me@x.example", date);
    const out = toOutgoing({ ...d, html: "<p>Sure</p>", text: "Sure" });
    expect(out.text).toBe(`Sure\n\n${d.quoteText}`);
    expect(out.html).toBe(`<p style="margin:0">Sure</p><div><br></div>${d.quote}`);
  });
});

describe("defaultIdentity", () => {
  it("uses the alias the mail was sent to", () => {
    const s = source({ to: [a("ALIAS@x.example")] });
    expect(defaultIdentity(identities, ME, s)?.email).toBe("alias@x.example");
  });
  it("otherwise the account's default", () => {
    expect(defaultIdentity(identities, ME)?.email).toBe("me@x.example");
    expect(defaultIdentity(identities, OTHER, source())?.email).toBe("work@y.example");
  });
});

describe("drafts", () => {
  it("a reply starts with the quote below room to write, and a fresh subject", () => {
    const d = replyDraft("replyAll", source(), identities, "me@x.example", date);
    expect(d.subject).toBe("Re: Lunch");
    expect(d.html).toBe("");
    expect(d.quote).toContain("On Thu, Oct 9");
    expect(d.replyingTo).toBe(10);
    expect(d.threadId).toBe(5);
    expect(d.showCc).toBe(true);
    expect(d.from.email).toBe("me@x.example");
  });

  it("a forward has no recipients yet", () => {
    const d = replyDraft("forward", source(), identities, "me@x.example", date);
    expect(d.to).toEqual([]);
    expect(d.subject).toBe("Fwd: Lunch");
    expect(sendProblem(d)).toBe("Add at least one recipient.");
  });

  it("flags invalid recipients", () => {
    const d = { ...newDraft(identities, ME, "me@x.example"), to: [a("bob")] };
    expect(sendProblem(d)).toBe("“bob” isn’t a valid email address.");
    expect(sendProblem({ ...d, to: [a("bob@z.example")] })).toBeNull();
  });

  it("knows when closing would lose something", () => {
    const fresh = newDraft(identities, ME, "me@x.example");
    expect(hasChanges(fresh)).toBe(false);
    expect(hasChanges({ ...fresh, subject: "Hi" })).toBe(true);
    const reply = replyDraft("reply", source(), identities, "me@x.example", date);
    expect(hasChanges(reply)).toBe(false);
    expect(hasChanges({ ...reply, edited: true })).toBe(true);
  });

  it("a reopened draft's marked signature goes under the text, as it was written", () => {
    const d = resumedDraft(
      {
        draft: 9,
        accountId: ME,
        from: { name: null, email: "me@x.example" },
        to: [],
        cc: [],
        bcc: [],
        subject: "Notes",
        html: '<p>Hey</p><div><br></div><div class="gmail_signature"><p>Jordan</p></div>',
        text: "Hey\n\nJordan",
        files: [],
        replyingTo: null,
        threadId: 3,
      },
      44,
    );
    expect([d.html, d.text, d.signature]).toEqual(["<p>Hey</p>", "Hey", "<p>Jordan</p>"]);
    expect(d.signatureInBody).toBe(false);
    expect(hasChanges(d)).toBe(false);
  });

  it("a reopened draft isn't changed by opening it, only by editing", () => {
    const file = { filename: "a.txt", mimeType: "text/plain", data: "aGVsbG8=" };
    const d = resumedDraft(
      {
        draft: 9,
        accountId: ME,
        from: { name: null, email: "me@x.example" },
        to: [{ name: "Jordan", email: "jordan@x.example" }],
        cc: [],
        bcc: [],
        subject: "What's up?",
        html: "<p>Hey</p>",
        text: "Hey",
        files: [file],
        replyingTo: null,
        threadId: 3,
      },
      44,
    );
    expect(hasChanges(d)).toBe(false);
    expect(hasChanges({ ...d, edited: true })).toBe(true);
    expect(hasChanges({ ...d, subject: "Hi" })).toBe(true);
    expect(hasChanges({ ...d, to: [] })).toBe(true);
    expect(hasChanges({ ...d, attachments: [] })).toBe(true);
  });

  it("choosing another account's address moves the draft to that account", () => {
    const d = withIdentity(newDraft(identities, ME, "me@x.example"), identities[2]!);
    expect(d.accountId).toBe(OTHER);
    expect(d.from).toEqual({ name: "Work", email: "work@y.example" });
  });
});

it("new mail starts from the account being viewed, else the first", () => {
  expect(accountForNew({ kind: "only", ids: [2] }, [1, 2])).toBe(2);
  expect(accountForNew({ kind: "all" }, [1, 2])).toBe(1);
  expect(accountForNew({ kind: "only", ids: [1, 2] }, [1, 2])).toBe(1);
  expect(accountForNew({ kind: "all" }, [])).toBeUndefined();
});

it("sent HTML keeps the editor's spacing and blank lines", () => {
  expect(emailHtml('<p>Hi</p><p></p><p style="text-align: center">x</p>')).toBe(
    '<p style="margin:0">Hi</p><p style="margin:0"><br></p><p style="margin:0;text-align: center">x</p>',
  );
});

describe("signatures", () => {
  const sig = '<div><font color="#1c3a6b" size="4"><b>Jordan</b></font><br>Designer</div>';
  const signed: Identity[] = [
    { ...identities[0]!, signature: sig },
    { ...identities[1]!, signature: "<p>— Alias</p><p><br></p>" },
    identities[2]!,
  ];

  it("keep Gmail's HTML as is (outside the editor), minus trailing empty lines", () => {
    const d = newDraft(signed, ME, "me@x.example");
    expect(d.html).toBe("");
    expect(d.signature).toBe(sig);
    const r = replyDraft(
      "reply",
      source({ to: [a("alias@x.example")] }),
      signed,
      "me@x.example",
      date,
    );
    expect(r.signature).toBe("<p>— Alias</p>");
    expect(newDraft(signed, OTHER, "work@y.example").signature).toBe("");
    expect(trimSignature("<p>Jordan</p><p><br></p><div>&nbsp;</div><br>")).toBe("<p>Jordan</p>");
  });

  it("switching From swaps the signature, even after typing", () => {
    const d = { ...replyDraft("reply", source(), signed, "me@x.example", date), edited: true };
    const swapped = withIdentity(d, signed[1]!);
    expect(swapped.signature).toBe("<p>— Alias</p>");
    expect(swapped.edited).toBe(true);
  });

  it("is sent after a blank line, in Gmail's wrapper, before the quote", () => {
    const d = replyDraft("reply", source(), signed, "me@x.example", date);
    const out = toOutgoing({ ...d, html: "<p>Hi</p>", text: "Hi" });
    expect(out.html).toBe(
      `<p style="margin:0">Hi</p><div><br></div><div class="gmail_signature">${sig}</div>` +
        `<div><br></div>${d.quote}`,
    );
    expect(out.text).toBe(`Hi\n\nJordan\nDesigner\n\n${d.quoteText}`);
  });
});

it("attachments count as changes, report their size, and respect Gmail's limit", () => {
  const d = { ...newDraft(identities, ME, "me@x.example"), to: [a("b@z.example")] };
  const file = { filename: "a.txt", mimeType: "text/plain", data: "aGVsbG8=" };
  expect(attachmentSize(file)).toBe(5);
  expect(hasChanges({ ...d, to: [], attachments: [file] })).toBe(true);
  expect(toOutgoing({ ...d, attachments: [file] }).attachments).toEqual([file]);
  const huge = { ...file, data: "A".repeat(Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 8) };
  expect(sendProblem({ ...d, attachments: [huge] })).toBe(
    "Attachments are over Gmail’s 25 MB limit.",
  );
});

it("a resumed draft goes inline when it's a reply, in the card otherwise", () => {
  const opened = {
    draft: 9,
    accountId: ME,
    threadId: 5,
    from: a("me@x.example"),
    to: [a("bob@z.example")],
    cc: [],
    bcc: [a("boss@x.example")],
    subject: "Re: Lunch",
    html: "<p>Sure</p>",
    text: "Sure",
    replyingTo: 10,
    files: [{ filename: "a.txt", mimeType: "text/plain", data: "aGk=" }],
  };
  const reply = resumedDraft(opened, 77);
  expect(reply.attachments.map((f) => f.filename)).toEqual(["a.txt"]);
  expect(reply.resumedFrom).toBe(77);
  expect([reply.kind, reply.threadId, reply.savedId, reply.showBcc]).toEqual(["reply", 5, 9, true]);
  expect(reply.signature).toBe("");
  // Review: its signature was saved in the text, so changing From (Send
  // again's copy too, reopened) doesn't add another.
  expect(withIdentity(reply, { ...identities[2]!, signature: "<p>-- Work</p>" }).signature).toBe(
    "",
  );
  const fresh = resumedDraft({ ...opened, replyingTo: null, html: "", text: "a\n\nb" }, 78);
  expect([fresh.kind, fresh.threadId, fresh.html]).toEqual(["new", null, "<p>a</p><p>b</p>"]);
});

it("a forward carries the original's files; replies don't", () => {
  const pdf = { id: 3, messageId: 10, filename: "plan.pdf", mimeType: "application/pdf", size: 9 };
  const fwd = replyDraft(
    "forward",
    source({ attachments: [pdf] }),
    identities,
    "me@x.example",
    date,
  );
  expect(fwd.forwarded).toEqual([pdf]);
  expect(toOutgoing({ ...fwd, to: [a("b@z.example")] }).forwarded).toEqual([3]);
  expect(
    replyDraft("reply", source({ attachments: [pdf] }), identities, "me@x.example", date).forwarded,
  ).toEqual([]);
});

it("replies and forwards carry the quote's embedded images", () => {
  const d = replyDraft("reply", source({ inlineImages: [7] }), identities, "me@x.example", date);
  expect(toOutgoing({ ...d, to: [a("b@z.example")] }).inlineImages).toEqual([7]);
});

it("switching kind keeps the writing and swaps recipients and quote", () => {
  const src = source();
  const reply = {
    ...replyDraft("reply", src, identities, "me@x.example", date),
    html: "<p>Hi</p>",
    text: "Hi",
    edited: true,
    bcc: [a("hidden@z.example")],
  };
  const fwd = switchedKind(reply, replyDraft("forward", src, identities, "me@x.example", date));
  expect([fwd.id, fwd.kind, fwd.html, fwd.to, fwd.bcc]).toEqual([
    reply.id,
    "forward",
    "<p>Hi</p>",
    [],
    [a("hidden@z.example")],
  ]);
  expect(fwd.subject).toBe(forwardSubject(src.subject));
  expect(fwd.quote).toBe(forwardHtml(src, date));
  expect(canSwitchKind(reply)).toBe(true);
  expect(canSwitchKind({ ...reply, resumedFrom: 9 })).toBe(false);
});

describe("sendAgainDraft", () => {
  const file = { id: 9, filename: "Invoice 2041.pdf", mimeType: "application/pdf", size: 1200 };
  const sent: SendAgainSource = {
    accountId: ME,
    from: a("Alias@X.example"),
    to: [a("lena@z.example", "Lena")],
    cc: [a("ben@z.example")],
    bcc: [a("books@x.example")],
    bccUnknown: false,
    fromStillYours: true,
    imagesLeftOut: 0,
    subject: "Invoice 2041",
    html: "<p>Attached is the invoice.</p><p>-- Alex</p>",
    text: "Attached is the invoice.\n\n-- Alex",
    attachments: [file as never],
  };
  const withSig = identities.map((i) => ({ ...i, signature: "<p>-- current</p>" }));

  it("is a new message from the same address, to the same people, with the same subject", () => {
    const d = sendAgainDraft(sent, withSig, "me@x.example");
    expect(d.kind).toBe("new");
    expect(d.accountId).toBe(ME);
    // The alias as Gmail names it, not as the original spelled it.
    expect(d.from).toEqual({ name: "Alias", email: "alias@x.example" });
    expect([d.to, d.cc, d.bcc]).toEqual([sent.to, sent.cc, sent.bcc]);
    expect([d.showCc, d.showBcc]).toEqual([true, true]);
    expect(d.subject).toBe("Invoice 2041");
    // Not tied to the original: a new message, not a reply.
    expect([d.replyingTo, d.threadId, d.quote]).toEqual([null, null, ""]);
  });

  it("keeps the body as sent, without adding the current signature again", () => {
    const d = sendAgainDraft(sent, withSig, "me@x.example");
    expect(d.html).toBe(sent.html);
    expect(d.text).toContain("Attached is the invoice.");
    expect(d.signature).toBe("");
  });

  it("brings the files along and says so; says when Bcc couldn't be read", () => {
    const d = sendAgainDraft(sent, identities, "me@x.example");
    expect(d.forwarded).toEqual([file]);
    expect(d.sendAgainNote).toEqual({
      files: 1,
      bccUnknown: false,
      imagesLeftOut: 0,
      fromNoLongerYours: null,
    });
    const unknown = sendAgainDraft(
      { ...sent, bcc: [], bccUnknown: true, attachments: [] },
      identities,
      "me@x.example",
    );
    expect(unknown.sendAgainNote).toMatchObject({ files: 0, bccUnknown: true });
    expect(unknown.showBcc).toBe(false);
    const plain = sendAgainDraft({ ...sent, attachments: [] }, identities, "me@x.example");
    expect(plain.sendAgainNote).toBeUndefined();
  });

  it("keeps the signature out when From changes (review: it's in the text)", () => {
    const d = sendAgainDraft(sent, withSig, "me@x.example");
    const moved = withIdentity(d, withSig[2]!);
    expect(moved.accountId).toBe(OTHER);
    expect(moved.signature).toBe("");
    // A new message adds its signature as before.
    expect(withIdentity(newDraft(withSig, ME, "me@x.example"), withSig[2]!).signature).not.toBe("");
  });

  it("puts a signature Gmail marked under the text, as a new message's, changing with From", () => {
    const marked = {
      ...sent,
      html: '<p>Attached is the invoice.</p><div><br></div><div class="gmail_signature"><p>Alex</p></div>',
    };
    const d = sendAgainDraft(marked, withSig, "me@x.example");
    expect(d.html).toBe("<p>Attached is the invoice.</p>");
    expect(d.text).not.toContain("Alex");
    expect(d.signature).toBe("<p>Alex</p>");
    expect(d.signatureInBody).toBe(false);
    // Sent as before: the signature in Gmail's mark under the text.
    expect(toOutgoing(d).html).toContain('<div class="gmail_signature"><p>Alex</p></div>');
    // Another address brings its own signature, as in a new message.
    expect(withIdentity(d, withSig[2]!).signature).toBe("<p>-- current</p>");
  });

  it("starts from the default address when it was sent from one no longer yours", () => {
    const d = sendAgainDraft(
      { ...sent, from: a("old@x.example"), fromStillYours: false },
      identities,
      "me@x.example",
    );
    expect(d.from.email).toBe("me@x.example");
    expect(d.sendAgainNote?.fromNoLongerYours).toBe("old@x.example");
  });

  it("sends the original's files and Bcc", () => {
    const out = toOutgoing(sendAgainDraft(sent, identities, "me@x.example"));
    expect(out.forwarded).toEqual([9]);
    expect(out.bcc).toEqual(sent.bcc);
    expect(out.replyingTo).toBeNull();
  });

  it("says what came along, and what didn't", () => {
    const note = {
      files: 2,
      bccUnknown: true,
      imagesLeftOut: 1,
      fromNoLongerYours: "old@x.example",
    };
    expect(sendAgainLines(note, 2)).toEqual([
      "Includes the 2 files from the original.",
      "An image from the original couldn’t be copied.",
      "The original’s Bcc couldn’t be read from Gmail.",
      "It was sent from old@x.example, which is no longer one of your addresses.",
    ]);
    // The files taken off: that sentence goes.
    expect(sendAgainLines(note, 0)).toHaveLength(3);
    expect(sendAgainLines({ ...note, imagesLeftOut: 3 }, 1)[1]).toBe(
      "3 images from the original couldn’t be copied.",
    );
  });

  it("makes HTML of plain-text mail", () => {
    const d = sendAgainDraft(
      { ...sent, html: null, text: "Hi\nthere" },
      identities,
      "me@x.example",
    );
    expect(d.html).toContain("Hi");
    expect(d.text).toContain("there");
  });
});
