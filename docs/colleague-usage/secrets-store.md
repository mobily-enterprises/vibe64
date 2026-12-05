# A secrets store for your app

A **secrets store** (Stack resource kind `secrets`) is where your app keeps
secrets it creates or receives while it runs, such as a customer's API keys or
a bot's tokens, instead of in its database or files. It is an OpenBao server
(the open-source fork of HashiCorp Vault; Vault speaks the same API) that gives
your app two things, which it signs in to by AppRole:

- a path of its own in a KV version 2 secrets engine, to **keep** secrets;
- a key of its own in the transit engine, to **encrypt** data it keeps
  elsewhere, without the key ever leaving the store. A secrets store is not where your own deployment
settings go: those stay in **Env** (Development, Staging and Production).

## Declare one

Ask the coding agent, or choose **Add a service** → **Secrets store**. Either
way `genesis/stack.md` gains one resource in `## Resources`:

```json genesis-resource
{
  "id": "secrets",
  "kind": "secrets",
  "environmentAlternatives": [{
    "preferred": true,
    "bindings": {
      "url": "SECRETS_URL",
      "mount": "SECRETS_MOUNT",
      "path": "SECRETS_PATH",
      "roleId": "SECRETS_ROLE_ID",
      "secretId": "SECRETS_SECRET_ID",
      "transitMount": "SECRETS_TRANSIT_MOUNT",
      "transitKey": "SECRETS_TRANSIT_KEY"
    }
  }]
}
```

A secrets resource binds exactly these seven semantics, each to the Env name
your app reads (the names are yours; these are an example), and takes no
optional bindings. A declaration that misses one or binds another is refused
with a message naming each, wherever the Stack is read; ask the coding agent to
fix `## Resources`. Every environment fills the same seven names, so your app's
code is the same everywhere:

| Name (semantic) | What it is |
| --- | --- |
| `url` | The server's address, what OpenBao's and Vault's clients call `BAO_ADDR` or `VAULT_ADDR` |
| `mount` | The KV version 2 engine's mount, usually `secret` |
| `path` | Your app's own path in it: its secrets are `<mount>/data/<path>/<name>` |
| `roleId` | Its AppRole role id |
| `secretId` | Its AppRole secret id: a secret, shown masked in Env |
| `transitMount` | The transit engine's mount, usually `transit` |
| `transitKey` | Your app's own transit key: derived, so every call gives a context, and never deleted |

## How your app uses it

1. Sign in: `POST <url>/v1/auth/approle/login` with
   `{"role_id": <roleId>, "secret_id": <secretId>}`. The answer's
   `auth.client_token` is a token that lasts about an hour; renew it, or sign
   in again when it lapses.
2. Write a secret: `POST <url>/v1/<mount>/data/<path>/<name>` with
   `{"data": {...}}` and the header `X-Vault-Token: <token>`. Read it with
   `GET` on the same address (`data.data` in the answer); list with
   `GET <url>/v1/<mount>/metadata/<path>/?list=true`; delete with `DELETE`
   on `<mount>/metadata/<path>/<name>` (every version).
3. Encrypt with the transit key:
   `POST <url>/v1/<transitMount>/encrypt/<transitKey>` with
   `{"plaintext": <base64 of the data>, "context": <base64 of a context>}`
   answers `data.ciphertext` (`vault:v1:...`); `decrypt` with the same context
   answers `data.plaintext`; `rewrap` moves a ciphertext to the key's newest
   version. The key is derived: each context (for example a record's id) gets
   its own key from it, and a ciphertext decrypts only with its own context.
   The app may also read the key's metadata (`GET <transitMount>/keys/<transitKey>`),
   which holds no key material; nobody can export or delete the key.
4. Anything else is refused (403): another app's or environment's path or key,
   policies, roles and the server's settings.

**Keep or encrypt?** Keep a secret in the KV path when the store should hold
it: an API key the app reads back, a token it renews. Encrypt with transit
when the data must live elsewhere, such as a per-customer key in the app's own
database or files: the database then holds only ciphertext, and reading it
needs the store and the app's own credentials. Transit keeps nothing of yours
but the key, so a ciphertext lost is lost.

Never write the secret id, a token or a secret's value to a file, a log or
the app's output.

## Where the store comes from

- **On your own computer**, Vibe64 supplies nothing: enter the five values in
  the **Development** Env, from an OpenBao you run yourself. The quickest is a
  development server, which keeps everything in memory:
  `bao server -dev -dev-root-token-id=<a token of yours>` (it listens on
  `http://127.0.0.1:8200` and mounts a KV version 2 engine at `secret`). Make
  your app's key and AppRole with that token: `bao secrets enable transit`,
  `bao write -f transit/keys/<key> derived=true`, `bao auth enable approle`, a
  policy that reaches `secret/data/<path>/*` and `secret/metadata/<path>/*`
  and allows `update` on `transit/encrypt/<key>`, `transit/decrypt/<key>` and
  `transit/rewrap/<key>`, `bao write auth/approle/role/<role> role_id=<role>
  token_policies=<policy>`, and
  `bao write -f auth/approle/role/<role>/secret-id` for its secret id.
- **Tests** must run without Vibe64 too. When the five values are absent, a
  project's own test setup starts its own development server (`bao server -dev`
  on a free port, with a token it generates and passes in the environment,
  never on the command line), makes its AppRole as above, gives the tests the
  seven values and stops the server after them. A host that runs your tests (a
  test machine, for example) gives each run a fresh store of its own and
  removes it afterwards.
- **A host that provides resources** (Preview, a workspace's Staging) gives the
  project its own path and transit key of an OpenBao it runs, for development
  and for Staging apart, and fills the seven names itself: they show in Env as
  system values.
  Your host's own guide says how.
- **Production** at mobilynet: **Deploy to production** makes a hosted
  OpenBao (`openbao-2`, mobilynet's `secrets` interface) for the resource,
  priced in the plan with its size, links it to every service of the app and
  gives each the seven names. Staging's and Production's keys and paths are
  never the same. AWS and Google Cloud refuse a secrets store in the
  plan, naming why.

Colleague can explain this, open Env and start Add a service; it never receives
the values.
