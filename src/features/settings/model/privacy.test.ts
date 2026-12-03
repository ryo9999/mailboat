import { describe, expect, it } from "vitest";
import type {
  AiSettings,
  AppSettings_Serialize as AppSettings,
} from "../../../platform/tauri/bindings";
import {
  cloudUses,
  isCloudProvider,
  leavesRows,
  notificationsLine,
  STAYS_ON_THIS_COMPUTER,
  staysOnThisComputer,
} from "./privacy";

// Only the fields the page reads; the rest of the settings don't matter here.
function settings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    remoteImages: "load",
    imagePrefetch: true,
    imageCacheMb: 500,
    autoCheckUpdates: true,
    updateChannel: "stable",
    ai: {
      listSummaries: "apple",
      readerSummary: "auto",
      readerProvider: "apple",
      writingProvider: "apple",
    },
    mcp: { read: [], drafts: [] },
    ...over,
  } as AppSettings;
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const row = (s: AppSettings, id: string, accounts = 2, smtp = 0) =>
  leavesRows(s, ids(accounts), smtp).find((r) => r.id === id)!;

describe("what leaves the computer", () => {
  it("lists the six places, in order", () => {
    expect(leavesRows(settings(), ids(2)).map((r) => r.id)).toEqual([
      "google",
      "smtp",
      "images",
      "updates",
      "cloudAi",
      "aiApps",
    ]);
  });

  it("lists SMTP only once an address is set up", () => {
    expect(row(settings(), "smtp").when).toBe("Never.");
    expect(row(settings(), "smtp").now).toBe("No SMTP addresses are set up.");
    const one = row(settings(), "smtp", 2, 1);
    expect(one.when).toBe("When you send from one of those addresses.");
    expect(one.now).toBe("1 SMTP address set up.");
    const two = row(settings(), "smtp", 2, 2);
    expect(two.now).toBe("2 SMTP addresses set up.");
  });

  it("says nothing goes to a cloud model when everything runs on the Mac", () => {
    const r = row(settings(), "cloudAi");
    expect(r.when).toBe("Never.");
    expect(r.now).toContain("Nothing is set to a cloud provider");
  });

  it("names each part of AI that is set to Claude or ChatGPT", () => {
    const ai = {
      listSummaries: "claude",
      readerSummary: "button",
      readerProvider: "chatgpt",
      writingProvider: "claude",
    } as AiSettings;
    expect(cloudUses(ai)).toEqual([
      "one-line summaries in the list (Claude)",
      "the summary above a conversation, when you press Summarize (ChatGPT)",
      "writing help, and translation Apple can't do (Claude)",
    ]);
    expect(row(settings({ ai }), "cloudAi").when).toBe("Only for what is set to it.");
  });

  it("leaves out a summary that is off, even with a cloud provider chosen", () => {
    const ai = {
      listSummaries: null,
      readerSummary: "off",
      readerProvider: "claude",
      writingProvider: "apple",
    } as AiSettings;
    expect(cloudUses(ai)).toEqual([]);
  });

  it("takes anything but Apple Intelligence as a cloud provider, so a new one is disclosed", () => {
    expect(isCloudProvider("claude")).toBe(true);
    expect(isCloudProvider("chatgpt")).toBe(true);
    expect(isCloudProvider("some-new-provider")).toBe(true);
    expect(isCloudProvider("apple")).toBe(false);
    expect(isCloudProvider(null)).toBe(false);
    expect(isCloudProvider(undefined)).toBe(false);
  });

  it("treats a missing reader mode as automatic, the default", () => {
    const ai = { readerProvider: "claude", writingProvider: "apple" } as AiSettings;
    expect(cloudUses(ai)).toEqual(["the summary above a conversation, automatic (Claude)"]);
  });

  it("says recent mail is downloaded on arrival, and older mail when opened", () => {
    const load = row(settings(), "images");
    expect(load.when).toContain("As recent mail arrives (the last two weeks)");
    expect(load.when).toContain("Older mail, and an image that failed to download");
    expect(row(settings({ imagePrefetch: false }), "images").when).toBe("When you open an email.");
  });

  it("says a blocked setting loads only for senders you've allowed", () => {
    const held = row(settings({ remoteImages: "block" }), "images");
    expect(held.when).toContain("Only for senders you've allowed");
    expect(held.when).not.toBe("When you open an email.");
    expect(held.now).toContain("Images are blocked until you allow a sender.");
    const later = row(settings({ remoteImages: "block", imagePrefetch: false }), "images");
    expect(later.when).toBe("Only when you open an email from a sender you've allowed.");
  });

  it("says how much of the downloaded images is kept, and what happens beyond it", () => {
    const now = row(settings({ imageCacheMb: 1000 }), "images").now;
    expect(now).toContain("kept up to 1000 MB");
    expect(now).toContain("least recently shown are removed and load again");
  });

  it("always mentions Spam, Trash and the sender's own choice", () => {
    for (const remoteImages of ["load", "correspondents", "block"] as const) {
      const now = row(settings({ remoteImages }), "images").now;
      expect(now).toContain("A choice you saved for a sender wins, except in Spam");
      expect(now).toContain("In Trash, only allowed senders load");
    }
  });

  it("says a search can reach Google and that installing tells GitHub the kind of computer", () => {
    expect(row(settings(), "google").gets).toContain("your search words");
    expect(row(settings(), "updates").gets).toContain("Installing an update also tells GitHub");
    expect(row(settings({ autoCheckUpdates: false }), "updates").when).toBe(
      "When you press Check for updates or install an update.",
    );
  });

  it("follows the update setting and channel", () => {
    expect(row(settings(), "updates").when).toBe(
      "At launch and about once a day, and when you press Check for updates or install.",
    );
    const off = row(settings({ autoCheckUpdates: false, updateChannel: "beta" }), "updates");
    expect(off.when).toBe("When you press Check for updates or install an update.");
    expect(off.now).toBe("Not checking automatically, on the Beta channel.");
  });

  it("counts only existing accounts, and drafts only where mail can also be read", () => {
    const odd = settings({ mcp: { read: [1, 9], drafts: [2, 1, 9] } as AppSettings["mcp"] });
    expect(row(odd, "aiApps", 2).now).toBe("Can read 1 of 2 accounts, and save drafts for 1.");
    const noRead = settings({ mcp: { read: [1], drafts: [2] } as AppSettings["mcp"] });
    expect(row(noRead, "aiApps", 2).now).toBe("Can read 1 of 2 accounts, and save drafts for 0.");
    const gone = settings({ mcp: { read: [7], drafts: [7] } as AppSettings["mcp"] });
    expect(row(gone, "aiApps", 0).now).toBe("Off for every account.");
  });

  it("counts the accounts AI apps may read", () => {
    expect(row(settings(), "aiApps").now).toBe("Off for every account.");
    const on = settings({ mcp: { read: [1, 2], drafts: [2] } as AppSettings["mcp"] });
    expect(row(on, "aiApps", 3).now).toBe("Can read 2 of 3 accounts, and save drafts for 1.");
  });

  it("points each row at the section where it is changed", () => {
    const where = Object.fromEntries(leavesRows(settings(), ids(1)).map((r) => [r.id, r.section]));
    expect(where).toEqual({
      google: "accounts",
      smtp: "accounts",
      images: "viewing",
      updates: "general",
      cloudAi: "ai",
      aiApps: "ai",
    });
  });
});

