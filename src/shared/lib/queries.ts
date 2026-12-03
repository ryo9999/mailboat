import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { commands, events } from "../../platform/tauri/bindings";
import type {
  AiProvider,
  AccountFilter,
  AccountId,
  AccountSyncState,
  Answer,
  AppSettings,
  MailView,
  MessageId,
  RuleActions,
  AccountVacation,
  RuleCriteria,
  SavedSearch,
  SavedSearchInput,
  TemplateId,
  TemplateInput,
  ThreadId,
  VacationSettings,
} from "../../platform/tauri/bindings";
import { IS_TAURI, unwrap } from "../../platform/tauri/ipc";
import { showToast } from "./toast";
import { newRequestId } from "../../features/ai/ui/stream";
import { upsertSyncState } from "../../features/accounts/model/accounts";
import { type Selection, selectionKey, toListQuery } from "../../features/mailbox/model/views";
import { keepReadRows, type ListData } from "../../features/mailbox/model/unreadList";

export const keys = {
  accounts: ["accounts"] as const,
  oauthSetup: ["oauthSetup"] as const,
  cacheResetNotice: ["cacheResetNotice"] as const,
  syncStates: ["syncStates"] as const,
  labels: (filter: AccountFilter) => ["labels", filter] as const,
  unreadCounts: ["unreadCounts"] as const,
  categoryCounts: ["unreadCounts", "categories"] as const,
  // The view rides along so optimistic updates know which lists a
  // conversation leaves (see `useThreadAction`).
  threads: (s: Selection) => ["threads", selectionKey(s), s.view] as const,
  thread: (id: ThreadId) => ["thread", id] as const,
  message: (id: MessageId) => ["message", id] as const,
  original: (id: MessageId) => ["original", id] as const,
  identities: ["identities"] as const,
  contacts: ["contacts"] as const,
  smtpIdentities: (account: AccountId) => ["smtpIdentities", account] as const,
  pendingSent: (account: AccountId) => ["pendingSent", account] as const,
  outsideRule: (account: AccountId) => ["contacts", "outside", account] as const,
  hiddenContacts: ["contacts", "hidden"] as const,
  templates: ["templates"] as const,
  savedSearches: ["savedSearches"] as const,
  // Under the unread counts' key, so whatever refreshes those (new mail,
  // an action) refreshes these too.
  savedSearchCounts: ["unreadCounts", "savedSearches"] as const,
  appInfo: ["appInfo"] as const,
  thirdPartyNotices: ["thirdPartyNotices"] as const,
  defaultMailApp: ["defaultMailApp"] as const,
  appSettings: ["appSettings"] as const,
  imageCache: ["imageCache"] as const,
  cacheSize: ["cacheSize"] as const,
  invite: (id: MessageId) => ["invite", id] as const,
  rules: ["rules"] as const,
  vacations: ["vacations"] as const,
  ruleMatch: (account: AccountId, criteria: RuleCriteria) =>
    ["ruleMatch", account, criteria] as const,
  aiStatus: ["aiStatus"] as const,
  codexCheck: ["codexCheck"] as const,
  aiUsage: ["aiUsage"] as const,
};

export function useAccounts() {
  return useQuery({
    queryKey: keys.accounts,
    queryFn: () => unwrap(commands.accountsList()),
    enabled: IS_TAURI,
  });
}

/**
 * Whether this start began a new mail cache because its key was gone
 * (see `CacheResetNotice`); false until dismissed for this run.
 */
export function useCacheResetNotice() {
  return useQuery({
    queryKey: keys.cacheResetNotice,
    queryFn: () => commands.cacheResetNotice(),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

export function useDismissCacheResetNotice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => commands.cacheResetNoticeDismiss(),
    onSuccess: () => qc.setQueryData(keys.cacheResetNotice, false),
  });
}

export function useOAuthSetup() {
  return useQuery({
    queryKey: keys.oauthSetup,
    queryFn: () => commands.oauthSetup(),
    enabled: IS_TAURI,
  });
}

export function useSyncStates() {
  return useQuery({
    queryKey: keys.syncStates,
    queryFn: () => unwrap(commands.syncStatusList()),
    enabled: IS_TAURI,
  });
}

