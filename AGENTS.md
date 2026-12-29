# Stratagem Licensing Server Agent Rules

These rules are mandatory for every agent working in this repository or the
`access-portal` application.

## Scope and authority

- Work only on the files and services explicitly named by the owner.
- Treat the public homepage, access portal, product registry, and licensing
  server as separate components.
- Do not investigate or modify Cloudflare, cloudflared, tunnels, Hermes,
  Paperclip, unrelated applications, or unrelated infrastructure unless the
  owner gives a new explicit directive.
- When directives conflict or an instruction is ambiguous, stop and ask. Do
  not reinterpret an ambiguous request as permission for a broader change.

## Git and repository protection

- The SSH remote is an invariant. Never change, replace, or downgrade it.
- Never inspect historical commits or reconstruct old versions unless the
  owner explicitly authorizes that investigation.
- Never force-push, delete branches, rewrite refs, reset, or roll back work
  unless the owner explicitly authorizes that exact operation.
- Before any write, record the current status and preserve uncommitted work in
  a recoverable patch or snapshot.
- After a write, report the exact current state, not merely actions that once
  occurred.

## Credentials and authentication

- Never print, disclose, rotate, or invent credentials. The only permitted
  credential copy is the existing licensing token into the explicitly
  authorized portal environment variable below.
- Preserve the existing licensing `ADMIN_TOKEN` unchanged.
- The access portal must forward the existing licensing bearer token through
  its configured environment variable for the Licensing Server product. Do
  not replace the licensing server's own bearer authentication.
- Never inject credentials into client-visible HTML, JavaScript, logs, or
  source control.

## Files and deployments

- Use an explicit file allowlist before editing or deploying.
- Do not copy one application over another application.
- Do not overwrite runtime data, `.env` files, keys, tokens, or product data
  unless the owner explicitly authorizes that exact file.
- Deploy source changes to the existing production location, then restart only
  the explicitly affected service. Never restart the VPS.
- Do not use GitHub Actions or change existing workflows.

## Required verification

- Verify the public homepage, login completion, `/portal` dashboard, product
  registry, SpiderFoot entry, Licensing Server entry, and every existing
  registered product.
- Verify direct Licensing Server admin requests still require a bearer token.
- Verify the authenticated portal proxy succeeds using the configured bearer
  forwarding.
- Verify the responsive licensing interface at phone, tablet, laptop, and
  desktop widths when responsive UI work is in scope.
- Report unresolved defects and limitations plainly; never label a reverted
  action as current or complete.
