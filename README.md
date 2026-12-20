<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako Docs" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**Documents, spreadsheets and presentations.** Tunako Docs is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

## What works now

- **Edits Office files in the browser** with [Collabora Online](https://www.collaboraonline.com/) (community edition) in an iframe, through WOPI. Docs is the WOPI host: CheckFileInfo, GetFile, PutFile, the lock operations, "save as" and rename. Text (`.docx .odt .rtf .txt`), spreadsheets (`.xlsx .ods .csv`) and presentations (`.pptx .odp`).
- **Files stay in Tunako Drive.** Docs keeps no file bytes: a save is a new Drive version for the person (Docs acts for them with `X-Tunako-Act-As`), saves of the same person within five minutes are coalesced by Drive. Sharing, history, restore and trash are Drive's, shown in the Docs frame.
- Several people in the same file, no limit by default (an optional ceiling in the settings). Tokens are short lived, bound to a person and a file, and the right is read again from OpenFGA at every call.
- Create blank, from a template, or from a template filled from a CRM opportunity (`{{account.name}}` and friends). Templates gallery with categories and Tunako's own templates.
- Comments are read from the file (docx, xlsx, pptx, odf), mentions notify through the hub, with an offer to share. Export and "save as" to PDF, PDF/A, and between formats.
- Macros are never run; a list of what the engine does not reproduce is shown at opening and published.
- Send for signature: freezes a PDF copy next to the document and starts a draft in Tunako Sign. A signed document and one in a signature are read only.
- Create a draft invoice in Invoicerr from a quote (outbound connector, nothing is sent).
- Spreadsheets as a destination (`POST /api/documents/{id}/rows`) for Forms and Invoicerr.
- Mobile is read only.

The WOPI interface is the seam: nothing outside the `engine` settings and `/wopi` knows the engine is Collabora.

## Run it locally

You need the shared stack of the [platform](https://github.com/tunako-app/platform) (PostgreSQL, NATS, OpenFGA), Docker for the engine, and Node 22.22+ or 24.15+.

```sh
npm install --install-links
npm run dev:engine                  # Collabora on 127.0.0.1:5140 (docker compose, random admin password in .env.dev)
npm run build
HOST=0.0.0.0 npm start             # :5108; 0.0.0.0 so the engine in its container can call /wopi
npm run dev:web                     # the web app with hot reload on :5173
```

The page must be served from `127.0.0.1` (not `localhost`): the engine only lets its own hosts frame it.

| Variable | Default | What it is |
| --- | --- | --- |
| `DOCS_ENGINE_PUBLIC_URL` | `http://127.0.0.1:5140` | Where browsers load the editor from. |
| `DOCS_ENGINE_INTERNAL_URL` | the public one | Where Docs calls the engine (discovery, conversions). |
| `DOCS_WOPI_HOST_URL` | `http://host.docker.internal:5108` | Where the engine calls Docs's `/wopi`. |
| `DOCS_ENGINE_ADMIN_PASSWORD` | unset | The engine's admin console password, for the health numbers of the admin screen. |
| `DOCS_SERVICE_TOKEN` | unset | An ID service account token with the app roles `drive:act-as` (saves) and, for others, `docs:writer`. |
| `DOCS_SECRET_KEY` | unset | Encrypts the Invoicerr API key at rest. Vault references answer 422 until Vault exists. |

The engine settings can also be changed in the admin screen (saved in the database, they win over the environment).

## Tests

`npm test` runs against the stack: WOPI (a scripted client plays the calls Collabora makes), the API, signing, admin. With `DOCS_ENGINE_LIVE=1` and the engine up, `test/engine.live.spec.ts` drives the real Collabora in a browser: the editor loads a document through our `/wopi` paths and a typed sentence comes back through PutFile as a new Drive version.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/docs:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5108.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what Docs shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The bookmark ribbon rises. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Create family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

AGPL-3.0, see `LICENSE`. The Tunako name and logos are not licensed for reuse.
