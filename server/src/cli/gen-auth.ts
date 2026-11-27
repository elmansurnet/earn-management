import { pathToFileURL } from 'node:url';
import { hashPassword } from '../auth/password.js';
import { generateTotpSecret, totpUri } from '../auth/totp.js';

export interface GeneratedAuth {
  passwordHash: string;
  totpSecret: string;
  otpauthUri: string;
}

/** Hashes the password (scrypt) and creates a fresh TOTP secret + otpauth:// URI. */
export async function generateAuth(password: string, account = 'admin', issuer = 'EarnApp Management'): Promise<GeneratedAuth> {
  if (password.length < 12) throw new Error('password must be at least 12 characters');
  const totpSecret = generateTotpSecret();
  return { passwordHash: await hashPassword(password), totpSecret, otpauthUri: totpUri(totpSecret, account, issuer) };
}

/** Reads one line from stdin; hides the typed characters when stdin is a TTY. */
function prompt(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    stderr.write(question);
    let buf = '';
    const done = (v: string) => {
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stderr.write('\n');
      resolve(v);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\u0003') { if (stdin.isTTY) stdin.setRawMode(false); reject(new Error('aborted')); return; }
        if (ch === '\r' || ch === '\n') { done(buf); return; }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1); else buf += ch;
      }
    };
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    stdin.once('end', () => done(buf));
  });
}

async function main(): Promise<void> {
  const password = await prompt('Admin password (min 12 chars, hidden): ');
  const g = await generateAuth(password);
  process.stdout.write(`ADMIN_PASSWORD_HASH=${g.passwordHash}\nTOTP_SECRET=${g.totpSecret}\n`);
  process.stderr.write(`\nScan this otpauth URI in your authenticator app (do not save it):\n${g.otpauthUri}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`gen-auth: ${(e as Error).message}`); process.exit(1); });
}
