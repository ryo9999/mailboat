import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Keeps the privacy policy (website/privacy.html) true to the code. Google's
// verification reads the policy against the app, so these fail the checks
// when the two disagree (run by `bun run check:website`, part of every check;
// the rules are tested in scripts/policy.test.ts, also against the real files).
//
// Three things are guarded:
//  - the Google permissions: every scope in `SCOPES`
//    (crates/core/src/auth/oauth.rs) has its line in the policy's list, and the
//    list names no permission the app doesn't ask for;
//  - the defaults the policy states (remote images, update checks, AI, AI
//    apps): the code's default still matches the sentence that describes it;
//  - the behavior the policy states (Spam and Trash images, tracking pixels,
//    sign-in tokens, AI apps, removing an account, update checks): the
//    functions that do it are unchanged (`BEHAVIORS`).
//
// They read Rust source as text, which is blunt but has no build step, so they
// run in the web checks that every pull request gets, site-only ones included.

/** A scope's line in the policy's list of Google permissions: the bold label that opens it. */
export const SCOPE_LABELS: Record<string, string> = {
  openid: "Your name, email address and profile picture",
  email: "Your name, email address and profile picture",
  profile: "Your name, email address and profile picture",
  "https://www.googleapis.com/auth/gmail.modify": "Gmail (read, organize, draft and send)",
  "https://www.googleapis.com/auth/gmail.settings.basic": "Gmail settings",
  "https://www.googleapis.com/auth/calendar.events.owned":
    "Google Calendar events on calendars you own",
  "https://www.googleapis.com/auth/contacts.readonly": "Google Contacts (read only)",
  "https://www.googleapis.com/auth/contacts.other.readonly": "Other contacts (read only)",
};

/** The character an HTML entity stands for, for the few a page is likely to use. */
function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** HTML as plain text: tags gone, entities decoded, whitespace collapsed (lines wrap in the source). */
export function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}

/**
 * Rust source with its comments gone (line comments and nested block
 * comments), so a line that is only commented out can't count as present.
 * String and character literals stay (a `//` inside one isn't a comment), raw
 * strings included, except that a string spanning lines becomes an empty one:
 * its lines can't pass for code.
 */
