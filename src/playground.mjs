export const PLAYGROUND_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ipweave · Hybrid GeoIP Gateway</title>
  <style>
    :root {
      --bg: #0b101b; --card: #121a2b; --border: #22304b; --text: #e6edf7;
      --muted: #8ea0bd; --accent: #38bdf8; --good: #22c55e; --warn: #f59e0b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: radial-gradient(circle at top right, #13223e, var(--bg) 55%);
      color: var(--text); display: flex; justify-content: center; padding: 36px 16px;
    }
    main { width: 100%; max-width: 760px; display: grid; gap: 16px; }
    header { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px; }
    h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
    .links a { color: var(--accent); text-decoration: none; font-size: 13px; margin-left: 12px; }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 14px;
      padding: 18px; box-shadow: 0 12px 32px rgba(0,0,0,0.28);
    }
    form { display: flex; gap: 8px; flex-wrap: wrap; }
    input, select, button {
      background: #0b1220; color: var(--text); border: 1px solid var(--border);
      border-radius: 9px; padding: 10px 12px; font-size: 14px;
    }
    input[name="ip"] { flex: 1 1 210px; }
    input[name="key"] { flex: 0 1 160px; }
    button { background: var(--accent); color: #051320; font-weight: 600; border: 0; cursor: pointer; }
    button:hover { opacity: 0.92; }
    .chips { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
    .chip {
      font-size: 12px; padding: 4px 10px; border-radius: 999px;
      border: 1px solid var(--border); color: var(--muted); cursor: pointer;
    }
    .chip.active { color: var(--good); border-color: rgba(34,197,94,0.45); }
    pre {
      margin: 14px 0 0; padding: 14px; border-radius: 10px; background: #070b14;
      border: 1px solid #1b273e; overflow-x: auto; font-size: 13px; line-height: 1.5;
    }
    .meta { color: var(--muted); font-size: 13px; margin-top: 8px; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>ipweave</h1>
        <div class="meta">Offline ip2region + MMDB + Live ASN GeoIP Gateway</div>
      </div>
      <div class="links">
        <a href="/healthz" target="_blank">/healthz</a>
        <a href="/readyz" target="_blank">/readyz</a>
        <a href="/metrics" target="_blank">/metrics</a>
        <a href="/openapi.json" target="_blank">/openapi.json</a>
      </div>
    </header>

    <section class="card">
      <form id="lookupForm">
        <input name="ip" placeholder="IPv4 / IPv6 (empty = self IP)" />
        <select name="provider">
          <option value="auto">provider: auto</option>
          <option value="ip2region">provider: ip2region</option>
          <option value="mmdb">provider: mmdb</option>
          <option value="enrich">provider: enrich</option>
          <option value="fallback">provider: fallback</option>
          <option value="ipsb">provider: ipsb</option>
          <option value="ipwhois">provider: ipwhois</option>
          <option value="cached">provider: cached</option>
        </select>
        <select name="lang">
          <option value="auto">lang: auto</option>
          <option value="zh">lang: zh</option>
          <option value="en">lang: en</option>
        </select>
        <input name="key" type="password" placeholder="API Key (optional)" />
        <button type="submit">Lookup</button>
      </form>
      <div class="chips" id="samples">
        <span class="chip" data-ip="">Self</span>
        <span class="chip" data-ip="223.5.5.5">223.5.5.5</span>
        <span class="chip" data-ip="8.8.8.8">8.8.8.8</span>
        <span class="chip" data-ip="1.1.1.1">1.1.1.1</span>
        <span class="chip" data-ip="2001:4860:4860::8888">2001:4860:4860::8888</span>
      </div>
      <div class="meta" id="summary">Loading self IP...</div>
      <pre id="output">{}</pre>
    </section>
  </main>

  <script>
    const form = document.getElementById('lookupForm');
    const out = document.getElementById('output');
    const summaryEl = document.getElementById('summary');

    async function runLookup() {
      const fd = new FormData(form);
      const ip = String(fd.get('ip') || '').trim();
      const provider = String(fd.get('provider') || 'auto');
      const lang = String(fd.get('lang') || 'auto');
      const apiKey = String(fd.get('key') || '').trim();
      const params = new URLSearchParams({ provider, lang });
      if (ip) params.set('ip', ip);
      const endpoint = ip ? '/ip/v1/lookup?' + params : '/ip/v1/self?' + params;
      const headers = apiKey ? { 'X-API-Key': apiKey } : {};

      summaryEl.textContent = 'Querying ' + endpoint + ' ...';
      try {
        const t0 = performance.now();
        const res = await fetch(endpoint, { headers });
        const ms = (performance.now() - t0).toFixed(1);
        const json = await res.json();
        out.textContent = JSON.stringify(json, null, 2);
        if (json.success && json.data) {
          const d = json.data;
          summaryEl.textContent = d.ip + ' · ' + (d.summary || d.location || '-') +
            ' · usage=' + d.usageType + ' · source=' + d.source + ' (' + ms + ' ms)';
        } else {
          summaryEl.textContent = 'HTTP ' + res.status + ' · ' + (json.message || 'error');
        }
      } catch (err) {
        summaryEl.textContent = 'Request failed: ' + err.message;
      }
    }

    form.addEventListener('submit', e => {
      e.preventDefault();
      runLookup();
    });
    document.getElementById('samples').addEventListener('click', e => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      form.elements.ip.value = chip.dataset.ip || '';
      runLookup();
    });
    runLookup();
  </script>
</body>
</html>
`;
