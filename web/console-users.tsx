import { useState } from "react";
import { useIsAdmin } from "./role";
import { del, post, put, useResource, when } from "./api";
import { Card, Empty, ErrorBanner, Loading } from "./components";
import { DangerConfirm, Field, Input, Modal, Select, useSubmit } from "./ui";

export interface ConsoleAccount {
  id: string;
  username: string;
  role: "admin" | "viewer";
  mfa: boolean;
  recoveryRemaining: number;
  createdAt: number;
  lastSeen: number | null;
  /** Folders a viewer is confined to in the file browser. Empty means all of them. */
  folders: string[];
}

/**
 * Who can sign in to this console.
 *
 * Deliberately not the same list as Household accounts: those are TrueNAS
 * users, who own files and connect to shares. These are people who open this
 * dashboard. Somebody can easily need one without the other.
 */
export function ConsoleUsersTab({ meUsername }: { meUsername: string }) {
  const { data, error, loading, reload } = useResource<ConsoleAccount[]>("/api/accounts", 0);
  const [editing, setEditing] = useState<ConsoleAccount | "new" | null>(null);
  const [removing, setRemoving] = useState<ConsoleAccount | null>(null);

  const admins = (data ?? []).filter((a) => a.role === "admin").length;
  const admin = useIsAdmin();

  return (
    <>
      <div
        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 12 }}
      >
        <span className="card-title">
          People who can sign in here. Administrators can change things; viewers can only look.
        </span>
        {admin && (
          <button
            className="btn primary"
            style={{ flex: "none", padding: "8px 16px" }}
            onClick={() => setEditing("new")}
          >
            Add someone
          </button>
        )}
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}

      <Card>
        {loading && !data ? (
          <Loading rows={3} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Can do</th>
                  <th>2FA</th>
                  <th>Last signed in</th>
                  <th style={{ width: 170 }} />
                </tr>
              </thead>
              <tbody>
                {data?.map((a) => (
                  <tr key={a.id}>
                    <td style={{ fontWeight: 600 }}>
                      {a.username}
                      {a.username === meUsername && (
                        <span className="pill info" style={{ marginLeft: 8 }}>
                          you
                        </span>
                      )}
                    </td>
                    <td>
                      <span className={`pill ${a.role === "admin" ? "warn" : "mute"}`}>
                        {a.role === "admin" ? "everything" : "view only"}
                      </span>
                      {a.role === "viewer" && a.folders.length > 0 && (
                        <span className="pill info" style={{ marginLeft: 6 }} title={a.folders.join("\n")}>
                          {a.folders.length === 1 ? "1 folder" : `${a.folders.length} folders`}
                        </span>
                      )}
                    </td>
                    <td style={{ color: a.mfa ? "var(--ok)" : "var(--faint)" }}>
                      {a.mfa ? `✓ on · ${a.recoveryRemaining} codes left` : "off"}
                    </td>
                    <td style={{ color: "var(--muted)" }}>{a.lastSeen ? when(a.lastSeen) : "never"}</td>
                    <td>
                      <div className="row-actions">
                        {/* A viewer may change their own password, and nothing else here. */}
                        {(admin || a.username === meUsername) && (
                          <button className="btn" onClick={() => setEditing(a)}>
                            {admin ? "Edit" : "Change password"}
                          </button>
                        )}
                        {admin && (
                          <button
                            className="btn danger"
                            disabled={a.username === meUsername || (a.role === "admin" && admins === 1)}
                            title={
                              a.username === meUsername
                                ? "You cannot delete the account you are signed in with."
                                : a.role === "admin" && admins === 1
                                  ? "This is the only administrator."
                                  : undefined
                            }
                            onClick={() => setRemoving(a)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!data?.length && (
                  <tr>
                    <td colSpan={5}>
                      <Empty>Nobody yet.</Empty>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {editing && (
        <AccountForm
          account={editing === "new" ? null : editing}
          isMe={editing !== "new" && editing.username === meUsername}
          onlyAdmin={editing !== "new" && editing.role === "admin" && admins === 1}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}

      {removing && (
        <DangerConfirm
          what="account"
          name={removing.username}
          verb="Delete"
          onCancel={() => setRemoving(null)}
          onConfirm={async (confirm) => {
            // The typed name travels with the request, for the server to check.
            await del(`/api/accounts/${encodeURIComponent(removing.id)}`, { confirm });
            await reload();
          }}
          extra={
            <p className="modal-text" style={{ marginTop: 10 }}>
              They stop being able to sign in here. Nothing on the NAS changes — this is not their file access.
            </p>
          }
        />
      )}
    </>
  );
}

function AccountForm({
  account,
  isMe,
  onlyAdmin,
  onClose,
  onSaved,
}: {
  account: ConsoleAccount | null;
  isMe: boolean;
  onlyAdmin: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [username, setUsername] = useState(account?.username ?? "");
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [role, setRole] = useState<"admin" | "viewer">(account?.role ?? "viewer");
  const [folders, setFolders] = useState((account?.folders ?? []).join("\n"));
  const admin = useIsAdmin();
  // One folder to a line. Sent only for a viewer: an administrator is never
  // confined, and saying otherwise in the form would be a promise nobody keeps.
  const folderList =
    role === "viewer"
      ? folders
          .split("\n")
          .map((f) => f.trim())
          .filter(Boolean)
      : [];

  const { busy, error, submit } = useSubmit(async () => {
    if (account && !admin) {
      // Their own password, and only that: the server refuses a viewer any
      // other field, so none is sent.
      await put(`/api/accounts/${encodeURIComponent(account.id)}`, { password, currentPassword });
    } else if (account) {
      await put(`/api/accounts/${encodeURIComponent(account.id)}`, {
        username,
        role,
        folders: folderList,
        ...(password ? { password, ...(isMe ? { currentPassword } : {}) } : {}),
      });
    } else {
      await post("/api/accounts", { username, password, role, folders: folderList });
    }
    onSaved();
  });

  const needCurrent = isMe && !!password;
  const ready =
    username.trim().length >= 2 &&
    (account && admin ? !password || password.length >= 8 : password.length >= 8) &&
    (!needCurrent || !!currentPassword);

  return (
    <Modal
      title={account ? `Edit ${account.username}` : "Add someone"}
      subtitle={
        account
          ? "Leave the password empty to keep the current one."
          : "They will sign in with this username and password."
      }
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !ready} onClick={() => void submit(undefined as void)}>
            {busy ? "Saving…" : account ? "Save" : "Create"}
          </button>
        </>
      }
    >
      <Field label="Username">
        <Input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoFocus
          autoComplete="off"
          disabled={!admin}
        />
      </Field>

      {needCurrent && (
        <Field label="Your current password" hint="Proof it is really you, not just an unlocked browser.">
          <Input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            autoComplete="current-password"
          />
        </Field>
      )}

      <Field label={account ? "New password" : "Password"} hint="At least 8 characters.">
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          placeholder={account ? "unchanged" : ""}
        />
      </Field>

      {admin && (
        <Field
          label="Can do"
          hint={
            onlyAdmin
              ? "This is the only administrator, so the role cannot be changed."
              : "A viewer sees every page but every change is refused — by the server, not just by hiding buttons."
          }
        >
          <Select value={role} onChange={(e) => setRole(e.target.value as "admin" | "viewer")} disabled={onlyAdmin}>
            <option value="admin">Everything</option>
            <option value="viewer">View only</option>
          </Select>
        </Field>
      )}

      {admin && role === "viewer" && (
        <Field
          label="Folders they can open"
          hint={
            "One to a line, for example /mnt/tank/family/ana. Leave it empty and they can open every folder. " +
            "With folders listed, Files shows them those and nothing beside them — enforced by the server. " +
            "Pool, share and app names on the other pages stay visible."
          }
        >
          <textarea
            className="input"
            rows={3}
            value={folders}
            onChange={(e) => setFolders(e.target.value)}
            placeholder="every folder"
            spellCheck={false}
            style={{ fontFamily: "var(--mono, monospace)", resize: "vertical" }}
          />
        </Field>
      )}

      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}
