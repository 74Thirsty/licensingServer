import fs from 'node:fs';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// The whole UI comes from this one file: head + inline style + favicon,
// ambient/topbar/ticker shell, the sign-in section, and the footer.
const shellSource = fs.readFileSync(new URL('./portal-shell.html', import.meta.url), 'utf8');
const headEnd = shellSource.indexOf('</head>') + '</head>'.length;
const authStart = shellSource.indexOf('<div class="auth-shell"');
const footerStart = shellSource.indexOf('<p class="footer">');
const bodyEnd = shellSource.indexOf('</body>');

if (headEnd < 7 || authStart < 0 || footerStart < 0 || bodyEnd < 0) {
  throw new Error('src/portal-shell.html is missing expected sections');
}

const shellHead = shellSource.slice(0, headEnd);
const shellTop = shellSource.slice(headEnd, authStart);
const shellAuth = shellSource.slice(authStart, footerStart);
const shellFoot = shellSource.slice(footerStart, bodyEnd);

function layout(title, body) {
  const head = shellHead.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
  return `${head}${shellTop}${body}
${shellFoot}</body>
</html>`;
}

export function renderHome({ products, authenticated }) {
  const publicCards = products.map((product) => `
    <article class="card product-card">
      <div class="product-head">
        <div>
          <div class="product-name">${escapeHtml(product.name)}</div>
          <div class="muted small">${escapeHtml(product.id)}</div>
        </div>
        <span class="chip ${product.status === 'operational' ? 'good' : 'warn'}">${escapeHtml(product.status)}</span>
      </div>
      <p class="muted small">${escapeHtml(product.description || '')}</p>
      ${product.publicInformation ? `<p class="muted small">${escapeHtml(product.publicInformation)}</p>` : ''}
    </article>`).join('');

  return layout('Stratagem Access Portal', `
    <section class="card stack hero-card">
      <div>
        <div class="muted small eyebrow">STRATAGEM / ACCESS CONTROL</div>
        <h1>Stratagem Product Access</h1>
        <p class="muted">Central access point for Stratagem products, applications, and administrative services.</p>
      </div>
      <div class="actions">
        ${authenticated
          ? '<a class="button" href="/portal">Open product dashboard</a>'
          : '<a class="button" href="/login">Sign in</a>'}
      </div>
    </section>
    <h2 class="section-title">Products and services</h2>
    <p class="muted small">Public product information only. Access to each product requires product-level authorization.</p>
    <div class="grid">${publicCards}</div>
  `);
}

export function renderLogin({ csrfToken, error, next }) {
  const messages = {
    invalid: 'Incorrect username or password.',
    expired: 'Your session expired. Sign in again.',
    rate: 'Too many attempts. Try again later.',
    csrf: 'The form expired. Reload the page and try again.',
  };
  const message = error ? messages[error] || messages.invalid : '';

  // Start from the sign-in section of the UI file and make the form live.
  let auth = shellAuth;
  auth = auth.replace(/\s*<!-- Local visual copy[^>]*-->/, '');
  auth = auth.replace(
    '<form method="post" action="" class="stack" autocomplete="off" onsubmit="return false">',
    '<form method="post" action="/login" class="stack" autocomplete="off">',
  );
  auth = auth.replace(
    '<input type="hidden" name="_csrf">',
    `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">`,
  );
  auth = auth.replace(
    '<input type="hidden" name="next">',
    `<input type="hidden" name="next" value="${escapeHtml(next || '')}">`,
  );
  auth = auth.replace('required autofocus readonly>', 'required autofocus>');
  auth = auth.replace('required readonly>', 'required>');
  if (message) {
    auth = auth.replace(
      '<p class="muted small">Sign in to access your Stratagem products and services.</p>',
      `<p class="muted small">Sign in to access your Stratagem products and services.</p>
          <div class="alert error" role="alert">${escapeHtml(message)}</div>`,
    );
  }

  return layout('Sign in — Stratagem Access Portal', auth);
}

export function renderPortal({ session, entries, csrfToken, notice }) {
  const cards = entries.map(({ product, authorized }) => {
    const chips = [
      `<span class="chip ${product.status === 'operational' ? 'good' : 'warn'}">${escapeHtml(product.status)}</span>`,
      `<span class="chip">${escapeHtml(product.access)} access</span>`,
    ].join('');
    let action = '';
    if (product.access === 'public') {
      action = product.publicUrl
        ? `<a class="button secondary" href="${escapeHtml(product.publicUrl)}">Open public site</a>`
        : '';
    } else if (!authorized) {
      action = `<span class="muted small">Restricted — requires ${escapeHtml(product.access)} access for ${escapeHtml(product.id)}.</span>`;
    } else if (!product.destination) {
      action = '<span class="muted small">No destination configured. Contact the owner.</span>';
    } else {
      const href = product.proxy ? `/app/${encodeURIComponent(product.id)}` : product.destination;
      action = `<a class="button" href="${escapeHtml(href)}">Open ${escapeHtml(product.name)}</a>`;
    }
    return `
      <article class="card product-card ${authorized ? '' : 'locked'}">
        <div class="product-head">
          <div>
            <div class="product-name">${escapeHtml(product.name)}</div>
            <div class="muted small">${escapeHtml(product.id)}</div>
          </div>
        </div>
        <div class="chips">${chips}</div>
        <p class="muted small">${escapeHtml(product.description || '')}</p>
        <div class="actions">${action}</div>
      </article>`;
  }).join('');

  const notices = {
    loggedout: 'Signed out.',
    sessions: 'Other sessions for this access token were revoked.',
  };
  const noticeMessage = notice ? notices[notice] : '';

  return layout('Product Dashboard — Stratagem Access Portal', `
    <section class="card">
      <div class="session-box">
        <div>
          <div class="muted small eyebrow">STRATAGEM / DASHBOARD</div>
          <h1>Product dashboard</h1>
          <p class="muted small">Signed in as <strong>${escapeHtml(session.subject)}</strong>. Session expires at ${escapeHtml(session.expiresAt)}.</p>
        </div>
        <div class="actions">
          <form class="inline-form" method="post" action="/account/revoke-sessions">
            <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}" />
            <button class="secondary" type="submit">Sign out other sessions</button>
          </form>
          <form class="inline-form" method="post" action="/logout">
            <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}" />
            <button class="danger" type="submit">Sign out</button>
          </form>
        </div>
      </div>
      ${noticeMessage ? `<div class="alert notice mt-16">${escapeHtml(noticeMessage)}</div>` : ''}
    </section>
    <div class="grid">${cards}</div>
  `);
}

export function renderMessage({ title, heading, message, status = 'warn' }) {
  return layout(title, `
    <section class="card stack">
      <div>
        <span class="chip ${status}">${escapeHtml(title)}</span>
        <h1 class="mt-12">${escapeHtml(heading)}</h1>
        <p class="muted">${escapeHtml(message)}</p>
      </div>
      <div class="actions">
        <a class="button" href="/portal">Back to dashboard</a>
        <a class="button secondary" href="/login">Sign in</a>
      </div>
    </section>
  `);
}
