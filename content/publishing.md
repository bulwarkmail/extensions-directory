# Publishing an extension

Every version of a plugin or theme goes through the same steps, however it is submitted:

1. You name a commit (a tag is best). The directory fetches your public repository at exactly that commit.
2. The directory builds the bundle itself. If `package.json` has a `build` script, it runs `npm ci --ignore-scripts` and then `npm run build` without network access, and takes the output from `dist/`, `build/` or the extension's folder. Without a build script, the plain files in the extension's folder are the bundle. Bundles you built yourself (a committed `dist/` or a `.zip`) are never used.
3. It runs the same install checks a Bulwark Webmail runs, and a code scanner.
4. A reviewer looks at the result, including what changed since your previous version, and approves or rejects it. You get an email either way.
5. On approval the bundle is signed by the directory and published. The page of each version shows the commit and the workflow it came from.

Nothing is ever published without a reviewer.

## First time: add the extension

Sign in with your Bulwark account (it needs GitHub linked), open the [dashboard](/dashboard) and add the extension: its id (the `id` in `manifest.json`), whether it is a plugin or a theme, and the repository it is built from. Repositories on github.com, gitlab.com and codeberg.org work. For a repository with several extensions, give the folder that holds `manifest.json`.

You can then submit a version from the extension's page in the dashboard. The rest of this page is about submitting from CI instead.

## From GitHub Actions (trusted publishing)

With trusted publishing, GitHub gives your workflow a short-lived token that says which repository, workflow file and environment it is running in. The directory checks that token against the publisher you registered. There is no secret to store, rotate or leak.

1. On the extension's page in the dashboard, under "Publish from CI", add a trusted publisher: the repository, the workflow file (for example `.github/workflows/publish.yml`), and optionally a GitHub environment. By default only tags may publish. The repository must belong to your GitHub account or to an organization you are a member of in the directory; for any other repository, ask the directory's staff to add the publisher. A publisher stops working when the person who added it no longer owns the repository or has left that organization; someone who still does can add it again.
2. Add the workflow to the repository:

```yaml
name: Publish to Bulwark Extensions
on:
  push:
    tags: ["v*"]
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    runs-on: ubuntu-latest
    environment: release
    steps:
      - uses: bulwarkmail/publish-extension@v1
        with:
          subpath: my-plugin   # only for a repository with several extensions
```

3. Push a tag. The job submits the tagged commit, waits for the build and the checks, and fails if they fail. It finishes once the version is waiting for review; the job summary links to the submission.

### Changelog

Admins read a version's changelog in the webmail before they update, together with the notes of every version they skip. The directory takes it from the first of these that has notes for the version:

1. A `CHANGELOG.md` in the extension's folder (the subpath, or the repository root). It needs a level-2 heading that starts with the version; a date after it is fine, and so is the [Keep a Changelog](https://keepachangelog.com) layout. The notes run to the next level-2 heading:

   ```markdown
   # Changelog

   ## 1.4.1 (2026-10-29)

   ### Security
   - Escape the sender's name in the reply header.

   ### Fixed
   - Keep the header block intact when folding long headers.
   ```

   A `### Security` or `### Breaking` heading marks the update in the webmail, so admins notice it.
2. The release notes of the tag's release on GitHub, GitLab or Codeberg.
3. A `changelog` string in manifest.json.

Without any of them the version is published without a changelog.

To check pull requests without submitting anything, run a dry run. It builds and checks the commit and reports the result, and nothing is queued for review:

```yaml
on: pull_request
permissions:
  contents: read
  id-token: write
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: bulwarkmail/publish-extension@v1
        with:
          dry-run: true
```

Dry runs from branches and pull requests are allowed even when the publisher only accepts tags. Pull requests from forks get no token from GitHub, so they can't run this step; start a dry run from the dashboard instead (below).

## From anywhere else (API tokens)

For GitLab CI, Forgejo Actions or a script, create an API token on the [tokens page](/dashboard/tokens). A token is limited to the extensions you pick and to what it may do (submit, dry run, read status), and it expires. It is shown once; store it as a CI secret named `BULWARK_EXTENSIONS_TOKEN`. Send it to the publishing endpoint with the extension's slug and the ref to build:

```sh
curl -X POST https://extensions.bulwarkmail.org/api/v2/publish \
  -H "Authorization: Bearer $BULWARK_EXTENSIONS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "slug": "my-plugin", "ref": "v1.2.0" }'
```

