#!/usr/bin/env bun
// Rebuild a fresh server's session logs and records from the R2 archive.
// Run with the backend's environment BEFORE starting the backend on a new host:
//   set -a; . /etc/wozway-preview/backend.env; set +a; bun tools/r2-restore.ts --dry-run
//   ... then the same without --dry-run. Pass --boot (used by rig-boot.sh) to skip historical
//   session logs and restore only state JSONs, recording receipts, and diagnostics (~2 s at boot).
// Never overwrites a local file that differs from the archive, and deletes nothing.
import { r2FromEnv } from '../r2-archive';
import { StateBackup, backupRootsFromEnv } from '../r2-backup';

const flags = process.argv.slice(2);
const allowed = new Set(['--dry-run', '--boot', '--logs']);
if (flags.some(f => !allowed.has(f))) { console.error('Usage: bun tools/r2-restore.ts [--dry-run] [--boot|--logs]'); process.exit(64); }
const dryRun = flags.includes('--dry-run');
const logs = flags.includes('--boot') && !flags.includes('--logs') ? 'diagnostics' : 'all';
const archive = r2FromEnv(Bun.env);
if (!archive) { console.error('R2_ARCHIVE_URL, R2_ARCHIVE_TOKEN and R2_ARCHIVE_STATE are required'); process.exit(64); }
const roots = backupRootsFromEnv(Bun.env);
const report = await new StateBackup(archive, roots, Bun.env.R2_ARCHIVE_STATE!).restore({ dryRun, logs });
const list = (title: string, items: string[]) => {
    console.log(`${title}: ${items.length}`);
    for (const item of items.slice(0, 50)) console.log(`  ${item}`);
    if (items.length > 50) console.log(`  … ${items.length - 50} more`);
};
console.log(dryRun ? 'DRY RUN — nothing written.' : 'Restore complete.');
console.log(`Targets: recordings=${roots.recordings} previews=${roots.previews} masters=${roots.masters}`);
list(dryRun ? 'Would restore' : 'Restored', report.restored);
list('Already present and identical', report.unchanged);
list('CONFLICT — local file differs, left untouched', report.conflicts);
list('Incomplete in the archive', report.incomplete);
console.log(`${dryRun ? 'Archived recordings to re-register' : 'Archived recordings re-registered'}: ${report.adopted}`);
if (report.conflicts.length || report.incomplete.length) process.exitCode = 2;
