import { execSync } from 'child_process';
import fs from 'fs';

const files = execSync('git ls-files', { encoding: 'utf8' }).trim().split('\n');
const patterns = [
  { name: 'Supabase Service Role Key', regex: /supabase_service_role|service_role_key/i },
  { name: 'JWT Secret / Token', regex: /eyJ[a-zA-Z0-9_-]{25,}\.eyJ[a-zA-Z0-9_-]{25,}/ },
  { name: 'Supabase Token', regex: /sbp_[a-zA-Z0-9]{20,}/ },
  { name: 'Stripe Secret Key', regex: /sk_live_[a-zA-Z0-9]{20,}/ },
  { name: 'Hardcoded Password', regex: /password\s*[:=]\s*["'][a-zA-Z0-9!@#$%^*]{8,}["']/i }
];

let leakCount = 0;
files.forEach(f => {
  if (fs.existsSync(f) && !f.endsWith('.png') && !f.endsWith('.jpg') && !f.endsWith('.svg') && !f.endsWith('.ico')) {
    const content = fs.readFileSync(f, 'utf8');
    patterns.forEach(p => {
      if (p.regex.test(content)) {
        console.log(`POTENTIAL LEAK [${p.name}] in file: ${f}`);
        leakCount++;
      }
    });
  }
});

console.log(`Scan completed. Total tracked files scanned: ${files.length}. Suspicious findings: ${leakCount}`);