describe("what stays on the computer", () => {
  it("says how long saved summaries stay, and what the switch changes", () => {
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "Saved summaries stay until they are written again, cleared, or removed with their conversation or by an update, or until you quit if you turn off Keep saved summaries.",
    );
  });

  it("says SMTP passwords stay in the keychain", () => {
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "SMTP passwords, kept in the system keychain and never in a file.",
    );
  });

  it("says tracking numbers are found here and leave only on a click", () => {
    // `mail::shipment`: found when an email opens; Track package and View
    // order open the carrier's or store's page only when clicked.
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "Searching the mail stored here, and finding the sign-in codes and package tracking numbers in it. A package's number or order goes to its carrier or store only when you click Track package or View order, which open their page in your browser.",
    );
  });

  it("says how long addresses removed from suggestions are kept", () => {
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "Addresses you removed from compose suggestions, for all your accounts, until you restore them or delete all data. Removing an account keeps them.",
    );
    // Templates are kept in the cache too, for every account
    // (`mail_core::templates`): erased with all data, kept with an account.
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "Your templates, for all your accounts, until you delete them or delete all data. Removing an account keeps them.",
    );
    // Saved searches too (`mail_core::saved_searches`): erased with all
    // data; one for a single account goes with it (ON DELETE CASCADE).
    expect(STAYS_ON_THIS_COMPUTER).toContain(
      "Your saved searches, until you delete them or delete all data; one saved for a single account is deleted with that account.",
    );
  });

  it("says what notifications show, as Settings → Notifications has it", () => {
    expect(
      notificationsLine({ notificationContent: "everything", newMailNotifications: true }),
    ).toBe(
      "New-mail notifications show the sender, the subject and any sign-in code, on screen and in the system's list of notifications. Settings → Notifications can show less.",
    );
    expect(notificationsLine({ notificationContent: "sender", newMailNotifications: true })).toBe(
      "New-mail notifications show who sent the email, but not its subject or any sign-in code.",
    );
    expect(notificationsLine({ notificationContent: "nothing", newMailNotifications: true })).toBe(
      "New-mail notifications say there is new mail, but not who sent it or what it says.",
    );
    // Review: with notifications off, it says so rather than describe them.
    expect(
      notificationsLine({ notificationContent: "everything", newMailNotifications: false }),
    ).toBe("New-mail notifications are off.");
    // On the page, before the closing line about analytics.
    const lines = staysOnThisComputer({
      notificationContent: "sender",
      newMailNotifications: true,
    });
    expect(lines).toHaveLength(STAYS_ON_THIS_COMPUTER.length + 1);
    expect(lines.at(-2)).toBe(
      notificationsLine({ notificationContent: "sender", newMailNotifications: true }),
    );
    expect(lines.at(-1)).toBe(STAYS_ON_THIS_COMPUTER.at(-1));
  });

  // The cache is encrypted since 0.4.0 (mail_core::db::cache, mail_core::sealed),
  // and the page says so, with the one exception: the copy another app opens.
  it("says the cache is encrypted, and that an opened attachment's copy isn't", () => {
    const cache = STAYS_ON_THIS_COMPUTER[0];
    expect(cache).toContain("encrypted with a key kept in the system keychain");
    expect(cache).toContain(
      "unencrypted copy, deleted when the app quits or starts again once no other app has it open",
    );
  });
});