`/api/v2/publish/dry-run` takes the same body and only builds and checks. The answer tells you where to poll for the result (see "The API" below).

GitLab CI:

```yaml
publish:
  image: node:22
  rules:
    - if: $CI_COMMIT_TAG
  script:
    - >
      curl --fail-with-body -X POST https://extensions.bulwarkmail.org/api/v2/publish
      -H "Authorization: Bearer $BULWARK_EXTENSIONS_TOKEN"
      -H "Content-Type: application/json"
      -d "{ \"slug\": \"my-plugin\", \"ref\": \"$CI_COMMIT_TAG\" }"
```

A token can only submit from the repository and folder set on the extension; it can't point the extension elsewhere. Send the name of a tag or branch of that repository as `ref` (GitLab CI: `$CI_COMMIT_TAG`, GitHub Actions: `github.ref_name`). A commit works too when it is on the default branch. A dry run takes any commit.

## Before you submit

On the extension's page in the dashboard, submit the tag, branch or commit with **Dry run: build and check only** ticked. The directory builds it and runs the same install checks and code scanner as for a real submission, shows you the result, and queues nothing for review.

The reviewer and the listing see everything a webmail grants the version, not only `permissions`: the optional permissions it knows, the tier, `httpOrigins`, `apiPostPaths`, `frameOrigins` and the servers named under `credentials`. An update that adds to any of them is pointed out to the reviewer. `permissions` and `optionalPermissions` must each be a list of strings.

## The API

The Action uses these endpoints; you can call them directly.

```
POST /api/v2/publish            Authorization: Bearer <GitHub OIDC token | bwx_ API token>
POST /api/v2/publish/dry-run    same
GET  /api/v2/submissions/{id}   Authorization: Bearer <pollToken from the response>
```

The body is JSON. With an OIDC token: `subpath` (for monorepos) and optionally `ref`, which must match the workflow's ref; the commit built is always the one the workflow runs for. With an API token: `slug` and `ref`.

The answer is `202` with the submission's `id`, `url`, `statusUrl` and a `pollToken`. Poll `statusUrl` until `status` is `awaiting_review` (built and checked, waiting for a reviewer), `build_failed`, `blocked`, `dry_run_passed` or `dry_run_failed`.

OIDC tokens must have the directory's address as their audience (`https://extensions.bulwarkmail.org`). Each token works once.

Every version in the listing (`latest`, `newest` and `versions` of `GET /api/v2/extensions/{slug}`, `latest` in `GET /api/v2/extensions`, `GET /api/v2/extensions/{slug}/versions`, and the offers of `POST /api/v2/updates`) says what a webmail grants it:

- `permissions`: the version's permissions together with the optional ones the webmail knows;
- `tier`: `"untrusted"` or `"privileged"` for a plugin, `null` for a theme;
- `httpOrigins`, `apiPostPaths`, `frameOrigins`: the lists from the manifest, as the webmail accepts them;
- `credentialOrigins`: the servers its credentials are sent to, that is each fixed `origin` and the default of a server the admin sets through `originKey`. A server each user enters isn't listed.

The lists are empty when the manifest has none, and all of them are empty for a theme.

## After publishing

From the extension's page in the dashboard you can:

- yank a version: it is no longer offered for new installs and webmails running it are told why, but it can still be downloaded by exact version;
- mark the highest Bulwark version a release works with;
- deprecate the extension, with a message and a replacement;
- edit the description and changelogs (a reviewer approves text changes before they show);
- add maintainers and see downloads per version.

Versions with a pre-release part, like `1.3.0-beta.1`, are published on the beta channel, which webmails only see when an admin turns it on.

## Install links and badges

Every extension page and every version has an **Install on your Bulwark** button. It links to the Bulwark Connector (`connector.bulwarkmail.org`), which opens the extension's marketplace page on the reader's own Bulwark; admins install from there. The connector keeps the reader's server address in their browser only and never sees where a link goes.

You can put the same link in your README:

```markdown
[![Install in Bulwark](https://connector.bulwarkmail.org/badges/admin_extension.svg)](https://connector.bulwarkmail.org/admin_extension?slug=YOUR-SLUG)
```

Add `&version=1.2.0` to offer one version instead of the newest. The extension's page in the dashboard shows the snippet with your slug filled in.
