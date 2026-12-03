import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BEHAVIORS,
  behaviorProblems,
  CLAIMS,
  claimProblems,
  parseScopes,
  plainText,
  POLICY_FOLDERS,
  policyPermissionItems,
  policyProblems,
  readPolicySources,
  SCOPE_LABELS,
  scopeProblems,
  withoutComments,
} from "./policy";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");

// The real files: the policy, and the Rust that decides what the app asks for.
const POLICY = read("website/privacy.html");
const OAUTH = read("crates/core/src/auth/oauth.rs");
// Read as check:website reads them (readPolicySources), nested folders included.
const SOURCES = readPolicySources(resolve(__dirname, ".."));
const IN_FOLDERS = Object.keys(SOURCES).filter((path) =>
  POLICY_FOLDERS.some((folder) => path.startsWith(folder)),
);
const SETTINGS_PATH = "crates/core/src/settings.rs";
const UPDATES_PATH = "src-tauri/src/updates.rs";
const PROVIDERS_PATH = "src/features/ai/model/providers.ts";
const TAURI_CONF_PATH = "src-tauri/tauri.conf.json";

const OAUTH_FIXTURE = `
pub const SCOPES: [&str; 3] = [
    "openid",
    // A comment, with a "quoted" word and a URL: https://example.com/x
    GMAIL_SCOPE,
    "https://www.googleapis.com/auth/calendar.events.owned", // trailing comment
];
pub const GMAIL_SCOPE: &str = "https://www.googleapis.com/auth/gmail.modify";
pub const UNUSED: &str = "https://www.googleapis.com/auth/unused";
`;

const policy = (items: string[]) => `<h2>Google data the app uses and why</h2>
<p>Asks for these:</p><ul>${items.map((i) => `<li><strong>${i}:</strong> why.</li>`).join("")}</ul>
<h2>Where your data is kept</h2><ul><li><strong>Not this one:</strong> x</li></ul>`;

describe("withoutComments", () => {
  it("drops line and nested block comments, and keeps strings and characters", () => {
    const rust = [
      'let a = "// not a comment"; // gone',
      "/* gone /* nested */ still gone */ let b = 1;",
      'let c = \'"\'; let d = "a \\" /* kept */";',
    ].join("\n");
    expect(withoutComments(rust)).toBe(
      [
        'let a = "// not a comment"; ',
        " let b = 1;",
        'let c = \'"\'; let d = "a \\" /* kept */";',
      ].join("\n"),
    );
  });
});

describe("withoutComments, on literals", () => {
  it("keeps a raw string whole, quotes and slashes inside it included", () => {
    expect(withoutComments('let x = r#"quote " // inside"#; let y = 1; // gone')).toBe(
      'let x = r#"quote " // inside"#; let y = 1; ',
    );
  });

  it("turns a string that spans lines into an empty one, so its lines can't pass for code", () => {
    const rust = 'let a = "one\nimage_prefetch: true,\ntwo"; let b = r#"x\ny"#;';
    expect(withoutComments(rust)).toBe('let a = ""; let b = "";');
  });
});

describe("parseScopes", () => {
  it("reads strings and named constants, ignoring comments", () => {
    expect(parseScopes(OAUTH_FIXTURE)).toEqual([
      "openid",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/calendar.events.owned",
    ]);
  });

  it("fails loudly when the array can't be read", () => {
    expect(() => parseScopes("fn main() {}")).toThrow(/pub const SCOPES/);
    expect(() => parseScopes('pub const SCOPES: [&str; 2] = ["openid", MISSING];')).toThrow(
      /MISSING/,
    );
    expect(() => parseScopes('pub const SCOPES: [&str; 3] = ["openid"];')).toThrow(
      /says 3 entries/,
    );
  });

  it("is not fooled by a commented-out older declaration above the real one", () => {
    const stale =
      '/* pub const SCOPES: [&str; 1] = ["openid"]; */\n// pub const SCOPES: [&str; 1] = ["profile"];\n';
    expect(parseScopes(stale + OAUTH_FIXTURE)).toHaveLength(3);
  });

  it("reads the real SCOPES, every one with a line in the policy", () => {
    const scopes = parseScopes(OAUTH);
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.modify");
    expect(scopes.length).toBeGreaterThanOrEqual(8);
    expect(scopeProblems(scopes, POLICY)).toEqual([]);
  });

  it("has a label for every real scope, and no label for one that isn't asked for", () => {
    // Without this, scopeProblems returning nothing could mean it checked nothing.
    expect(new Set(Object.keys(SCOPE_LABELS))).toEqual(new Set(parseScopes(OAUTH)));
  });
});

