// Usage: node scripts/rotate-password.js owner@yourtenant.com
// Prompts for a new password, hashes it, and prints the SQL to run in Neon.
import readline from 'readline/promises';
import bcrypt from 'bcryptjs';

const userEmail = process.argv[2];
if (!userEmail) {
  console.error('Usage: node scripts/rotate-password.js <email>');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const plainPassword = (await rl.question(`New password for ${userEmail}: `)).trim();
rl.close();

if (plainPassword.length < 10) {
  console.error('Password too short. Use at least 10 characters.');
  process.exit(1);
}

const passwordHash = await bcrypt.hash(plainPassword, 10);

console.log(`\nRun in Neon SQL editor:\n`);
console.log(`UPDATE users SET password_hash = '${passwordHash}' WHERE email = '${userEmail}';\n`);