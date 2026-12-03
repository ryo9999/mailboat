//! Settings → Accounts: an account's SMTP addresses (a custom-domain From
//! each, sent through its own SMTP server), their connection tests, and the
//! Gmail Sent copies still waiting for an insert.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  commands,
  type Account,
  type Encryption,
  type SmtpIdentity,
  type SmtpIdentityView,
} from "../../../platform/tauri/bindings";
import { unwrap } from "../../../platform/tauri/ipc";
import { showToast } from "../../../shared/lib/toast";
import { keys, usePendingSent, useSmtpIdentities } from "../../../shared/lib/queries";
import { ConfirmDialog } from "../../../shared/ui/ConfirmDialog";
import { formatSize } from "../../reader/model/attachments";
import { Button, Row, Segmented } from "./controls";

const INPUT =
  "h-7 w-64 max-w-full rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content/80 outline-none placeholder:text-content/35 focus:border-accent";

type Form = {
  fromName: string;
  fromEmail: string;
  replyTo: string;
  host: string;
  port: string;
  encryption: Encryption;
  username: string;
};

function formFor(identity: SmtpIdentity | null, account: Account): Form {
  return {
    fromName: identity?.fromName ?? account.displayName ?? "",
    fromEmail: identity?.fromEmail ?? account.email,
    replyTo: identity?.replyTo ?? "",
    host: identity?.host ?? "",
    port: String(identity?.port ?? 465),
    encryption: identity?.encryption ?? "implicitTls",
    username: identity?.username ?? "",
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function SmtpAccountRows({ account }: { account: Account }) {
  const qc = useQueryClient();
  const identities = useSmtpIdentities(account.id);
  const pending = usePendingSent(account.id);
  const views = identities.data ?? [];
  /** Which address's form is open; 0 is a new one. */
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<Form>(() => formFor(null, account));
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [removing, setRemoving] = useState<SmtpIdentityView | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [copyBusy, setCopyBusy] = useState<number | null>(null);

  const editing = views.find((view) => view.identity.id === editingId);
  const hasPassword = editing?.hasPassword ?? false;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.smtpIdentities(account.id) });
    void qc.invalidateQueries({ queryKey: keys.identities });
    void qc.invalidateQueries({ queryKey: keys.pendingSent(account.id) });
  };

  const startNew = () => {
    setForm(formFor(null, account));
    setPassword("");
    setEditingId(0);
  };

  const startEdit = (view: SmtpIdentityView) => {
    setForm(formFor(view.identity, account));
    setPassword("");
    setEditingId(view.identity.id);
  };

  const update = (change: Partial<Form>) => setForm((f) => ({ ...f, ...change }));

  const built = (): SmtpIdentity => ({
    id: editingId ?? 0,
    accountId: account.id,
    fromName: form.fromName.trim() || null,
    fromEmail: form.fromEmail.trim(),
    replyTo: form.replyTo.trim() || null,
    host: form.host.trim(),
    port: Number(form.port),
    encryption: form.encryption,
    username: form.username.trim(),
  });

  const complete = () =>
    form.fromEmail.trim() !== "" &&
    form.host.trim() !== "" &&
    form.username.trim() !== "" &&
    Number.isInteger(Number(form.port)) &&
    Number(form.port) > 0 &&
    Number(form.port) <= 65535;

  const save = () => {
    if (!complete()) {
      showToast({
        tone: "error",
        message: "Fill in the From address, server and user name.",
      });
      return;
    }
    setBusy("save");
    unwrap(commands.smtpIdentitySave(built(), password || null))
      .then(() => {
        refresh();
        setEditingId(null);
        showToast({ message: "SMTP address saved" });
      })
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t save: ${errorText(e)}` }),
      )
      .finally(() => setBusy(null));
  };

  const test = () => {
    if (!complete()) {
      showToast({
        tone: "error",
        message: "Fill in the From address, server and user name.",
      });
      return;
    }
    setBusy("test");
    unwrap(commands.smtpIdentityTest(built(), password || null))
      .then(() => showToast({ message: "SMTP connection works" }))
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t connect: ${errorText(e)}` }),
      )
      .finally(() => setBusy(null));
  };

  const remove = () => {
    if (!removing) return;
    setRemoveError(null);
    unwrap(commands.smtpIdentityDelete(account.id, removing.identity.id))
      .then(() => {
        refresh();
        if (editingId === removing.identity.id) setEditingId(null);
        setRemoving(null);
        showToast({ message: "SMTP address removed" });
      })
      .catch((e: unknown) => setRemoveError(errorText(e)));
  };

  const retry = (id: number) => {
    if (copyBusy !== null) return;
    setCopyBusy(id);
    unwrap(commands.pendingSentRetry(account.id, id))
      .then(() => {
        refresh();
        showToast({ message: "Saved to Gmail Sent" });
      })
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t save the copy: ${errorText(e)}` }),
      )
      .finally(() => setCopyBusy(null));
  };

  const discard = (id: number) => {
    if (copyBusy !== null) return;
    setCopyBusy(id);
    unwrap(commands.pendingSentDiscard(account.id, id))
      .then(() => {
        refresh();
        showToast({ message: "Sent copy discarded" });
      })
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t discard it: ${errorText(e)}` }),
      )
      .finally(() => setCopyBusy(null));
  };

  return (
    <>
      <Row
        label="SMTP sending"
        description="Send from your own addresses through their SMTP servers, with a copy in Gmail’s Sent. Each address can use its own server."
      >
        <Button onClick={startNew} disabled={identities.isLoading || editingId !== null}>
          Add address…
        </Button>
      </Row>
      {views.map((view) => (
        <Row
          key={view.identity.id}
          label={view.identity.fromEmail}
          description={
            <>
              {view.identity.host}:{view.identity.port} ·{" "}
              {view.identity.encryption === "implicitTls" ? "TLS" : "STARTTLS"}
              {!view.hasPassword && <span className="text-warn"> · password missing</span>}
            </>
          }
        >
          <Button onClick={() => startEdit(view)} disabled={editingId !== null || busy !== null}>
            Edit…
          </Button>
          <Button danger onClick={() => setRemoving(view)} disabled={busy !== null}>
            Remove…
          </Button>
        </Row>
      ))}
      {editingId !== null && (
        <>
          <div className="border-b border-content/5 px-4 py-2 text-[12px] font-medium text-content/70">
            {editingId === 0 ? "New SMTP address" : `Edit ${editing?.identity.fromEmail ?? ""}`}
          </div>
          <Row label="From name" description="The display name in From, if any.">
            <input
              type="text"
              aria-label="SMTP From name"
              value={form.fromName}
              onChange={(e) => update({ fromName: e.target.value })}
              className={INPUT}
              placeholder="Your name"
            />
          </Row>
          <Row label="From address" description="Your custom-domain address.">
            <input
              type="email"
              aria-label="SMTP From address"
              value={form.fromEmail}
              onChange={(e) => update({ fromEmail: e.target.value })}
              className={INPUT}
              placeholder={account.email}
            />
          </Row>
          <Row label="Reply-To" description="Optional: where replies should go instead.">
            <input
              type="email"
              aria-label="SMTP Reply-To"
              value={form.replyTo}
              onChange={(e) => update({ replyTo: e.target.value })}
              className={INPUT}
              placeholder="None"
            />
          </Row>
          <Row label="SMTP server" description="Your mail provider’s submission host.">
            <input
              type="text"
              aria-label="SMTP server"
              value={form.host}
              onChange={(e) => update({ host: e.target.value })}
              className={INPUT}
              placeholder="smtp.example.com"
            />
          </Row>
          <Row label="Port">
            <input
              type="number"
              min={1}
              max={65535}
              aria-label="SMTP port"
              value={form.port}
              onChange={(e) => update({ port: e.target.value })}
              className={`${INPUT} w-24`}
            />
          </Row>
          <Row
            label="Encryption"
            description="TLS is required. STARTTLS upgrades the connection before the password is sent."
          >
            <Segmented
              label="SMTP encryption"
              value={form.encryption}
              options={[
                { value: "implicitTls", label: "TLS (465)" },
                { value: "startTls", label: "STARTTLS (587)" },
              ]}
              onChange={(encryption) => {
                const old = form.encryption === "implicitTls" ? "465" : "587";
                const next = encryption === "implicitTls" ? "465" : "587";
                update({
                  encryption,
                  port: form.port === old ? next : form.port,
                });
              }}
            />
          </Row>
          <Row label="User name" description="The SMTP account’s sign-in name.">
            <input
              type="text"
              aria-label="SMTP user name"
              autoComplete="username"
              value={form.username}
              onChange={(e) => update({ username: e.target.value })}
              className={INPUT}
              placeholder="me@example.com"
            />
          </Row>
          <Row
            label="Password"
            description="Kept in the system keychain, like your Google sign-in. Never in the database or logs."
          >
            <input
              type="password"
              aria-label="SMTP password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={INPUT}
              placeholder={hasPassword ? "Saved in the keychain (leave empty to keep)" : "Required"}
            />
          </Row>
          <Row label="Save or test">
            <Button onClick={save} disabled={busy !== null}>
              {busy === "save" ? "Saving…" : "Save"}
            </Button>
            <Button onClick={test} disabled={busy !== null}>
              {busy === "test" ? "Testing…" : "Test connection"}
            </Button>
            <Button onClick={() => setEditingId(null)} disabled={busy !== null}>
              Cancel
            </Button>
          </Row>
        </>
      )}
      {!editingId && (pending.data?.length ?? 0) > 0 && (
        <Row
          label="Gmail Sent copies waiting"
          description="These messages were sent through SMTP, but Gmail didn’t save its copy. Nothing is sent again: Retry only inserts the copy."
        >
          <div className="flex flex-col items-end gap-1.5">
            {pending.data!.map((copy) => (
              <div key={copy.id} className="flex items-center gap-2 text-[12px] text-content/60">
                <span className="tabular-nums">
                  {new Date(copy.createdAt).toLocaleString()} · {formatSize(copy.sizeBytes)}
                </span>
                <Button
                  onClick={() => retry(copy.id)}
                  disabled={copyBusy !== null}
                  label={`Retry the Gmail Sent copy from ${new Date(copy.createdAt).toLocaleString()}`}
                >
                  {copyBusy === copy.id ? "Retrying…" : "Retry"}
                </Button>
                <Button
                  danger
                  onClick={() => discard(copy.id)}
                  disabled={copyBusy !== null}
                  label={`Discard the Gmail Sent copy from ${new Date(copy.createdAt).toLocaleString()}`}
                >
                  Discard
                </Button>
              </div>
            ))}
          </div>
        </Row>
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.identity.fromEmail}?`}
          confirmLabel="Remove"
          danger
          error={removeError}
          onConfirm={remove}
          onCancel={() => setRemoving(null)}
        >
          <p>
            Mail from this address will go through Gmail again, which may not allow it. The password
            is deleted from the keychain. Any Gmail Sent copies still waiting stay available above.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