describe("scopeProblems", () => {
  const scopes = parseScopes(OAUTH_FIXTURE);
  const labels = [
    "Your name, email address and profile picture",
    "Gmail (read, organize, draft and send)",
    "Google Calendar events on calendars you own",
  ];
  // The fixture asks for openid alone; the real list asks for all three identity scopes.
  const identity = [
    "openid",
    "email",
    "profile",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar.events.owned",
  ];

  it("accepts a policy that lists exactly what is asked for", () => {
    expect(scopeProblems(identity, policy(labels))).toEqual([]);
  });

  it("reads the policy's labels from the permission list only", () => {
    expect(policyPermissionItems(policy(["Gmail settings"]))).toEqual(["Gmail settings"]);
    expect(policyPermissionItems("<h2>Other</h2>")).toBeUndefined();
  });

  it("decodes entities in a label", () => {
    expect(scopeProblems(identity, policy(labels.map((l) => l.replace(" ", "&#32;"))))).toEqual([]);
    expect(policyPermissionItems(policy(["Mail &amp; more"]))).toEqual(["Mail & more"]);
  });

  it("fails a permission the policy doesn't list", () => {
    expect(scopeProblems(identity, policy(labels.slice(0, 2)))).toEqual([
      'SCOPES asks for a permission the policy doesn\'t list: "Google Calendar events on calendars you own"',
    ]);
  });

  it("fails a line for a permission that is no longer asked for", () => {
    const problems = scopeProblems(identity, policy([...labels, "Google Contacts (read only)"]));
    expect(problems).toEqual([expect.stringContaining('lists "Google Contacts (read only)"')]);
  });

  it("fails a line with no bold label, so a permission can't be claimed in plain text", () => {
    for (const item of ["<li>Drive: full access</li>", '<li class="x">Drive: full access</li>']) {
      const html = policy(labels).replace("</ul>", `${item}</ul>`);
      expect(scopeProblems(identity, html), item).toEqual([
        expect.stringContaining("has no bold label"),
      ]);
    }
  });

  it("needs every scope behind a shared label, not just one of them", () => {
    // The policy still says name, email address and picture; SCOPES dropped two of the three.
    const problems = scopeProblems(["openid", ...identity.slice(3)], policy(labels));
    expect(problems).toEqual([
      expect.stringContaining("covers email, which SCOPES no longer asks for"),
      expect.stringContaining("covers profile, which SCOPES no longer asks for"),
    ]);
  });

  it("fails a scope that has no label at all, so a new permission can't slip in", () => {
    const withNew = [...identity, "https://www.googleapis.com/auth/drive"];
    expect(scopeProblems(withNew, policy(labels))).toEqual([
      expect.stringContaining("SCOPES asks for https://www.googleapis.com/auth/drive"),
    ]);
  });

  it("fails when the permission list can't be found", () => {
    expect(scopeProblems(scopes, "<h2>Nothing</h2>")).toEqual([
      expect.stringContaining("can't find the list of Google permissions"),
    ]);
  });
});

/** The problems found once one line of a Rust source is changed (the line has to exist). */
function changed(path: string, from: string, to: string): string[] {
  const source = SOURCES[path]!;
  expect(source).toContain(from);
  return claimProblems(POLICY, { ...SOURCES, [path]: source.replace(from, to) });
}