export function withoutComments(rust: string): string {
  let out = "";
  let i = 0;
  while (i < rust.length) {
    const c = rust[i]!;
    const next = rust[i + 1];
    const raw = /^b?r(#*)"/.exec(rust.slice(i, i + 40));
    if (rust.startsWith("'\"'", i)) {
      out += "'\"'";
      i += 3;
    } else if (raw && !/[\w]/.test(rust[i - 1] ?? " ")) {
      // r#"…"#: ends at a quote followed by as many hashes as it opened with.
      const closing = `"${"#".repeat(raw[1]!.length)}`;
      const end = rust.indexOf(closing, i + raw[0].length);
      const stop = end === -1 ? rust.length : end + closing.length;
      const literal = rust.slice(i, stop);
      out += literal.includes("\n") ? '""' : literal;
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      while (j < rust.length && rust[j] !== '"') j += rust[j] === "\\" ? 2 : 1;
      const literal = rust.slice(i, j + 1);
      out += literal.includes("\n") ? '""' : literal;
      i = j + 1;
    } else if (c === "/" && next === "/") {
      while (i < rust.length && rust[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < rust.length && depth > 0) {
        if (rust.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (rust.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * The permissions `SCOPES` asks for, as Google's scope strings: the entries of
 * `pub const SCOPES` in oauth.rs, with each named constant looked up. Throws
 * when the array can't be read, so a refactor fails loudly instead of passing
 * an empty list.
 */
export function parseScopes(scopesSource: string): string[] {
  const source = withoutComments(scopesSource);
  const array = /pub const SCOPES: \[&str; (\d+)\] = \[([\s\S]*?)\];/.exec(source);
  if (!array) throw new Error("pub const SCOPES is not in oauth.rs in the form this check reads");
  const constants = new Map<string, string>();
  for (const m of source.matchAll(/pub const ([A-Z_]+): &str = "([^"]+)";/g)) {
    constants.set(m[1]!, m[2]!);
  }
  const scopes = array[2]!
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const literal = /^"([^"]+)"$/.exec(entry);
      if (literal) return literal[1]!;
      const named = constants.get(entry);
      if (named === undefined)
        throw new Error(`SCOPES names ${entry}, which this check can't find`);
      return named;
    });
  if (scopes.length !== Number(array[1])) {
    throw new Error(`SCOPES says ${array[1]} entries but ${scopes.length} were read`);
  }
  return scopes;
}

/**
 * The lines of the policy's list of Google permissions, each with the bold
 * label that opens it (null for a line without one). Undefined when the list
 * can't be found under its heading.
 */
export function policyPermissionItems(policyHtml: string): (string | null)[] | undefined {
  const section = /<h2>Google data the app uses and why<\/h2>([\s\S]*?)<h2>/.exec(policyHtml);
  const list = section && /<ul>([\s\S]*?)<\/ul>/.exec(section[1]!);
  if (!list) return undefined;
  return [...list[1]!.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((item) => {
    const label = /^\s*<strong>([\s\S]*?)<\/strong>/.exec(item[1]!);
    return label ? plainText(label[1]!).replace(/:$/, "") : null;
  });
}

/**
 * Problems between the permissions the app asks for and the policy's list of
 * them, one line each (empty when they agree). A permission needs a line, and
 * a line needs a permission: the policy says only what the code does. A label
 * shared by several scopes (name, email address and picture) needs all of them.
 */
export function scopeProblems(scopes: string[], policyHtml: string): string[] {
  const items = policyPermissionItems(policyHtml);
  if (!items) {
    return ["privacy.html: can't find the list of Google permissions under its heading"];
  }
  const problems: string[] = [];
  if (items.includes(null)) {
    problems.push(
      "privacy.html: a line in the list of Google permissions has no bold label, so it can't be checked against SCOPES",
    );
  }
  const labels = items.filter((label): label is string => label !== null);
  const asked = new Set<string>();
  for (const scope of scopes) {
    const label = SCOPE_LABELS[scope];
    if (label === undefined) {
      problems.push(
        `SCOPES asks for ${scope}, which has no line in the policy: add the line to privacy.html and to SCOPE_LABELS in scripts/policy.ts`,
      );
    } else {
      asked.add(label);
    }
  }
  for (const label of asked) {
    if (!labels.includes(label)) {
      problems.push(`SCOPES asks for a permission the policy doesn't list: "${label}"`);
    }
    for (const [scope, own] of Object.entries(SCOPE_LABELS)) {
      if (own === label && !scopes.includes(scope)) {
        problems.push(
          `the policy's "${label}" covers ${scope}, which SCOPES no longer asks for: change the line, or the scope is missing`,
        );
      }
    }
  }
  for (const label of labels) {
    if (!asked.has(label)) {
      problems.push(
        `privacy.html lists "${label}", but SCOPES doesn't ask for it: remove the line, or the permission was dropped`,
      );
    }
  }
  return problems;
}

/**
 * A Rust item's text: from its opening line to the closing brace indented as
 * far as that line (rustfmt's layout), so an item inside an `impl` or a test
 * module ends where it ends, not at the end of the block around it.
 */
function rustItem(source: string, header: string): string | undefined {
  if (header === "") return source;
  const start = source.indexOf(header);
  if (start === -1) return undefined;
  const before = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
  const indent = /^[ \t]*$/.test(before) ? before : "";
  const closing = `\n${indent}}\n`;
  const end = source.indexOf(closing, start);
  return end === -1 ? undefined : source.slice(start, end + closing.length);
}

/**
 * A function's text with comments gone and white space collapsed, so a claim
 * can pin the whole of a small function: any change to it fails the check, and
 * nothing written to look like one of its lines can stand in for it.
 */
export function itemText(source: string, header: string): string | undefined {
  const item = rustItem(withoutComments(source), header);
  return item === undefined ? undefined : item.replace(/\s+/g, " ").trim();
}

/** Where the code decides a default, as a path from the repository's root. */
const SETTINGS_RS = "crates/core/src/settings.rs";
const UPDATES_RS = "src-tauri/src/updates.rs";
const TAURI_CONF = "src-tauri/tauri.conf.json";
// TypeScript: the Settings → AI rule a policy sentence depends on.
const PROVIDERS_TS = "src/features/ai/model/providers.ts";
const SCOPES_RS = "crates/core/src/auth/oauth.rs";
const DEFAULT_SOURCES = [SCOPES_RS, SETTINGS_RS, UPDATES_RS, TAURI_CONF, PROVIDERS_TS];

type Claim = {
  /**
   * Whole sentences of the policy, as they read once tags and line breaks are
   * gone. `<site>` stands for the website's address, which has to be the
   * updater's (the brand check keeps the app's name out of scripts).
   */
  says: string[];
  /** The Rust file, and the item in it ("" for the whole file), that makes it true. */
  file: string;
  item: string;
  /** Lines the item must contain. */
  lines: string[];
  /**
   * For a small function: its whole text (`itemText`), which must be exactly
   * this. `lines` is then not used.
   */
  exact?: string;
};

const APP_DEFAULT = "impl Default for AppSettings {";
const AI_DEFAULT = "impl Default for AiSettings {";

/**
 * The defaults the policy states, each with the whole sentences that state it
 * and the lines in the code that make it true. Whole sentences, so a
 * qualifier added to one fails here; changing a default, or the way the
 * policy puts it, means changing both, and this table with them.
 */
export const CLAIMS: Claim[] = [
  {
    says: [
      "Remote images load by default, and the app downloads the images of new mail as it arrives, so the server that hosts them is contacted before you open the message.",
    ],
    file: SETTINGS_RS,
    item: APP_DEFAULT,
    lines: ["remote_images: RemoteImages::Load,", "image_prefetch: true,"],
  },
  {
    // The fork removed the official update server so an upstream release
    // can't replace it. The check below also requires the address list to
    // stay empty.
    says: ["This fork doesn't check for updates."],
    file: SETTINGS_RS,
    item: APP_DEFAULT,
    lines: ["auto_check_updates: false,"],
  },
  {
    says: ["Nothing goes to Claude or ChatGPT unless you choose one in Settings → AI."],
    file: SETTINGS_RS,
    item: APP_DEFAULT,
    lines: ["ai: AiSettings::default(),"],
  },
  {
    says: ["Nothing goes to Claude or ChatGPT unless you choose one in Settings → AI."],
    file: SETTINGS_RS,
    item: AI_DEFAULT,
    lines: [
      "connected: Vec::new(),",
      "reader_provider: AiProvider::Apple,",
      "writing_provider: AiProvider::Apple,",
      'list_summaries: cfg!(target_os = "macos").then_some(AiProvider::Apple),',
    ],
  },
  {
    // The rule lives in the Settings → AI screen, not in Rust's defaults, so it
    // is pinned whole; that the screen calls it is tested in AiSection.test.tsx.
    says: [
      "Choosing Claude or ChatGPT for the summary above a conversation changes an automatic summary to a Summarize button, so nothing is sent until you press it.",
    ],
    file: PROVIDERS_TS,
    item: "export function readerChoice(",
    lines: [],
    exact:
      'export function readerChoice( ai: Pick<AiChoices, "readerSummary">, provider: AiProvider, ): Pick<AiChoices, "readerProvider" | "readerSummary"> { const manual = leavesMac(provider) && ai.readerSummary === "auto"; return { readerProvider: provider, readerSummary: manual ? "button" : ai.readerSummary, }; }',
  },
  {
    // readerChoice's rule depends on which providers count as off the Mac.
    says: [
      "Choosing Claude or ChatGPT for the summary above a conversation changes an automatic summary to a Summarize button, so nothing is sent until you press it.",
    ],
    file: PROVIDERS_TS,
    item: "export function leavesMac(",
    lines: [],
    exact:
      'export function leavesMac(provider: AiProvider): boolean { return provider !== "apple"; }',
  },
  {
    says: [
      "If you turn off Keep saved summaries in Settings → AI, they are cleared when the app quits and when it next starts.",
    ],
    file: SETTINGS_RS,
    item: AI_DEFAULT,
    lines: ["keep_summaries: true,"],
  },
  {
    says: [
      "Images the app downloads are kept in a cache of limited size, 500 MB unless you change it in Settings → Viewing.",
    ],
    file: SETTINGS_RS,
    item: APP_DEFAULT,
    lines: ["image_cache_mb: 500,"],
  },
  {
    says: [
      "AI apps, only if you turn them on.",
      "It is off for every account until you turn it on, it can never send, and Spam and Trash are never shared.",
    ],
    file: SETTINGS_RS,
    item: APP_DEFAULT,
    lines: ["mcp: McpSettings::default(),"],
  },
  {
    says: [
      "It is off for every account until you turn it on, it can never send, and Spam and Trash are never shared.",
    ],
    file: SETTINGS_RS,
    item: "pub struct McpSettings {",
    lines: ["pub read: Vec<AccountId>,", "pub drafts: Vec<AccountId>,"],
  },
];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether the policy has this sentence whole: at the start of a sentence (so
 * "It is false that…" in front of it doesn't pass) and ending where it ends.
 * `<site>` is the updater's host.
 */
function policyHas(policy: string, sentence: string, host: string): boolean {
  const pattern = sentence.split("<site>").map(escaped).join(escaped(host));
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the pattern is our own sentence, escaped
  return new RegExp(`(?:^|[.!?] )${pattern}(?: |$)`).test(policy);
}

/** The host the app's updater fetches from, per tauri.conf.json (undefined if it can't be read). */
function updaterHost(tauriConf: string | undefined): string | undefined {
  try {
    const conf = JSON.parse(tauriConf ?? "") as {
      plugins?: { updater?: { endpoints?: string[] } };
    };
    return new URL(conf.plugins?.updater?.endpoints?.[0] ?? "").host;
  } catch {
    return undefined;
  }
}

/**
 * Whether the item has this line as its own line, once: not inside a string,
 * not behind a conditional-compilation attribute (on it or above it), and not
 * set again by another line (which would win).
 */
function hasActiveLine(item: string, line: string): boolean {
  const lines = item.split("\n").map((l) => l.trim());
  const at = lines.indexOf(line);
  if (at === -1) return false;
  for (let i = at - 1; i >= 0; i--) {
    if (lines[i] === "") continue;
    if (lines[i]!.startsWith("#[")) return false;
    break;
  }
  const key = line.split(/[:=]/)[0]!.trim();
  return lines.filter((l) => l.startsWith(`${key}:`) || l.startsWith(`${key} =`)).length === 1;
}

/** Whether the attributes just above `pub struct McpSettings` derive `Default`. */
function mcpDerivesDefault(source: string): boolean {
  const at = source.indexOf("pub struct McpSettings");
  if (at === -1) return false;
  const above = source.slice(0, at).split("\n");
  const attributes: string[] = [];
  for (let i = above.length - 1; i >= 0; i--) {
    const line = above[i]!.trim();
    if (line === "") continue;
    if (!line.startsWith("#[")) break;
    attributes.push(line);
  }
  return attributes.some((a) => /^#\[derive\([^)]*\bDefault\b[^)]*\)\]$/.test(a));
}

/**
 * Problems between the defaults the policy states and the code, one line
 * each. `sources` holds the Rust files by path (`POLICY_SOURCES`). A sentence
 * missing from the policy is a problem too: change that claim in CLAIMS on
 * purpose, or put the sentence back.
 */
export function claimProblems(policyHtml: string, sources: Record<string, string>): string[] {
  const policy = plainText(policyHtml);
  const host = updaterHost(sources[TAURI_CONF]);
  const problems: string[] = [];
  const reported = new Set<string>();
  const report = (problem: string) => {
    if (!reported.has(problem)) problems.push(problem);
    reported.add(problem);
  };
  // A policy sentence may name the updater's host. A fork with no updater
  // (endpoints empty) has none, and only fails if a claim still asks for it.
  const needsHost = CLAIMS.some((claim) =>
    claim.says.some((sentence) => sentence.includes("<site>")),
  );
  if (needsHost && host === undefined) {
    report(
      `${TAURI_CONF}: can't read the updater's address, which the policy's address must match`,
    );
  }
  for (const claim of CLAIMS) {
    for (const sentence of claim.says) {
      if (!policyHas(policy, sentence, host ?? "")) {
        report(
          `privacy.html no longer says "${sentence.slice(0, 70)}…" as a whole: update CLAIMS in scripts/policy.ts to match`,
        );
      }
    }
    const text = sources[claim.file];
    if (claim.exact !== undefined) {
      const now = text === undefined ? undefined : itemText(text, claim.item);
      if (now === undefined) {
        report(`${claim.file}: can't find "${claim.item}" for the policy's "${claim.says[0]}"`);
      } else if (now !== claim.exact) {
        report(
          `the policy says "${claim.says[0]!.slice(0, 70)}…", but ${claim.file} (${claim.item}) changed: change the code and the policy together, then update CLAIMS`,
        );
      }
      continue;
    }
    const item = text === undefined ? undefined : rustItem(withoutComments(text), claim.item);
    if (item === undefined) {
      report(`${claim.file}: can't find "${claim.item}" for the policy's "${claim.says[0]}"`);
      continue;
    }
    for (const line of claim.lines) {
      if (!hasActiveLine(item, line)) {
        report(
          `the policy says "${claim.says[0]!.slice(0, 70)}…", but ${claim.file} ${claim.item === "" ? "" : `(${claim.item}) `}no longer has \`${line}\`: change the default and the policy together`,
        );
      }
    }
  }
  const settings = sources[SETTINGS_RS];
  if (settings !== undefined && !mcpDerivesDefault(withoutComments(settings))) {
    report(
      'the policy says AI apps are "off for every account until you turn it on", but McpSettings no longer derives Default',
    );
  }
  return problems;
}

// The behavior the policy states. A behavior has no one line that makes it
// true, so each sentence is pinned to the functions that do it, by their whole
// text (`codeText`: comments and layout aside). Changing one of them fails the
// check until someone rereads the sentence: if it still holds, update the
// `exact` text here (the failure says which); if not, change the policy. These
// are guardrails, best effort (owner, 2026-11-30): they catch a change to the
// code a sentence rests on, not every way the sentence could stop being true.
// The tests that prove the behavior run in `cargo test` as usual; they aren't
// pinned here.

const IMAGES_RS = "crates/core/src/mail/images.rs";
const SANITIZE_RS = "crates/core/src/mail/sanitize.rs";
const TOKENS_RS = "crates/core/src/auth/tokens.rs";
const MODE_RS = "src-tauri/src/mode.rs";
const COMMANDS_RS = "src-tauri/src/commands.rs";
const QUERY_RS = "crates/core/src/db/query.rs";
const MCP_FOLDER = "crates/core/src/mcp/";

/** A function the sentence rests on, and its whole text (`codeText`). */
type CodePin = { file: string; item: string; exact: string };

type Behavior = {
  /** Whole sentences of the policy, as in CLAIMS. */
  says: string[];
  code: CodePin[];
  /** Text no Rust file in the folder (or under it) may have, comments aside. */
  never?: { folder: string; text: string[] };
  /** Anything else to check, on the sources; a problem, or undefined. */
  check?: (sources: Record<string, string>) => string | undefined;
};

/**
 * A function's text as `itemText` gives it, with the white space beside
 * punctuation gone too, so moving `.map_err(…)` to the next line, or any
 * other change of layout, isn't a change.
 */
export function codeText(source: string, header: string): string | undefined {
  return itemText(source, header)?.replace(/\s*([^\w\s])\s*/g, "$1");
}

/** The updater's addresses, from tauri.conf.json (undefined if they can't be read). */
function updaterEndpoints(tauriConf: string | undefined): string[] | undefined {
  try {
    const conf = JSON.parse(tauriConf ?? "") as {
      plugins?: { updater?: { endpoints?: unknown } };
    };
    const endpoints = conf.plugins?.updater?.endpoints;
    return Array.isArray(endpoints) && endpoints.every((e) => typeof e === "string")
      ? endpoints
      : undefined;
  } catch {
    return undefined;
  }
}

export const BEHAVIORS: Behavior[] = [
  {
    says: ["Spam never loads them, and Trash doesn't unless you've allowed the sender."],
    code: [
      {
        file: IMAGES_RS,
        item: "pub fn image_policy(",
        exact:
          "pub fn image_policy(default:RemoteImages,c:ImageContext)->ImagePolicy{if c.in_spam{return ImagePolicy::BlockedInSpam;}match c.sender_choice{Some(true)=>ImagePolicy::LoadedForSender,Some(false)=>ImagePolicy::BlockedForSender,None if c.in_trash=>ImagePolicy::BlockedInTrash,None=>match default{RemoteImages::Load=>ImagePolicy::LoadedByDefault,RemoteImages::Correspondents if c.wrote_to_sender=>ImagePolicy::LoadedByDefault,RemoteImages::Correspondents=>ImagePolicy::BlockedNotWrittenTo,RemoteImages::Block=>ImagePolicy::BlockedByDefault,},}}",
      },
      {
        file: IMAGES_RS,
        item: "pub fn allows(self)",
        exact:
          "pub fn allows(self)->bool{matches!(self,Self::LoadedByDefault|Self::LoadedForSender)}",
      },
      {
        file: IMAGES_RS,
        item: "pub fn policy_for_message(",
        exact:
          'pub fn policy_for_message(conn:&Connection,message:MessageId)->Result<(ImagePolicy,String)>{let sender:String=conn.query_row("SELECT from_email FROM messages WHERE id=?1",[message],|r|r.get(0),).map_err(CoreError::from)?;let sender_choice=store::sender_image_choice(conn,&sender)?;let(in_spam,in_trash)=store::message_spam_trash(conn,message)?;let default=crate::settings::load(conn)?.remote_images;let wrote_to_sender=default==RemoteImages::Correspondents&&crate::compose::contacts::wrote_to(conn,&sender)?;let policy=image_policy(default,ImageContext{in_spam,in_trash,sender_choice,wrote_to_sender,},);Ok((policy,sender))}',
      },
    ],
  },
  {
    // The function that tells a tracker, whatever the image setting; the
    // list of trackers it reads can grow without changing it.
    says: ["Known tracking pixels are always removed."],
    code: [
      {
        file: SANITIZE_RS,
        item: "fn looks_like_tracker(",
        exact:
          'fn looks_like_tracker(src:&str,width:Option<String>,height:Option<String>,style:Option<String>,)->bool{let address=remote_address(src);let lower=address.as_ref().map_or_else(||src.to_string(),|u|u.to_string()).to_ascii_lowercase();let host=address.and_then(|u|{u.host_str().map(|h|h.trim_end_matches(\'.\').to_ascii_lowercase())}).unwrap_or_default();let style=style.unwrap_or_default().replace(\'\',"").to_ascii_lowercase();let hidden=style.contains("display:none")||style.contains("visibility:hidden")||(style.contains("width:1px")&&style.contains("height:1px"))||(style.contains("width:0")&&style.contains("height:0"));(is_tiny(width)&&is_tiny(height))||hidden||TRACKER_HOSTS.iter().any(|t|{host==*t||host.ends_with(&format!(".{t}"))||(t.ends_with(\'.\')&&host.starts_with(t))})||TRACKER_PATHS.iter().any(|p|lower.contains(p))}',
      },
    ],
  },
  {
    says: [
      "Sign-in tokens are kept in your system's keychain (macOS Keychain or Windows Credential Manager), never in a file.",
    ],
    code: [
      // The demo signs nobody in, so it keeps its made-up tokens in memory.
      {
        file: MODE_RS,
        item: "pub fn secrets(self)",
        exact:
          "pub fn secrets(self)->Arc<dyn SecretStore>{match(self,self.suffix()){(Mode::Demo,_)=>Arc::new(MemoryStore::default()),(_,None)=>Arc::new(KeyringStore::default()),(_,Some(suffix))=>Arc::new(KeyringStore::with_service(&keychain_service(suffix))),}}",
      },
      {
        file: TOKENS_RS,
        item: "impl SecretStore for KeyringStore {",
        exact:
          "impl SecretStore for KeyringStore{fn get(&self,key:&str)->Result<Option<String>>{let entry=keyring::Entry::new(&self.service,key).map_err(keychain_err)?;match entry.get_password(){Ok(v)=>Ok(Some(v)),Err(keyring::Error::NoEntry)=>Ok(None),Err(e)=>Err(keychain_err(e)),}}fn set(&self,key:&str,value:&str)->Result<()>{keyring::Entry::new(&self.service,key).and_then(|e|e.set_password(value)).map_err(keychain_err)}fn delete(&self,key:&str)->Result<()>{let entry=keyring::Entry::new(&self.service,key).map_err(keychain_err)?;match entry.delete_credential(){Ok(())|Err(keyring::Error::NoEntry)=>Ok(()),Err(e)=>Err(keychain_err(e)),}}}",
      },
    ],
  },
  {
    // Off for every account: CLAIMS pins McpSettings' default. Never sends:
    // no file of the AI apps' server names a way to send, and the Rust test
    // `the_tools_are_reading_and_drafts_only` (crates/core/tests/mcp.rs)
    // checks the tools it offers. Spam and Trash: the filter its reads use.
    says: [
      "It is off for every account until you turn it on, it can never send, and Spam and Trash are never shared.",
    ],
    code: [
      {
        file: QUERY_RS,
        item: "macro_rules! outside_spam_trash {",
        exact: 'macro_rules!outside_spam_trash{()=>{""};}',
      },
    ],
    // The ways the app sends: GmailClient::send_message, and compose's send
    // and send_with_files, which call it.
    never: {
      folder: MCP_FOLDER,
      text: ["send_message", "send_with_files", "compose::send("],
    },
  },
  {
    says: [
      "Remove an account in Settings → Accounts to delete its cached mail, summaries, downloaded images and sign-in from your computer, and to ask Google to end its access.",
    ],
    code: [
      {
        file: TOKENS_RS,
        item: "pub async fn remove_account_revoking(",
        exact:
          "pub async fn remove_account_revoking(db:&crate::db::Db,secrets:&dyn SecretStore,http:&reqwest::Client,endpoint:Option<&str>,account:crate::model::AccountId,images_dir:&std::path::Path,)->Result<bool>{let revoked=match endpoint{Some(endpoint)=>revoke_refresh_token(db,secrets,http,endpoint,account).await,None=>true,};remove_account(db,secrets,account,images_dir)?;Ok(revoked)}",
      },
      {
        file: TOKENS_RS,
        item: "pub fn remove_account(",
        exact:
          "pub fn remove_account(db:&crate::db::Db,secrets:&dyn SecretStore,account:crate::model::AccountId,images_dir:&std::path::Path,)->Result<()>{let sub=crate::db::accounts::google_sub(&db.conn(),account)?;let smtp_keys:Vec<String>=crate::smtp::store::list(&db.conn(),account)?.into_iter().map(|identity|crate::smtp::password_key(identity.id)).collect();crate::mail::prefetch::remove_account_images(images_dir,account)?;secrets.delete(&refresh_token_key(&sub))?;for key in smtp_keys{secrets.delete(&key)?;}secrets.delete(&crate::smtp::legacy_password_key(account))?;crate::db::accounts::remove(&db.conn(),account)}",
      },
      // Whole: which accounts ask Google to end access is decided here.
      {
        file: COMMANDS_RS,
        item: "pub async fn account_remove(",
        exact:
          "pub async fn account_remove(state:State<'_,AppState>,account_id:AccountId,)->CmdResult<AccountRemoved>{state.supervisor.stop_and_wait(account_id).await;state.forget_account(account_id);let endpoint=state.demo.is_none().then_some(mail_core::auth::oauth::GOOGLE_REVOKE_URI);let revoked=tokens::remove_account_revoking(&state.db,state.secrets.as_ref(),&state.http,endpoint,account_id,&state.images.dir,).await?;Ok(AccountRemoved{revoked})}",
      },
    ],
  },
  {
    // This fork leaves the updater's address list empty, so a release from
    // the upstream project can never replace it. Upstream fixes come
    // through Git, then a new build.
    says: ["This fork doesn't check for updates."],
    code: [
      {
        file: UPDATES_RS,
        item: "async fn look(",
        exact:
          'async fn look(app:&AppHandle)->Result<Option<Update>,CoreError>{ensure_enabled(app)?;let stable=stable_endpoint().ok_or_else(||{CoreError::Other("".into(),)})?;let mut builder=app.updater_builder().timeout(REQUEST_TIMEOUT);let address=if channel(app)==UpdateChannel::Beta{beta_endpoint(&stable).ok_or_else(||CoreError::Other("The update failed.".into()))?}else{stable};let url=address.parse().map_err(|_|CoreError::Other("The update failed.".into()))?;builder=builder.endpoints(vec![url]).map_err(friendly)?;let updater=builder.build().map_err(friendly)?;updater.check().await.map_err(friendly)}',
      },
    ],
    check: (sources) => {
      const endpoints = updaterEndpoints(sources[TAURI_CONF]);
      if (endpoints === undefined) {
        return `${TAURI_CONF}: can't read the updater's addresses`;
      }
      return endpoints.length === 0
        ? undefined
        : `${TAURI_CONF}: this fork's updater has an address; it must stay empty so an official update can't replace the fork`;
    },
  },
];

/** The files the policy checks read, as paths from the repository's root. */
export const POLICY_SOURCES = [
  ...new Set([...DEFAULT_SOURCES, ...BEHAVIORS.flatMap((b) => b.code.map((c) => c.file))]),
];

/** Folders the checks read every Rust file of (`never`), from the repository's root. */
export const POLICY_FOLDERS = [
  ...new Set(BEHAVIORS.flatMap((b) => (b.never ? [b.never.folder] : []))),
];

/**
 * Problems between the behavior the policy states and the code, one line
 * each. `sources` holds the files by path (`POLICY_SOURCES`, and every Rust
 * file under `POLICY_FOLDERS`).
 */
export function behaviorProblems(policyHtml: string, sources: Record<string, string>): string[] {
  const policy = plainText(policyHtml);
  const problems: string[] = [];
  const report = (problem: string) => {
    if (!problems.includes(problem)) problems.push(problem);
  };
  for (const behavior of BEHAVIORS) {
    const said = behavior.says[0]!.slice(0, 70);
    for (const sentence of behavior.says) {
      if (!policyHas(policy, sentence, "")) {
        report(
          `privacy.html no longer says "${sentence.slice(0, 70)}…" as a whole: update BEHAVIORS in scripts/policy.ts to match`,
        );
      }
    }
    for (const pin of behavior.code) {
      const text = sources[pin.file];
      const now = text === undefined ? undefined : codeText(text, pin.item);
      if (now === undefined) {
        report(`${pin.file}: can't find "${pin.item}" for the policy's "${said}…"`);
      } else if (now !== pin.exact) {
        report(
          `the policy says "${said}…", but ${pin.file} (${pin.item}) changed: if it still does what the policy says, update its exact text in BEHAVIORS; if not, change the policy`,
        );
      }
    }
    if (behavior.never) {
      const { folder, text: banned } = behavior.never;
      const files = Object.keys(sources).filter((p) => p.startsWith(folder) && p.endsWith(".rs"));
      if (files.length === 0) report(`${folder}: no Rust files found for the policy's "${said}…"`);
      for (const file of files) {
        const code = withoutComments(sources[file]!);
        for (const found of banned.filter((t) => code.includes(t))) {
          report(`the policy says "${said}…", but ${file} has \`${found}\``);
        }
      }
    }
    const problem = behavior.check?.(sources);
    if (problem !== undefined) report(problem);
  }
  return problems;
}

/**
 * The files the checks read, from the repository at `root`, by path from
 * there: `POLICY_SOURCES`, and every Rust file anywhere under
 * `POLICY_FOLDERS`. A file that isn't there is left out, so the check that
 * needs it reports it.
 */
export function readPolicySources(root: string): Record<string, string> {
  const inFolders = POLICY_FOLDERS.flatMap((folder) =>
    existsSync(join(root, folder))
      ? readdirSync(join(root, folder), { recursive: true })
          .map((name) => String(name).replaceAll("\\", "/"))
          .filter((name) => name.endsWith(".rs"))
          .map((name) => `${folder}${name}`)
      : [],
  );
  const sources: Record<string, string> = {};
  for (const path of [...POLICY_SOURCES, ...inFolders]) {
    if (existsSync(join(root, path))) sources[path] = readFileSync(join(root, path), "utf8");
  }
  return sources;
}

/** Every problem between the policy and the code: permissions, defaults and behavior. */
export function policyProblems(policyHtml: string, sources: Record<string, string>): string[] {
  // The source file that lists the Google permissions asked for (`SCOPES`).
  const scopesSource = sources[SCOPES_RS];
  return [
    ...(scopesSource === undefined
      ? [`${SCOPES_RS}: missing, so the permissions can't be checked`]
      : scopeProblems(parseScopes(scopesSource), policyHtml)),
    ...claimProblems(policyHtml, sources),
    ...behaviorProblems(policyHtml, sources),
  ];
}
