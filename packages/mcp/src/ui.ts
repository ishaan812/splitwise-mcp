const style = `
  * { box-sizing: border-box; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #0f1115; color: #e8e8ec;
         display: flex; justify-content: center; padding: 48px 16px; margin: 0; }
  main { width: 100%; max-width: 560px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #9a9aa5; font-size: 14px; margin-bottom: 28px; }
  .card { background: #1a1d26; border: 1px solid #2c303e; border-radius: 12px; padding: 24px; margin-bottom: 16px; }
  label { display: block; font-size: 13px; color: #9a9aa5; margin: 14px 0 6px; }
  input[type=email], input[type=password], input[type=text] { width: 100%; padding: 10px 12px; border-radius: 8px;
         border: 1px solid #3a3f52; background: #12141b; color: #e8e8ec; font-size: 15px; }
  input:focus { outline: none; border-color: #5b8cff; }
  button { margin-top: 20px; width: 100%; padding: 11px; border: 0; border-radius: 8px; font-size: 15px;
         font-weight: 600; cursor: pointer; background: #5b8cff; color: #fff; }
  button:hover { background: #4a7bf0; }
  button.danger { background: transparent; color: #ff7a7a; border: 1px solid #5c3232; }
  .error { background: #3a1d1d; border: 1px solid #5c3232; color: #ffb3b3; border-radius: 8px;
         padding: 10px 12px; font-size: 14px; margin-top: 16px; }
  .ok { color: #6fdc8c; font-weight: 600; }
  pre { background: #12141b; border: 1px solid #2c303e; border-radius: 8px; padding: 12px;
         overflow-x: auto; font-size: 12.5px; line-height: 1.5; position: relative; }
  .copy { position: absolute; top: 8px; right: 8px; width: auto; margin: 0; padding: 4px 10px;
         font-size: 12px; background: #2c303e; }
  h2 { font-size: 15px; margin: 22px 0 8px; }
  .note { font-size: 12.5px; color: #9a9aa5; margin-top: 6px; }
  .account { border-top: 1px solid #2c303e; padding-top: 12px; margin-top: 12px; }
  .account button { margin-top: 8px; padding: 7px; }
  .warn { color: #ffcf5c; font-size: 12.5px; margin-top: 16px; }
`;

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — splitwise-mcp</title><style>${style}</style></head>
<body><main><h1>splitwise-mcp</h1><div class="sub">${title}</div>${body}</main>
<script>
function copy(id, btn) {
  const text = document.getElementById(id).textContent;
  const done = () => { btn.textContent = "copied"; setTimeout(() => { btn.textContent = "copy"; }, 1500); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}
function fallbackCopy(text, done) {
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  document.body.removeChild(area);
  done();
}
</script></body></html>`;

export function homePage(error?: string): string {
  return page("Connect a Splitwise account", `
  <div class="card">
    <form method="POST" action="/login">
      <label for="email">Splitwise email</label>
      <input type="email" id="email" name="email" required autocomplete="username" autofocus>
      <label for="password">Splitwise password</label>
      <input type="password" id="password" name="password" required autocomplete="current-password">
      <label for="confirm_link">Confirmation link (only if Splitwise emailed you one)</label>
      <input type="url" id="confirm_link" name="confirm_link" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://www.splitwise.com/m/...">
      <button type="submit">Log in</button>
      ${error ? `<div class="error">${esc(error)}</div>` : ""}
    </form>
    <div class="note">Each person connects their own account and gets their own MCP token, which reaches only
    that account. The password is used once to fetch an OAuth token from Splitwise and is never stored.
    If Splitwise asks you to confirm a new login, don't click the link in the email: paste it above with your email and
    password and log in again, so this server confirms it from its own location.</div>
  </div>
  <div class="card">
    <form method="POST" action="/login">
      <div class="note">Splitwise asking to confirm a new device or location on every try? Run
      <code>node packages/cli/dist/main.js login</code> on a computer where you use Splitwise, then paste the
      <code>token</code> and <code>tokenSecret</code> from <code>~/.config/splitwise-mcp/credentials.json</code> here.</div>
      <label for="oauth_token">OAuth token</label>
      <input type="text" id="oauth_token" name="oauth_token" required autocomplete="off" autocapitalize="off" spellcheck="false">
      <label for="oauth_secret">OAuth token secret</label>
      <input type="password" id="oauth_secret" name="oauth_secret" required autocomplete="off">
      <button type="submit">Connect with token</button>
    </form>
  </div>
  <div class="card">
    <h2 style="margin-top:0">Disconnect your account</h2>
    <form method="POST" action="/logout">
      <label for="bearer">Your MCP token (the Bearer value from your Option A config)</label>
      <input type="password" id="bearer" name="bearer" required autocomplete="off">
      <button type="submit" class="danger">Disconnect</button>
    </form>
    <div class="note">Only the holder of an account's MCP token can disconnect it, and this page never lists who else
    is connected. Lost your token? Log in again: that replaces your old token.</div>
  </div>`);
}

export type ConnectInfo = {
  name: string;
  email: string;
  mcpUrl: string;
  bearerToken: string;
  oauthToken: string;
  oauthSecret: string;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function mcpConfig(info: ConnectInfo): string {
  return JSON.stringify({
    mcpServers: {
      splitwise: {
        url: info.mcpUrl,
        headers: { Authorization: `Bearer ${info.bearerToken}` },
      },
    },
  }, null, 2);
}

function envVars(info: ConnectInfo): string {
  return `SPLITWISE_OAUTH_TOKEN=${info.oauthToken}\nSPLITWISE_OAUTH_SECRET=${info.oauthSecret}`;
}

function agentMessage(info: ConnectInfo): string {
  return `Connect my Splitwise as a remote MCP server (Streamable HTTP).
URL: ${info.mcpUrl}
Token: ${info.bearerToken}
Send it as the header "Authorization: Bearer <token>". If you store the token in a secret or credentials field, store only the token above, without "Bearer" or quotes.
Then call the whoami tool to confirm it shows my account, and give me a short summary of my balances and groups. For any change to expenses, show me the preview first and only write after I approve.`;
}

export function connectedPage(info: ConnectInfo): string {
  return page("Account connected", `
  <div class="card">
    <div><span class="ok">Connected</span> as ${esc(info.name)} (${esc(info.email)})</div>
    <h2>Easiest — paste this message to Muse or any agent</h2>
    <pre><code id="agentmsg">${esc(agentMessage(info))}</code><button class="copy" onclick="copy('agentmsg', this)">copy</button></pre>
    <h2>Or fill the fields yourself</h2>
    <label>Server URL</label>
    <pre><code id="mcpurl">${esc(info.mcpUrl)}</code><button class="copy" onclick="copy('mcpurl', this)">copy</button></pre>
    <label>Token (if a box asks for a token or API key, paste exactly this)</label>
    <pre><code id="bearer">${esc(info.bearerToken)}</code><button class="copy" onclick="copy('bearer', this)">copy</button></pre>
    <h2>Option A — MCP config JSON</h2>
    <pre><code id="mcpcfg">${esc(mcpConfig(info))}</code><button class="copy" onclick="copy('mcpcfg', this)">copy</button></pre>
    <div class="note">Streamable HTTP MCP endpoint, live now. Keep the bearer token secret — it is full access.
    The URL above uses the address you opened in your browser — if your agents run on other machines or in the
    cloud, replace the host with the address they use to reach this server.</div>
    <h2>Option B — let agents run their own local server</h2>
    <pre><code id="envvars">${esc(envVars(info))}</code><button class="copy" onclick="copy('envvars', this)">copy</button></pre>
    <div class="note">Same account as environment variables for a locally-run splitwise-mcp (stdio).</div>
    <div class="warn">These credentials are shown once. The server keeps only a hash of the MCP token, so if you
    lose it, log in again to get a new one (the old one stops working).</div>
  </div>
  <div class="card"><a href="/" style="color:#5b8cff">Back</a></div>`);
}