describe("the defaults the policy states", () => {
  it("are what the code does today", () => {
    expect(claimProblems(POLICY, SOURCES)).toEqual([]);
  });

  it("each pinned line is really in the code, so the table itself proves something", () => {
    expect(CLAIMS.length).toBeGreaterThanOrEqual(8);
    const text = plainText(POLICY);
    for (const claim of CLAIMS) {
      const source = withoutComments(SOURCES[claim.file]!);
      for (const line of claim.lines) expect(source, `${claim.file}: ${line}`).toContain(line);
      // A sentence with the site's address in it is matched by claimProblems instead.
      for (const sentence of claim.says.filter((s) => !s.includes("<site>"))) {
        expect(text, sentence).toContain(sentence);
      }
    }
  });

  it("fail when a default changes without the policy", () => {
    expect(
      changed(
        SETTINGS_PATH,
        "remote_images: RemoteImages::Load,",
        "remote_images: RemoteImages::Block,",
      ),
    ).toEqual([expect.stringContaining("Remote images load by default")]);
    expect(changed(SETTINGS_PATH, "image_prefetch: true,", "image_prefetch: false,")).toEqual([
      expect.stringContaining("Remote images load by default"),
    ]);
    expect(
      changed(SETTINGS_PATH, "auto_check_updates: false,", "auto_check_updates: true,"),
    ).toEqual([expect.stringContaining("This fork doesn't check for updates")]);
    expect(changed(SETTINGS_PATH, "keep_summaries: true,", "keep_summaries: false,")).toEqual([
      expect.stringContaining("If you turn off Keep saved summaries"),
    ]);
    expect(changed(SETTINGS_PATH, "image_cache_mb: 500,", "image_cache_mb: 1000,")).toEqual([
      expect.stringContaining("Images the app downloads are kept in a cache"),
    ]);
    expect(
      changed(
        SETTINGS_PATH,
        "writing_provider: AiProvider::Apple,",
        "writing_provider: AiProvider::Claude,",
      ),
    ).toEqual([expect.stringContaining("Nothing goes to Claude or ChatGPT unless you choose one")]);
    expect(
      changed(SETTINGS_PATH, "mcp: McpSettings::default(),", "mcp: McpSettings { read: vec![] },"),
    ).toEqual([expect.stringContaining("AI apps, only if you turn them on")]);
  });

  it("fail when a newly chosen cloud provider stops starting as a button", () => {
    const said = [expect.stringContaining("Choosing Claude or ChatGPT for the summary above")];
    expect(
      changed(
        PROVIDERS_PATH,
        'const manual = leavesMac(provider) && ai.readerSummary === "auto";',
        "const manual = false;",
      ),
    ).toEqual(said);
    expect(
      changed(
        PROVIDERS_PATH,
        'readerSummary: manual ? "button" : ai.readerSummary,',
        "readerSummary: ai.readerSummary,",
      ),
    ).toEqual(said);
    // It depends on which providers count as off the Mac.
    expect(
      changed(PROVIDERS_PATH, 'return provider !== "apple";', 'return provider === "claude";'),
    ).toEqual(said);
    // A copy of its lines kept as text, with the real function changed, still fails.
    const real = SOURCES[PROVIDERS_PATH]!;
    const start = real.indexOf("export function readerChoice(");
    const end = real.indexOf("\n}\n", start) + 3;
    const decoy = `${real.slice(0, start)}export function readerChoice(ai, provider) {
  const text = \`// \${"\`"}
  ${real.slice(start, end)}\`;
  return { readerProvider: provider, readerSummary: ai.readerSummary };
}
${real.slice(end)}`;
    expect(claimProblems(POLICY, { ...SOURCES, [PROVIDERS_PATH]: decoy })).toEqual(said);
  });

  it("don't check the upstream update schedule when the updater is off", () => {
    expect(
      changed(
        UPDATES_PATH,
        "const LOOK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);",
        "const LOOK_EVERY: Duration = Duration::from_secs(60 * 60);",
      ),
    ).toEqual([]);
  });

  it("fail when AppSettings takes its AI defaults from somewhere else", () => {
    expect(
      changed(SETTINGS_PATH, "ai: AiSettings::default(),", "ai: cloud_ai_defaults(),"),
    ).toEqual([expect.stringContaining("Nothing goes to Claude or ChatGPT unless you choose one")]);
  });

  it("don't count a line that is only commented out", () => {
    expect(
      changed(
        SETTINGS_PATH,
        "image_prefetch: true,",
        "image_prefetch: false, /* image_prefetch: true, */",
      ),
    ).toEqual([expect.stringContaining("Remote images load by default")]);
    expect(
      changed(
        SETTINGS_PATH,
        "image_prefetch: true,",
        "image_prefetch: false, // image_prefetch: true,",
      ),
    ).toEqual([expect.stringContaining("Remote images load by default")]);
  });

  it("fail when the policy stops saying one of them, or qualifies it", () => {
    const reworded = POLICY.replace(
      "Remote images load by default",
      "Remote images load sometimes",
    );
    expect(claimProblems(reworded, SOURCES)).toEqual([expect.stringContaining("no longer says")]);
    // A qualifier that changes what the sentence means is not the same sentence.
    const qualified = POLICY.replace(
      "Remote images load by default",
      "Remote images load by default only if you turn them on",
    );
    expect(claimProblems(qualified, SOURCES)).toEqual([expect.stringContaining("no longer says")]);
  });

  it("fail when the policy sentence sits inside a longer one that contradicts it", () => {
    const before = POLICY.replace(
      "Remote images load by default",
      "It is false that Remote images load by default",
    );
    expect(before).not.toBe(POLICY);
    expect(claimProblems(before, SOURCES)).toEqual([expect.stringContaining("no longer says")]);
    const after = POLICY.replace(/open the message\./, "open the message. Not so.");
    expect(after).not.toBe(POLICY);
    expect(claimProblems(after, SOURCES)).toEqual([]);
    const glued = POLICY.replace(/open the message\./, "open the message, ever.");
    expect(glued).not.toBe(POLICY);
    expect(claimProblems(glued, SOURCES)).toEqual([expect.stringContaining("no longer says")]);
  });

  it("accept a fork whose updater has no address", () => {
    expect(policyProblems(POLICY, SOURCES)).toEqual([]);
    const noConf = { ...SOURCES, [TAURI_CONF_PATH]: "{}" };
    expect(policyProblems(POLICY, noConf)).toEqual([
      expect.stringContaining("can't read the updater's addresses"),
    ]);
  });

  it("don't count a pinned line behind a conditional-compilation attribute, or set again after", () => {
    const line = "            image_prefetch: true,";
    const rest = "            image_prefetch: false,";
    expect(
      changed(
        SETTINGS_PATH,
        line,
        `${line.replace("image_prefetch", "#[cfg(any())] image_prefetch")}\n${rest}`,
      ),
    ).toEqual([expect.stringContaining("Remote images load by default")]);
    expect(changed(SETTINGS_PATH, line, `            #[cfg(any())]\n${line}\n${rest}`)).toEqual([
      expect.stringContaining("Remote images load by default"),
    ]);
    expect(changed(SETTINGS_PATH, line, `${line}\n${rest}`)).toEqual([
      expect.stringContaining("Remote images load by default"),
    ]);
  });

  it("don't count a pinned line that only appears inside a string", () => {
    const line = "            image_prefetch: true,";
    const decoy = `            image_prefetch: false,\n        };\n        let _ = "image_prefetch: true,";\n        let _ = "a\n${line.trim()}\nb";\n        Self {`;
    expect(changed(SETTINGS_PATH, line, decoy)).toEqual([
      expect.stringContaining("Remote images load by default"),
    ]);
  });

  it("find McpSettings' derive even with other attributes in between", () => {
    const withAttribute = SOURCES[SETTINGS_PATH]!.replace(
      /(#\[serde\([^\]]*\)\]\n)(pub struct McpSettings)/,
      "$1#[allow(dead_code)]\n$2",
    );
    expect(withAttribute).not.toBe(SOURCES[SETTINGS_PATH]);
    expect(claimProblems(POLICY, { ...SOURCES, [SETTINGS_PATH]: withAttribute })).toEqual([]);
  });

  it("fail when AI apps stop starting empty", () => {
    const noDefault = SOURCES[SETTINGS_PATH]!.replace(
      /(#\[derive\([^)]*)\bDefault, ([^)]*\)\]\s*#\[serde[^\]]*\]\s*pub struct McpSettings)/,
      "$1$2",
    );
    expect(noDefault).not.toBe(SOURCES[SETTINGS_PATH]);
    expect(claimProblems(POLICY, { ...SOURCES, [SETTINGS_PATH]: noDefault })).toEqual([
      expect.stringContaining("McpSettings no longer derives Default"),
    ]);
  });
});

describe("the behavior the policy states", () => {
  const IMAGES = "crates/core/src/mail/images.rs";
  const SANITIZE = "crates/core/src/mail/sanitize.rs";
  const TOKENS = "crates/core/src/auth/tokens.rs";
  const COMMANDS = "src-tauri/src/commands.rs";

  /** behaviorProblems with one file edited (the edit must apply). */
  function edited(path: string, edit: (source: string) => string): string[] {
    const source = SOURCES[path]!;
    const after = edit(source);
    expect(after, `the edit to ${path} applies`).not.toBe(source);
    return behaviorProblems(POLICY, { ...SOURCES, [path]: after });
  }

  it("is what the code does today", () => {
    expect(behaviorProblems(POLICY, SOURCES)).toEqual([]);
  });

  it("pins every sentence to code, and every sentence is in the policy", () => {
    expect(BEHAVIORS.length).toBeGreaterThanOrEqual(6);
    const text = plainText(POLICY);
    for (const behavior of BEHAVIORS) {
      expect(behavior.code.length, behavior.says[0]).toBeGreaterThan(0);
      for (const sentence of behavior.says) expect(text, sentence).toContain(sentence);
    }
    expect(IN_FOLDERS.length).toBeGreaterThan(0);
  });

  it("fail when the policy stops saying one, or qualifies it", () => {
    const qualified = POLICY.replace(/(Known\s+tracking pixels are )always/, "$1usually");
    expect(qualified).not.toBe(POLICY);
    expect(behaviorProblems(qualified, SOURCES)).toEqual([
      expect.stringContaining('no longer says "Known tracking pixels are always removed.'),
    ]);
  });

  it("fail when the code that does it changes", () => {
    expect(
      edited(IMAGES, (s) =>
        s.replace(
          "None if c.in_trash => ImagePolicy::BlockedInTrash,",
          "None if c.in_trash => ImagePolicy::LoadedByDefault,",
        ),
      ),
    ).toEqual([expect.stringContaining("(pub fn image_policy() changed")]);
    // A function inside an impl is pinned on its own, not with the rest of the impl.
    expect(
      edited(IMAGES, (s) =>
        s.replace(
          "matches!(self, Self::LoadedByDefault | Self::LoadedForSender)",
          "!matches!(self, Self::BlockedInSpam)",
        ),
      ),
    ).toEqual([expect.stringContaining("(pub fn allows(self)) changed")]);
    // Which accounts ask Google to end access.
    expect(
      edited(COMMANDS, (s) =>
        s.replace(
          "        .is_none()\n        .then_some(mail_core::auth::oauth::GOOGLE_REVOKE_URI)",
          "        .is_some()\n        .then_some(mail_core::auth::oauth::GOOGLE_REVOKE_URI)",
        ),
      ),
    ).toEqual([expect.stringContaining("(pub async fn account_remove() changed")]);
    // What tells a tracker.
    expect(
      edited(SANITIZE, (s) =>
        s.replace("        || TRACKER_PATHS.iter()", "        && TRACKER_PATHS.iter()"),
      ),
    ).toEqual([expect.stringContaining("(fn looks_like_tracker() changed")]);
  });

  it("don't count a comment or a change of layout as a change", () => {
    expect(
      edited(IMAGES, (s) =>
        s.replace("    if c.in_spam {\n", "    // Spam first.\n    if c.in_spam {\n"),
      ),
    ).toEqual([]);
    // A call moved onto the line before (as rustfmt might).
    expect(
      edited(TOKENS, (s) =>
        s.replace(
          "            .and_then(|e| e.set_password(value))\n            .map_err(keychain_err)",
          "            .and_then(|e| e.set_password(value)).map_err(keychain_err)",
        ),
      ),
    ).toEqual([]);
  });

  it("fail when AI apps' code can reach a way to send, in any file of the folder", () => {
    const mod = "crates/core/src/mcp/mod.rs";
    expect(
      edited(mod, (s) => `${s}\nfn oops(g: &GmailClient) { let _ = g.send_message(b"", None); }\n`),
    ).toEqual([expect.stringContaining(`${mod} has \`send_message\``)]);
    expect(edited(mod, (s) => `${s}\n// Never calls send_message.\n`)).toEqual([]);
  });

  it("fail when the fork points its updater at the official server again", () => {
    const conf = "src-tauri/tauri.conf.json";
    expect(
      edited(conf, (s) =>
        s.replace('"endpoints": []', '"endpoints": ["https://updates.example/latest.json"]'),
      ),
    ).toEqual([expect.stringContaining("this fork's updater has an address")]);
  });

  it("are run by check:website's own loader, which reads nested folders", () => {
    const root = mkdtempSync(join(tmpdir(), "policy-sources-"));
    try {
      const nested = "crates/core/src/mcp/deep/inner/sends.rs";
      mkdirSync(join(root, "crates/core/src/mcp/deep/inner"), { recursive: true });
      writeFileSync(join(root, nested), "fn f(g: &G) { g.send_message(); }\n");
      const found = readPolicySources(root);
      expect(Object.keys(found)).toEqual([nested]);
      expect(policyProblems(POLICY, { ...SOURCES, ...found })).toEqual([
        expect.stringContaining(`${nested} has \`send_message\``),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    expect(policyProblems(POLICY, SOURCES)).toEqual([]);
    expect(read("scripts/check-website.ts")).toMatch(
      /policyProblems\(pages\["privacy\.html"\] \?\? "", readPolicySources\(/,
    );
  });
});
