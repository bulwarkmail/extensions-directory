# Bulwark Extensions

The directory of plugins and themes for [Bulwark Webmail](https://bulwarkmail.org), live at
[extensions.bulwarkmail.org](https://extensions.bulwarkmail.org). Authors add an extension in the
dashboard and submit versions from the website, from GitHub Actions (trusted publishing, no secrets) or
from any CI with a scoped API token. The directory builds every version itself from the named commit,
runs the webmail's own install checks and a code scanner, and a reviewer approves it before it is
published and signed. Bulwark's admin console installs extensions from here. How authors publish:
[`content/publishing.md`](content/publishing.md) (served at `/publishing`). The design and its reasons:
[`docs/rework-plan.md`](docs/rework-plan.md).

Next.js 16 (App Router, standalone output), SQLite through better-sqlite3 and Drizzle, iron-session for
sessions. The design follows the Bulwark website's "Flat fields" system: the tokens and `.bw-*` classes
in `app/globals.css` are copied from [bulwarkmail/website](https://github.com/bulwarkmail/website) and
must stay in step with it.

## Layout

- `app/api/v1` is what deployed webmails call; its responses are frozen (`tests/v1`).
- `app/api/v2` is the current API: `/publish`, `/publish/dry-run`, `/submissions/{id}`, and everything
  else through one route table in `lib/api/v2.ts`.
- `lib/pipeline` builds submissions; `lib/worker.ts` runs it as a second process
  (`worker/main.ts`), which also publishes approved versions, signs them and sends mail.
- `lib/webmail-compat/vendor` is a verbatim copy of the webmail's package checks. Refresh it with
  `node scripts/sync-webmail-compat.mjs <webmail checkout>`.
- `packages/cli` is `@bulwarkmail/extension-cli`; `action/` is the `bulwarkmail/publish-extension`
  GitHub Action (its `dist/` is committed and rebuilt with `npm run build:cli`).

## Run it locally

```bash
npm ci
cp .env.example .env        # set the session secrets; the BULWARK_ID_* values are only needed for sign-in
npx drizzle-kit migrate     # creates data/extensions.db
npm run dev                 # http://localhost:3001
npm run build:scripts && node deploy/dist/worker.cjs   # the worker, with Docker for builds
```

`npx tsx scripts/seed-admin.ts <github-login>` makes a GitHub account a super admin. Without Docker,
set `SANDBOX_RUNNER=off`: extensions without a build step still go through.

The `Dockerfile` and `docker-compose.yml` run the website only. They start no worker, so submissions
stay queued and nothing is built, signed or published, and they don't apply the database migrations.
Production runs under systemd as described under Deploying.

Checks, as CI runs them: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`,
`npm run build:scripts`, `npm run build:cli`.

## Deploying

Production runs on mail.rath.li under systemd, behind nginx, as two services from the same release:
the website (`extension-directory.service`, user `extdir-web`) and the worker
(`extension-directory-worker.service`, user `extdir-worker`), plus a oneshot migration service
(`extension-directory-migrate.service`, user `extdir-web`). Builds run on a separate VM (VM 111
`extbuild`, 10.10.10.67) that the worker reaches over SSH; see [`deploy/build-vm`](deploy/build-vm).
The one-time server preparation is [`deploy/server-setup.sh`](deploy/server-setup.sh).

To deploy, open **Actions → Deploy → Run workflow** on `main`. The same workflow also deploys every
push to `main` once the repository variable `AUTO_DEPLOY` is set to `true`; while it is unset, pushes
only run CI.

The workflow runs in two jobs. The build job builds the standalone server and the bundled scripts on
the runner, starts that exact bundle and checks that it answers, without access to the deploy key.
The deploy job downloads that verified artifact and streams it over SSH as `bw-deploy` to
`/usr/local/bin/extdir-deploy` on the server ([`deploy/extdir-deploy.sh`](deploy/extdir-deploy.sh)).
The deploy key can run nothing else, and `bw-deploy` cannot read the settings or the database. On the server
the script:

1. unpacks the bundle into `/opt/extension-directory/releases/<time>-<sha>` and rejects foreign links
   and `.env` files,
2. points `/opt/extension-directory/next` at the release and starts
   `extension-directory-migrate.service`, which runs as `extdir-web` to back up the database to
   `/opt/extension-directory/backups/` and apply new migrations and data steps
   ([`deploy/migrate.cjs`](deploy/migrate.cjs), [`scripts/post-migrate.ts`](scripts/post-migrate.ts)),
3. points `/opt/extension-directory/current` at the release and restarts `extension-directory.service`
   and `extension-directory-worker.service`,
4. checks the site answers, and switches back to the previous release if it does not.

The same workflow has a **rollback** action that switches to the previous release. The server keeps
the last five releases and ten database backups. `data/` and `keys/` live in
`/opt/extension-directory` and are shared by every release. The settings are in
`/etc/bulwarkmail/extension-directory.env`, which only root reads. systemd hands them to the services,
so a change needs a restart of both.

Authors get their mail from `MAIL_FROM` through `SMTP_HOST`, `SMTP_USER` and `SMTP_PASSWORD`, at most
`MAIL_HOURLY_LIMIT` (60) an hour and a third of that to one author. The rest waits in the queue, and `0` stops sending. Without
`SMTP_HOST` everything waits.

In production the web app needs three keys of its own in that file, each made with
`openssl rand -hex 32`: `AUTHOR_SESSION_SECRET` seals the session cookie, `TOKEN_PEPPER` keys the stored
hashes of API tokens and `IP_HASH_SALT` keys the stored hashes of client addresses. When one of them is
missing, shorter than 32 characters or obviously not random, the app answers every request with an
error and the server log names the key and says why. The same goes for a value that was ever written
out in this repository (an old example value, a development key, a secret from its tests) and for
anything close to one: such a value with characters added, changed or left out, in quotes, with other
separators or written backwards, and such a value run through base64, hex, base32 or a hash command.

Changing the session secret signs everyone out once. Changing the token pepper makes every API token
invalid, so their owners have to create new ones. Changing the salt starts the daily download counts
and the rate limits over.

The workflow needs the `production` environment secret `DEPLOY_SSH_KEY` and the repository variables
`NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_UMAMI_WEBSITE_ID` and `NEXT_PUBLIC_UMAMI_SCRIPT_URL`, which are
built into the page.

After changing `deploy/extdir-deploy.sh` or `deploy/extension-directory*.service`, install them into
`/usr/local/bin/extdir-deploy` and `/etc/systemd/system/` on the server by hand; the workflow does not
update the script or the unit files.

## Agents and official plugins and themes

Agents can publish the Bulwark organization's own plugins and themes without a browser: reserve a new
one, look through a submission, and approve or reject it. They start the workflow
[`official.yml`](.github/workflows/official.yml), usually with `npm run directory` in
[bulwarkmail/plugins](https://github.com/bulwarkmail/plugins#releasing). It signs in with GitHub OIDC, so
the only thing needed is a GitHub CLI signed in as the person who allowed it. The rules are in
[`lib/official.ts`](lib/official.ts):

- only this workflow file, from `main`, started by hand by that person, in the environment
  `official-extensions`;
- only new plugins from `bulwarkmail/plugins` and new themes from `bulwarkmail/themes`;
- only extensions the organization owns, and only versions its own publish workflow submitted;
- only a submission that passed the build and the checks, named by the SHA-256 of the reviewed bundle;
- the right runs for 180 days and ends early when an admin revokes it or its giver stops being a super
  admin who owns the organization.

A super admin allows it again, and any admin revokes it, under `/admin/tokens`. Every use is in the audit
log as `agent`, with a link to the workflow run. The runs and their results are public.

## Sign-in

People sign in with their Bulwark account: OpenID Connect (authorization code with PKCE) against
Bulwark ID, the authentik instance at id.bulwarkmail.org, which also offers GitHub sign-in. The web app
needs `BULWARK_ID_ISSUER` (`https://id.bulwarkmail.org/application/o/bulwark-extensions/`),
`BULWARK_ID_CLIENT_ID` (`bulwark-extensions`) and `BULWARK_ID_CLIENT_SECRET` in the settings. The client's
redirect URI is `https://extensions.bulwarkmail.org/api/v1/auth/callback` (`http://localhost:3001/...`
in development) and it asks for the scopes `openid profile email github`.

Authors are keyed by their GitHub account id, which the `github` scope adds to the ID token when the
Bulwark account has GitHub linked. The first sign-in of an account whose GitHub id matches an existing
author signs in as that author and stores the Bulwark subject on it (`authors.bulwark_sub`). An account
without GitHub linked can sign in, but the dashboard and publishing ask it to link GitHub under
Sign-in and security at Bulwark ID.

After a sign-in the app sets the `bw_account` cookie for all of bulwarkmail.org, which the other
Bulwark sites read to show who is signed in. On bulwarkmail.org the directory's session ends when that
cookie is gone, so signing out on any Bulwark site signs out here too, and a page visit with the cookie
but no session signs in silently (`prompt=none`, see `proxy.ts`). Sign-out ends the session, clears the
cookie and continues to the licence portal's sign-out, which ends the Bulwark ID session
(`BULWARK_SIGNOUT_URL` overrides that address).

`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are no longer used for sign-in. When set, they only
raise the GitHub API rate limit for repository lookups, as `GITHUB_TOKEN` does.

## Signing keys

Approved bundles are signed with an online Ed25519 key (`keys/signing.pem`, readable by the worker
only). The keys allowed to sign are listed in a keyring signed by an offline root key; the webmail
pins the root key. Both keys are in the vault (collection Agent), each in the item's hidden field
`private_key`, never in its notes. To rotate the online key, generate a
new one, sign a new keyring with both keys (the old one `retired`) and import it on the server; the
worker signs every served version with the current key when it starts and every minute after. Commands: [`scripts/keys.ts`](scripts/keys.ts).

### Post-quantum signatures

Every version also gets an `mldsa65-ed25519` signature: ML-DSA-65 and Ed25519 together (the RFC 10073
composite), valid only when both halves verify. It has its own offline root, online key and keyring:

- `GET /api/v3/keys`: keyring v2, signed by the hybrid root, listing hybrid online keys only.
- `GET /api/v3/bundles/<slug>/<version>/signature`: `{ statement, alg, keyId, signature }`. The
  statement is release v2 (release v1 plus `alg`). The signature is 4.5 KB of base64, too large for a
  response header behind common proxies, so it is a document of its own.
- The Ed25519 keyring at `/api/v2/keys` and the `X-Bundle-*` headers stay as they are for older webmails.

The scheme is the webmail's `lib/pqc`, copied by `node scripts/sync-webmail-compat.mjs <webmail> pqc`.
Both repos' tests check `tests/fixtures/directory-signing.vectors.json`.

To switch it on, in this order:

1. On a workstation with the vault, make the root and the online key. Each is one JSON line, stored in
   the item's hidden field `private_key`:

   ```sh
   vw store "Bulwark extensions – post-quantum root key" field:private_key --create --collection Agent -- node deploy/dist/keys.cjs generate --hybrid
   vw store "Bulwark extensions – post-quantum online key" field:private_key --create --collection Agent -- node deploy/dist/keys.cjs generate --hybrid
   vw exec --file k="vault://Bulwark extensions – post-quantum root key/field:private_key" -- node deploy/dist/keys.cjs public "{{file:k}}"
   vw exec --file k="vault://Bulwark extensions – post-quantum online key/field:private_key" -- node deploy/dist/keys.cjs public "{{file:k}}"
   vw exec --file root="vault://Bulwark extensions – post-quantum root key/field:private_key" -- \
     node deploy/dist/keys.cjs keyring --root "{{file:root}}" --key mldsa65-ed25519:<online public key>:active --out keyring-v2.json
   ```

   The root's `publicKey` line (`mldsa65-ed25519:<base64>`) is what the webmail pins and what admins of
   a self-hosted directory put in `EXTENSION_DIRECTORY_ROOT_KEYS`. After that the root key leaves the
   vault only to sign the next keyring.
2. Deploy this version. Migration 0009 runs with it.
3. On the server, add the root to `EXTENSIONS_ROOT_KEYS` (comma-separated, next to the Ed25519 root),
   put the online key in `keys/signing-hybrid.json` (owner the worker user, `chmod 600`: the worker
   refuses a file other users can read), set
   `HYBRID_SIGNING_KEY_FILE` to that file in the settings, run `node deploy/dist/keys.cjs import keyring-v2.json`
   and restart the worker. New versions are signed with both keys from then on.
4. Sign the versions published before: `node deploy/dist/resign-hybrid.cjs` lists them and writes
   nothing; `node deploy/dist/resign-hybrid.cjs --write` signs them. It signs only what the bundle
   download serves (no rejected or pending versions, nothing of a suspended extension), takes each
   statement from the version's signed Ed25519 statement (only when that signature verifies and the
   statement names the version's own extension, version and bundle; it lists the others as "no valid
   statement" and leaves them alone), and writes each version together with its audit entry. It skips
   versions already signed by the current key, so it can run again at any time, also after it stopped
   half-way. The worker does the same by itself at start and every minute once `HYBRID_SIGNING_KEY_FILE`
   is set, so a version that is served again later (an extension unsuspended or unarchived, or one
   suspended while a key was rotated) carries the current key's signature within a minute; the script is
   for doing it at once and seeing what it signs.
5. Check `/api/v3/keys` and the signature of one version. Only then a webmail release pins the root.
   From that release on, the webmail refuses the official directory's bundles without a valid hybrid
   signature.

Rotating the hybrid online key: webmails take a post-quantum signature only from a key the keyring
lists as `active`, so the old key stays active until every version carries the new key's signature:

1. Sign and import a keyring v2 that lists both keys as `active`.
2. Wait at least 10 minutes. Webmails keep a keyring for 10 minutes; newer ones fetch it again once for
   a key they don't know, older ones don't, and would refuse the new key's signatures until then.
3. Replace the key file with the new key and restart the worker.
4. Run `resign-hybrid.cjs --write` (or wait for the worker's next minute).
5. Sign and import a keyring v2 with the old key `retired`, or `revoked` if it leaked.

A self-hosted directory does the same with its own keys. A webmail that has the directory's hybrid root
in `EXTENSION_DIRECTORY_ROOT_KEYS` accepts only hybrid signatures from it.
