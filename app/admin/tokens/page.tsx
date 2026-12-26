import type { Metadata } from "next";
import { staffPage } from "@/lib/auth/staff";
import { agentGrant, allTokens } from "@/lib/dashboard";
import { formatDate, timeAgo } from "@/lib/utils";
import { Status } from "@/components/status";
import { ActionButton } from "@/components/client/action";

export const metadata: Metadata = { title: "API tokens" };

export default async function AdminTokens() {
  const user = await staffPage("admin");
  const agents = await agentGrant();
  const rows = await allTokens();
  return (
    <div>
      <h1 className="bw-h2">API tokens</h1>
      <div className="bw-table-wrap">
        <table className="bw-table">
          <thead><tr><th scope="col">Token</th><th scope="col">Owner</th><th scope="col">Scopes</th><th scope="col">Expires</th><th scope="col">Last used</th><th scope="col"><span className="bw-muted">Actions</span></th></tr></thead>
          <tbody>
            {rows.map(({ t, login }) => (
              <tr key={t.id}>
                <td>{t.name} <code className="bw-icode">{t.prefix}…</code></td>
                <td>@{login}</td>
                <td>{t.scopes.join(", ")}</td>
                <td>{t.revokedAt ? <Status value="revoked" /> : formatDate(t.expiresAt)}</td>
                <td>{t.lastUsedAt ? timeAgo(t.lastUsedAt) : "never"}</td>
                <td>{t.revokedAt ? null : <ActionButton path={`/admin/tokens/${t.id}/revoke`} label="Revoke" ghost small ask="Why? The owner is told." />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2 className="dx-h2">Agents</h2>
      <p>Agents can reserve, review and approve the Bulwark organization&apos;s own plugins from the Official extensions workflow on GitHub.</p>
      <p>
        {agents?.active ? `Allowed by @${agents.login} until ${formatDate(agents.expiresAt)}, last used ${agents.lastUsedAt ? timeAgo(agents.lastUsedAt) : "never"}.` : agents?.revokedAt ? "Revoked." : agents ? "Expired." : "Not allowed."}
      </p>
      <div className="bw-btns">
        {agents?.active ? <ActionButton path="/admin/agents/revoke" label="Revoke" ghost small confirm="Stop agents from publishing official plugins?" /> : null}
        {user.role === "super_admin" ? <ActionButton path="/admin/agents/allow" label="Allow for 180 days" ghost small confirm="Let agents publish official plugins for 180 days?" /> : null}
      </div>
    </div>
  );
}