export function useLabels(filter: AccountFilter) {
  return useQuery({
    queryKey: keys.labels(filter),
    queryFn: () => unwrap(commands.labelsList(filter)),
    enabled: IS_TAURI,
  });
}

/** Unread conversations per label, every account, for the sidebar's counts. */
export function useUnreadCounts() {
  return useQuery({
    queryKey: keys.unreadCounts,
    queryFn: () => unwrap(commands.unreadCounts({ kind: "all" })),
    enabled: IS_TAURI,
  });
}

/**
 * Inbox conversations per account and category (Settings → Viewing → Inbox
 * categories). Under the unread counts' key, so whatever refreshes those
 * refreshes these too.
 */
export function useCategoryCounts(enabled: boolean) {
  return useQuery({
    queryKey: keys.categoryCounts,
    queryFn: () => unwrap(commands.categoryCounts({ kind: "all" })),
    // Only asked while an account has categories on: otherwise the
    // unread counts already have the Inbox's.
    enabled: IS_TAURI && enabled,
  });
}

/** `ready`: false holds the list back (the Inbox, until the settings say whether it's split). */
export function useThreads(selection: Selection, ready = true) {
  return useInfiniteQuery({
    queryKey: keys.threads(selection),
    queryFn: ({ pageParam }) => unwrap(commands.threadsList(toListQuery(selection, pageParam))),
    initialPageParam: null as Parameters<typeof toListQuery>[1],
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: IS_TAURI && ready,
    // Keep showing the previous view's list until the next one arrives (a
    // local query, so a few milliseconds). Without this the list blanked
    // in between, and an empty state was removed and re-added on every
    // first visit to an empty label, replaying its entrance.
    placeholderData: keepPreviousData,
    // Every page loaded stays until the app quits (not 5 minutes after
    // leaving), so a view comes back scrolled as far down as it was left
    // (`ThreadList`). Not searches, or a saved search's text being edited:
    // each typed letter is a new one.
    gcTime:
      selection.view.kind === "search" || selection.view.kind === "savedSearchDraft"
        ? undefined
        : Infinity,
    // Unread keeps what was read during a visit (unreadList.ts).
    structuralSharing:
      selection.view.kind === "system" && selection.view.label === "unread"
        ? (prev: unknown, next: unknown) =>
            keepReadRows(prev as ListData | undefined, next as ListData)
        : true,
  });
}

export function useThread(id: ThreadId | null) {
  return useQuery({
    queryKey: keys.thread(id ?? -1),
    queryFn: () => unwrap(commands.threadGet(id!)),
    enabled: IS_TAURI && id !== null,
    // Keep showing the previous conversation (dimmed) until the next one
    // arrives, rather than blanking the reader in between.
    placeholderData: keepPreviousData,
  });
}

/**
 * A message ready to show, with its sender's choices applied (images,
 * original colors). A changed choice refetches it; the current one stays
 * up until the new one arrives.
 */
