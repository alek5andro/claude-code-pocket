// Sends a file from this computer to the web page and prints a download link (it opens only after sign-in).
// Usage: node send-file.js "/path/to/report.xlsx"
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Firestore } = require('@google-cloud/firestore');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const db = new Firestore({
  projectId: cfg.projectId,
  databaseId: cfg.databaseId || '(default)',
  keyFilename: path.resolve(__dirname, cfg.serviceAccount || 'service-account.json'),
});
const MIME = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4',
  '.csv': 'text/csv', '.txt': 'text/plain', '.zip': 'application/zip',
};

(async () => {
  const f = process.argv[2];
  if (!f) throw new Error('Usage: node send-file.js <file>');
  const data = fs.readFileSync(f), C = 600 * 1024;
  if (!data.length || data.length > 20 * 1048576) throw new Error('The file must be between 1 byte and 20 MB.');
  const id = crypto.randomBytes(10).toString('hex'), chunks = Math.ceil(data.length / C);
  for (let i = 0; i < chunks; i++) await db.doc(`downloadChunks/${id}_${i}`).set({ data: data.subarray(i * C, (i + 1) * C).toString('base64') });
  await db.doc('downloads/' + id).set({ name: path.basename(f), mime: MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', size: data.length, chunks, createdAt: Date.now() });
  console.log(`${(cfg.webUrl || '').replace(/\/$/, '')}/?dl=${id}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
