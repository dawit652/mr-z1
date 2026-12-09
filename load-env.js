// Loads KEY=VALUE settings from proxy.env (or the file named by PROXY_ENV_FILE) into process.env.
// Real environment variables win. Imported first by start.js, proxy.js and test.js.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = process.env.PROXY_ENV_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), 'proxy.env');

if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!match || process.env[match[1]] !== undefined) continue;
        const quoted = match[2].match(/^(['"])(.*)\1$/);
        process.env[match[1]] = quoted ? quoted[2] : match[2].replace(/\s+#.*$/, ''); // drop trailing "# comment"
    }
}
