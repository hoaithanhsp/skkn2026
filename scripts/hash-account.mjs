// Tạo mã băm tài khoản để thêm vào data/accounts.ts (không lưu email/mật khẩu dạng chữ trong mã nguồn).
// Cách dùng:  node scripts/hash-account.mjs <tên đăng nhập> <mật khẩu>
// Phải dùng cùng công thức với services/auth.ts → hashCredentials().
import { createHash } from 'node:crypto';

const ACCOUNT_HASH_SALT = 'skkn2026:account:v1';

const [, , username, password] = process.argv;
if (!username || password === undefined) {
  console.error('Cách dùng: node scripts/hash-account.mjs <tên đăng nhập> <mật khẩu>');
  process.exit(1);
}

const hash = createHash('sha256')
  .update(`${ACCOUNT_HASH_SALT}\n${username.trim().toLowerCase()}\n${password}`, 'utf8')
  .digest('hex');

console.log(`    '${hash}',`);
