//! Settings → Accounts: one account's SMTP identity (a custom-domain From
//! sent through the owner's own server), its connection test, and the
//! Gmail Sent copies still waiting for an insert.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  commands,
  type Account,
  type Encryption,
  type SmtpIdentity,
} from "../../../platform/tauri/bindings";
import { unwrap } from "../../../platform/tauri/ipc";
import { showToast } from "../../../shared/lib/toast";
import { keys, usePendingSent, useSmtpSettings } from "../../../shared/lib/queries";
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
  const settings = useSmtpSettings(account.id);
  const pending = usePendingSent(account.id);
  const identity = settings.data?.identity ?? null;
  const hasPassword = settings.data?.hasPassword ?? false;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Form>(() => formFor(identity, account));
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [copyBusy, setCopyBusy] = useState<number | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.smtpSettings(account.id) });
    void qc.invalidateQueries({ queryKey: keys.identities });
    void qc.invalidateQueries({ queryKey: keys.pendingSent(account.id) });
  };

  const start = () => {
    setForm(formFor(identity, account));
    setPassword("");
    setEditing(true);
  };

  const update = (change: Partial<Form>) => setForm((f) => ({ ...f, ...change }));

  const built = (): SmtpIdentity => ({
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
      showToast({ tone: "error", message: "Fill in the From address, server and user name." });
      return;
    }
    setBusy("save");
    unwrap(commands.smtpSettingsSave(built(), password.trim() || null))
      .then(() => {
        refresh();
        setEditing(false);
        showToast({ message: "SMTP settings saved" });
      })
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t save: ${errorText(e)}` }),
      )
      .finally(() => setBusy(null));
  };

  const test = () => {
    if (!complete()) {
      showToast({ tone: "error", message: "Fill in the From address, server and user name." });
      return;
    }
    setBusy("test");
    unwrap(commands.smtpTest(built(), password.trim() || null))
      .then(() => showToast({ message: "SMTP connection works" }))
      .catch((e: unknown) =>
        showToast({ tone: "error", message: `Couldn’t connect: ${errorText(e)}` }),
      )
      .finally(() => setBusy(null));
  };

  const remove = () => {
    setRemoveError(null);
    unwrap(commands.smtpSettingsDelete(account.id))
      .then(() => {
        refresh();
        setRemoving(false);
        setEditing(false);
        showToast({ message: "SMTP settings removed" });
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
        description={
          identity ? (
            <>
              Sends as <span className="text-content/70">{identity.fromEmail}</span> through{" "}
              {identity.host}:{identity.port}, then copies the message into Gmail’s Sent.
            </>
          ) : (
            "Send as your own domain through your SMTP server, with a copy in Gmail’s Sent."
          )
        }
      >
        <Button onClick={start} disabled={settings.isLoading}>
          {identity ? "Edit…" : "Set up…"}
        </Button>
      </Row>
      {editing && (
        <>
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
            description="Kept in the macOS Keychain, like your Google sign-in. Never in the database or logs."
          >
            <input
              type="password"
              aria-label="SMTP password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={INPUT}
              placeholder={hasPassword ? "Saved in Keychain (leave empty to keep)" : "Required"}
            />
          </Row>
          <Row label="Save or test">
            <Button onClick={save} disabled={busy !== null}>
              {busy === "save" ? "Saving…" : "Save"}
            </Button>
            <Button onClick={test} disabled={busy !== null}>
              {busy === "test" ? "Testing…" : "Test connection"}
            </Button>
            <Button onClick={() => setEditing(false)} disabled={busy !== null}>
              Cancel
            </Button>
            {identity && (
              <Button danger onClick={() => setRemoving(true)} disabled={busy !== null}>
                Remove…
              </Button>
            )}
          </Row>
        </>
      )}
      {!editing && (pending.data?.length ?? 0) > 0 && (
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
                <Button onClick={() => retry(copy.id)} disabled={copyBusy !== null}>
                  {copyBusy === copy.id ? "Retrying…" : "Retry"}
                </Button>
                <Button danger onClick={() => discard(copy.id)} disabled={copyBusy !== null}>
                  Discard
                </Button>
              </div>
            ))}
          </div>
        </Row>
      )}
      {removing && (
        <ConfirmDialog
          title="Remove SMTP settings?"
          confirmLabel="Remove"
          danger
          error={removeError}
          onConfirm={remove}
          onCancel={() => setRemoving(false)}
        >
          <p>
            Mail will be sent through Gmail again. The password is deleted from the Keychain. Any
            Gmail Sent copies still waiting stay available above.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