/** The label colors Gmail offers (`labels::PALETTE`), which never change. */
export function useLabelPalette() {
  return useQuery({
    queryKey: ["labelPalette"],
    queryFn: () => commands.labelPalette(),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

export function useOpenedMessage(id: MessageId) {
  return useQuery({
    queryKey: keys.message(id),
    queryFn: () => unwrap(commands.messageOpen(id)),
    enabled: IS_TAURI,
    staleTime: Infinity,
    placeholderData: keepPreviousData,
  });
}

/**
 * An email as it arrived ("Show original"). Not kept once the dialog
 * closes: it can be megabytes, and is only looked at now and then.
 */
export function useOriginal(id: MessageId | null) {
  return useQuery({
    queryKey: keys.original(id ?? -1),
    queryFn: () => unwrap(commands.messageOriginal(id!)),
    enabled: IS_TAURI && id !== null,
    staleTime: Infinity,
    gcTime: 0,
  });
}

/** Every address mail can be sent from (accounts and their Gmail aliases). */
export function useIdentities() {
  return useQuery({
    queryKey: keys.identities,
    queryFn: () => unwrap(commands.identitiesList()),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

/** Every SMTP address an account has, and whether each password is stored. */
export function useSmtpIdentities(account: AccountId) {
  return useQuery({
    queryKey: keys.smtpIdentities(account),
    queryFn: () => unwrap(commands.smtpIdentitiesList(account)),
    enabled: IS_TAURI,
  });
}

/** SMTP-sent messages Gmail hasn't taken into Sent yet. */
export function usePendingSent(account: AccountId) {
  return useQuery({
    queryKey: keys.pendingSent(account),
    queryFn: () => unwrap(commands.pendingSentList(account)),
    enabled: IS_TAURI,
  });
}

/**
 * Everyone compose can suggest, best first, loaded once and filtered as
 * you type (a query per keystroke lagged). Refreshed when mail changes.
 */
export function useContacts() {
  return useQuery({
    queryKey: keys.contacts,
    queryFn: () => unwrap(commands.contactsList()),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

/**
 * Who is outside an account's organization while writing from it: its
 * domains and Google contacts (`compose::outside`). Under "contacts", so
 * mail changing (contacts refreshed) reads it again.
 */
export function useOutsideRule(account: AccountId | null | undefined) {
  return useQuery({
    queryKey: keys.outsideRule(account ?? 0),
    queryFn: () => unwrap(commands.composeOutsideRule(account!)),
    enabled: IS_TAURI && account != null,
    staleTime: Infinity,
  });
}

/** The addresses taken out of the suggestions (Settings → Composing). */
export function useHiddenContacts() {
  return useQuery({
    queryKey: keys.hiddenContacts,
    queryFn: () => unwrap(commands.contactsHidden()),
    enabled: IS_TAURI,
  });
}

/**
 * Takes an address out of the suggestions (`hidden: true`) or puts it
 * back. Only the app's own list changes, never Google's contacts. The
 * suggestions and the list are read again after. A failure says so here,
 * so it shows even when the composer that asked has closed (Undo).
 */
export function useHideContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ email, hidden }: { email: string; hidden: boolean }) =>
      unwrap(hidden ? commands.contactsHide(email) : commands.contactsUnhide(email)),
    onError: (error, { email, hidden }) =>
      showToast({
        tone: "error",
        message: `Couldn't ${hidden ? "remove" : "restore"} ${email}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.contacts }),
  });
}

/** The app's version and the colours an account can have. */
export function useAppInfo() {
  return useQuery({
    queryKey: keys.appInfo,
    queryFn: () => commands.appInfo(),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

/**
 * The licenses of the open-source packages built into the app (Settings →
 * General → Open-source licenses), or null in a build without them. Read
 * when the sheet opens; the file doesn't change while the app runs.
 */
export function useThirdPartyNotices() {
  return useQuery({
    queryKey: keys.thirdPartyNotices,
    queryFn: () => unwrap(commands.thirdPartyNotices()),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

/**
 * Which app opens `mailto:` links (Settings → General). Read fresh each
 * time Settings shows it: it can change in another app.
 */
export function useDefaultMailApp() {
  return useQuery({
    queryKey: keys.defaultMailApp,
    queryFn: () => commands.mailAppDefault(),
    enabled: IS_TAURI,
    staleTime: 0,
  });
}

/**
 * Asks macOS to make the app the default email reader (macOS confirms); on
 * Windows, opens Windows' Default apps page instead.
 */
export function useMakeDefaultMailApp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => unwrap(commands.mailAppMakeDefault()),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.defaultMailApp }),
  });
}

/** Settings Rust acts on (Settings page). */
/** How much the images downloaded ahead of time take (Settings → Viewing). */
export function useImageCacheSize() {
  return useQuery({
    queryKey: keys.imageCache,
    queryFn: () => unwrap(commands.imageCacheSize()),
    enabled: IS_TAURI,
  });
}

export function useClearImageCache() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => unwrap(commands.imageCacheClear()),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.imageCache }),
  });
}

/** The cached mail and files (Settings → Advanced). */
export function useCacheSize() {
  return useQuery({
    queryKey: keys.cacheSize,
    queryFn: () => unwrap(commands.cacheSize()),
    enabled: IS_TAURI,
  });
}

/** Forgets the cache and syncs every account again; every query refetches. */
export function useClearCache() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => unwrap(commands.cacheClear()),
    onSettled: () => qc.invalidateQueries(),
  });
}

export function useAppSettings() {
  return useQuery({
    queryKey: keys.appSettings,
    queryFn: () => unwrap(commands.settingsGet()),
    enabled: IS_TAURI,
    staleTime: Infinity,
  });
}

/** Saves settings, showing the change at once and undoing it if saving fails. */
export function useSaveAppSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (next: AppSettings) => unwrap(commands.settingsSet(next)),
    onMutate: (next) => {
      const previous = qc.getQueryData<AppSettings>(keys.appSettings);
      qc.setQueryData(keys.appSettings, next);
      return { previous };
    },
    onError: (_error, _next, context) => {
      if (context?.previous) qc.setQueryData(keys.appSettings, context.previous);
    },
    // Open emails follow a new remote-image default at once.
    onSuccess: (_saved, next, context) => {
      if (context?.previous?.remoteImages !== next.remoteImages)
        void qc.invalidateQueries({ queryKey: ["message"] });
      // A smaller limit trims the cache at once.
      if (context?.previous?.imageCacheMb !== next.imageCacheMb)
        void qc.invalidateQueries({ queryKey: keys.imageCache });
      // Inbox categories sort the Inbox's lists and counts in Rust.
      if (
        JSON.stringify(context?.previous?.inboxCategories) !== JSON.stringify(next.inboxCategories)
      ) {
        void qc.invalidateQueries({ queryKey: keys.categoryCounts });
        void qc.invalidateQueries({
          queryKey: ["threads"],
          predicate: ({ queryKey }) =>
            (queryKey[2] as MailView | undefined)?.kind === "inboxCategory",
        });
      }
    },
  });
}

/** Whether Apple Intelligence, Claude and ChatGPT can be used now. */
export function useAiStatus() {
  return useQuery({
    queryKey: keys.aiStatus,
    queryFn: () => unwrap(commands.aiStatus()),
    enabled: IS_TAURI,
    staleTime: 60_000,
  });
}

/**
 * Whether Codex is as reviewed (ChatGPT pauses if not). Checked each time
 * Settings → AI is shown; every ChatGPT request checks again itself.
 */
export function useCodexCheck(enabled: boolean) {
  return useQuery({
    queryKey: keys.codexCheck,
    queryFn: () => unwrap(commands.aiCodexCheck()),
    enabled: IS_TAURI && enabled,
    staleTime: 0,
  });
}

/** "Use anyway" for these unreviewed Codex switches, until the app quits. */
export function useCodexAccept() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (switches: string[]) => commands.aiCodexAccept(switches),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.codexCheck }),
  });
}

/**
 * Connects Claude or ChatGPT, signing in through its own tool (the
 * browser opens) if needed. Settings come back with it added.
 */
export function useAiConnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (provider: AiProvider) => unwrap(commands.aiConnect(provider)),
    onSuccess: (saved) => qc.setQueryData(keys.appSettings, saved),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.aiStatus }),
  });
}

export function useAiDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (provider: AiProvider) => unwrap(commands.aiDisconnect(provider)),
    onSuccess: (saved) => qc.setQueryData(keys.appSettings, saved),
  });
}

/**
 * The writing assistant's suggestion chips for a conversation being
 * answered or forwarded, written from it (saved per conversation in
 * Rust, so asking again is instant until new mail arrives). Leaving
 * stops it. Shared with `prefetchAiReplyIdeas`, so Reply with AI can
 * start them before the reply has loaded.
 */
function aiReplyIdeasQuery(thread: ThreadId | null, forward: boolean, provider: AiProvider) {
  return {
    queryKey: ["aiReplyIdeas", thread, forward, provider] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const id = newRequestId();
      signal.addEventListener("abort", () => void commands.aiCancel(id));
      return unwrap(commands.aiReplyIdeas(thread!, forward, id));
    },
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
  };
}

/** `null` skips asking (new mail). */
export function useAiReplyIdeas(thread: ThreadId | null, forward: boolean, provider: AiProvider) {
  return useQuery({
    ...aiReplyIdeasQuery(thread, forward, provider),
    enabled: IS_TAURI && thread !== null,
  });
}

/** Starts writing a reply's chips now (Reply with AI, while the reply loads). */
export function usePrefetchAiReplyIdeas() {
  const qc = useQueryClient();
  return (thread: ThreadId, provider: AiProvider) => {
    if (IS_TAURI) void qc.prefetchQuery(aiReplyIdeasQuery(thread, false, provider));
  };
}

/** The language a conversation is in ("fr"), told on the Mac; null if unknown. */
export function useConversationLanguage(thread: ThreadId | null) {
  return useQuery({
    queryKey: ["conversationLanguage", thread],
    queryFn: () => unwrap(commands.aiConversationLanguage(thread!)),
    enabled: IS_TAURI && thread !== null,
    staleTime: Infinity,
  });
}

/** The languages Apple's translation offers on this Mac. */
export function useTranslationLanguages(enabled: boolean) {
  return useQuery({
    queryKey: ["translationLanguages"],
    queryFn: () => unwrap(commands.aiTranslationLanguages()),
    enabled: IS_TAURI && enabled,
    staleTime: Infinity,
  });
}

/** How AI apps connect to the app, and whether Claude's are (Settings → AI). */
export function useMcpSetup() {
  return useQuery({
    queryKey: ["mcpSetup"],
    queryFn: () => unwrap(commands.mcpSetup()),
    enabled: IS_TAURI,
  });
}

/** What AI apps asked for lately, kept fresh while Settings shows it. */
export function useMcpLog() {
  return useQuery({
    queryKey: ["mcpLog"],
    queryFn: () => unwrap(commands.mcpLog(50)),
    enabled: IS_TAURI,
    refetchInterval: 5_000,
  });
}

/** Connects Claude Code or Claude Desktop to the app. */
export function useMcpConnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (app: "code" | "desktop") =>
      unwrap(app === "code" ? commands.mcpConnectClaudeCode() : commands.mcpConnectClaudeDesktop()),
    onSettled: () => qc.invalidateQueries({ queryKey: ["mcpSetup"] }),
  });
}

/** The ChatGPT models Codex offers (Settings → AI). */
export function useChatgptModels(enabled: boolean) {
  return useQuery({
    queryKey: ["chatgptModels"],
    queryFn: () => unwrap(commands.aiChatgptModels()),
    enabled: IS_TAURI && enabled,
    staleTime: Infinity,
  });
}

/** Requests, tokens and cost per provider, today and over 30 days. */
export function useAiUsage(todayStart: number) {
  return useQuery({
    queryKey: [...keys.aiUsage, todayStart],
    queryFn: () => unwrap(commands.aiUsage(todayStart)),
    enabled: IS_TAURI,
  });
}

/** Marks an account with another colour; every view showing it refreshes. */
export function useSetAccountColor() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ account, color }: { account: AccountId; color: string }) =>
      unwrap(commands.accountSetColor(account, color)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.accounts }),
  });
}

/**
 * The meeting invitation in an opened message, if any, with what Google
 * Calendar says. Asked once the message is open (its body, which holds
 * the invitation, is stored by then).
 */
export function useInviteCard(id: MessageId, enabled: boolean) {
  return useQuery({
    queryKey: keys.invite(id),
    queryFn: () => unwrap(commands.inviteCard(id)),
    enabled: IS_TAURI && enabled,
    staleTime: 60_000,
  });
}

/** Yes / No / Maybe, or removing a cancelled event; the card updates. */
export function useInviteAction(id: MessageId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: Answer | "remove") =>
      unwrap(action === "remove" ? commands.inviteRemove(id) : commands.inviteAnswer(id, action)),
    onSuccess: (card) => qc.setQueryData(keys.invite(id), card),
  });
}

/** Every account's rules (Gmail filters), read from Gmail each time Settings shows them. */
export function useRules() {
  return useQuery({
    queryKey: keys.rules,
    queryFn: () => unwrap(commands.rulesList()),
    enabled: IS_TAURI,
  });
}

/**
 * How many conversations match a rule's criteria now, for the editor.
 * Pass the criteria once typing has paused; null asks nothing.
 */
export function useRuleMatchCount(account: AccountId, criteria: RuleCriteria | null) {
  return useQuery({
    queryKey: keys.ruleMatch(account, criteria!),
    queryFn: () => unwrap(commands.ruleMatchCount(account, criteria!)),
    enabled: IS_TAURI && criteria !== null,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export type RuleSave = {
  accountId: AccountId;
  /** The rule being edited, or null for a new one. */
  filterId: string | null;
  criteria: RuleCriteria;
  actions: RuleActions;
  applyToExisting: boolean;
};

/** Creates or replaces a rule; the rules list refreshes. */
export function useSaveRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (r: RuleSave) =>
      unwrap(
        r.filterId === null
          ? commands.ruleCreate(r.accountId, r.criteria, r.actions, r.applyToExisting)
          : commands.ruleUpdate(r.accountId, r.filterId, r.criteria, r.actions, r.applyToExisting),
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.rules }),
  });
}

export function useDeleteRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ accountId, filterId }: { accountId: AccountId; filterId: string }) =>
      unwrap(commands.ruleDelete(accountId, filterId)),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.rules }),
  });
}

/**
 * Every account's vacation responder. Settings shows and edits it; the
 * mail view shows a banner while one is replying. Asked again every few
 * minutes at most (1 quota unit per account).
 */
export function useVacations() {
  return useQuery({
    queryKey: keys.vacations,
    queryFn: () => unwrap(commands.vacationList()),
    enabled: IS_TAURI,
    staleTime: 5 * 60_000,
  });
}

/** Saves an account's vacation responder; the banner follows. */
export function useSaveVacation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ account, settings }: { account: AccountId; settings: VacationSettings }) =>
      unwrap(commands.vacationSet(account, settings)),
    onSuccess: (saved) =>
      qc.setQueryData<AccountVacation[]>(keys.vacations, (list) =>
        list?.map((v) => (v.accountId === saved.accountId ? saved : v)),
      ),
  });
}

/** Changes one address's signature in Gmail; compose uses it straight away. */
export function useSetSignature() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ account, email, html }: { account: AccountId; email: string; html: string }) =>
      unwrap(commands.signatureSet(account, email, html)),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.identities }),
  });
}

/** Every template, by name (kept on this computer, for all accounts). */
export function useTemplates() {
  return useQuery({
    queryKey: keys.templates,
    queryFn: () => unwrap(commands.templatesList()),
    enabled: IS_TAURI,
  });
}

/** Saved searches, in the sidebar's order. */
export function useSavedSearches() {
  return useQuery({
    queryKey: keys.savedSearches,
    queryFn: () => unwrap(commands.savedSearchesList()),
    enabled: IS_TAURI,
  });
}

/** The number each saved search shows (those the cache can count). */
export function useSavedSearchCounts() {
  return useQuery({
    queryKey: keys.savedSearchCounts,
    queryFn: () => unwrap(commands.savedSearchCounts()),
    enabled: IS_TAURI,
  });
}

/**
 * Runs a change to the saved searches, then reads them and their counts
 * again (whether it worked or not). It resolves once the list has been read
 * again, so what follows sees the change: the window opens a new saved
 * search only when the list has it (one missing from the list counts as
 * deleted).
 */
export function useSavedSearchChange() {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.savedSearchCounts });
    // A saved search's list reads its text by its ID: a changed text shows
    // on the next read.
    void qc.invalidateQueries({
      queryKey: ["threads"],
      predicate: ({ queryKey }) => (queryKey[2] as MailView | undefined)?.kind === "savedSearch",
    });
    return qc.invalidateQueries({ queryKey: keys.savedSearches });
  };
  return async <T>(work: Promise<T>): Promise<T> => {
    let result: T;
    try {
      result = await work;
    } catch (e) {
      void refresh();
      throw e;
    }
    await refresh();
    return result;
  };
}

/**
 * Saves a new saved search and puts it in the list held here at once, then
 * reads the list again: if that read fails, the new one is still there, so
 * the window doesn't take it for deleted when it opens it.
 */
export function useCreateSavedSearch() {
  const qc = useQueryClient();
  const change = useSavedSearchChange();
  return (input: SavedSearchInput) =>
    change(
      unwrap(commands.savedSearchCreate(input)).then((created) => {
        qc.setQueryData<SavedSearch[]>(keys.savedSearches, (list) =>
          list && !list.some((s) => s.id === created.id) ? [...list, created] : list,
        );
        return created;
      }),
    );
}

/**
 * Saves a change to one saved search (its name, or its search and
 * accounts) and puts the row Rust gave back in the list held here at once,
 * so the heading, its marks and what Gmail is asked follow what's stored
 * even if reading the list again fails.
 */
export function useUpdateSavedSearch() {
  const qc = useQueryClient();
  const change = useSavedSearchChange();
  return (work: Promise<SavedSearch>) =>
    change(
      work.then((saved) => {
        qc.setQueryData<SavedSearch[]>(keys.savedSearches, (list) =>
          list?.map((s) => (s.id === saved.id ? saved : s)),
        );
        return saved;
      }),
    );
}

/** Saves a template: a new one without `id`. The list is read again after. */
export function useSaveTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: TemplateId | null; input: TemplateInput }) =>
      unwrap(id === null ? commands.templateCreate(input) : commands.templateUpdate(id, input)),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.templates }),
  });
}

/** Deletes, duplicates or marks a template used, then reads the list again. */
export function useTemplateAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      action,
    }: {
      id: TemplateId;
      action: "delete" | "duplicate" | "used";
    }) => {
      if (action === "delete") await unwrap(commands.templateDelete(id));
      else if (action === "duplicate") await unwrap(commands.templateDuplicate(id));
      else await unwrap(commands.templateUsed(id));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.templates }),
  });
}

/** Keeps the cache in step with Rust: sync status updates and mail changes. */
export function useMailEvents() {
  const qc = useQueryClient();
  useEffect(() => {
    if (!IS_TAURI) return;
    const unlisteners = [
      events.syncStatusEvent.listen((e) => {
        qc.setQueryData<AccountSyncState[]>(keys.syncStates, (list) =>
          upsertSyncState(list ?? [], e.payload),
        );
      }),
      events.mailChangedEvent.listen((e) => {
        // Lists are cheap local queries, so refresh all of them.
        void qc.invalidateQueries({ queryKey: ["threads"] });
        void qc.invalidateQueries({ queryKey: ["thread"] });
        void qc.invalidateQueries({ queryKey: ["labels"] });
        void qc.invalidateQueries({ queryKey: keys.unreadCounts });
        void qc.invalidateQueries({ queryKey: ["contacts"] });
        // A Sent copy inserted by a retry leaves its waiting list.
        void qc.invalidateQueries({ queryKey: ["pendingSent"] });
        // An email moved to Spam or Trash elsewhere loses its shipment
        // card: opened emails are read again the next time they're shown,
        // not now (re-reading the one on screen on every change is wasted).
        void qc.invalidateQueries({ queryKey: ["message"], refetchType: "none" });
        // An open conversation's AI summary and reply ideas are asked
        // again: Rust answers from its cache unless the conversation
        // changed (an email arrived or left; code review R9-02). A request
        // still being written isn't interrupted. Not when only drafts
        // changed (a reply saving as it's typed): both leave drafts out.
        if (e.payload.draftsOnly) return;
        for (const queryKey of [["aiSummary"], ["aiReplyIdeas"]])
          void qc.invalidateQueries({ queryKey }, { cancelRefetch: false });
      }),
      events.accountsChangedEvent.listen(() => {
        void qc.invalidateQueries({ queryKey: keys.accounts });
        // A removed account's saved searches go with it.
        void qc.invalidateQueries({ queryKey: keys.savedSearches });
        // A new sign-in may have added the permission rules need.
        void qc.invalidateQueries({ queryKey: keys.rules });
        void qc.invalidateQueries({ queryKey: keys.vacations });
      }),
      events.identitiesChangedEvent.listen(() => {
        void qc.invalidateQueries({ queryKey: keys.identities });
        // A new alias can bring a domain inside.
        void qc.invalidateQueries({ queryKey: ["contacts", "outside"] });
      }),
    ];
    return () => {
      for (const u of unlisteners) void u.then((fn) => fn());
    };
  }, [qc]);
}
