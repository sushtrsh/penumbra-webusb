/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * Unit tests for scatter XML filtering using the real MT6789 scatter file.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { filterScatterXml } from '../www/src/scatter-filter.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scatter = readFileSync(join(root, 'MT6789_Android_scatter.xml'), 'utf8');

const blockCount = (xml: string): number =>
    (xml.match(/<partition_index\b/g) ?? []).length;

const nameCount = (xml: string, name: string): number =>
    (xml.match(new RegExp(`<partition_name>[\\s\\S]*?${name}[\\s\\S]*?<\\/partition_name>`, 'g')) ?? []).length;

let failures = 0;
const ok = (cond: boolean, label: string): void => {
    if (cond) console.log(`  PASS  ${label}`);
    else { failures += 1; console.log(`  FAIL  ${label}`); }
};

console.log('filterScatterXml with MT6789_Android_scatter.xml');

// vendor_boot_a only: preloader must be gone, storage structure preserved.
const vb = filterScatterXml(scatter, new Set(['vendor_boot_a']));
ok(blockCount(vb) === 2, `vendor_boot_a keeps only its 2 blocks (EMMC+UFS), got ${blockCount(vb)}`);
ok(!vb.includes('preloader'), 'preloader partition blocks removed');
ok(!vb.includes('preloader_x6885_h8923.bin'), 'preloader image path removed');
ok(vb.includes('<storage_type name="EMMC">') && vb.includes('<storage_type name="UFS">'), 'storage_type structure preserved');
ok(vb.includes('<general name="MTK_PLATFORM_CFG">'), 'platform config preserved');
ok(vb.trimStart().startsWith('<?xml'), 'XML declaration preserved');
ok(vb.trimEnd().endsWith('</root>'), 'root element preserved');

// preloader + preloader_backup share one image; both storage blocks kept.
const pl = filterScatterXml(scatter, new Set(['preloader', 'preloader_backup']));
ok(blockCount(pl) === 4, `preloader/preloader_backup keeps 4 blocks, got ${blockCount(pl)}`);
ok(pl.includes('preloader_x6885_h8923.bin'), 'shared preloader image path still present');
ok(!pl.includes('vendor_boot'), 'vendor_boot removed');

// A/B shared-file case: boot_a and boot_b (both storage blocks).
const boot = filterScatterXml(scatter, new Set(['boot_a', 'boot_b']));
ok(blockCount(boot) === 4, `boot_a/boot_b keeps 4 blocks, got ${blockCount(boot)}`);
ok(nameCount(boot, 'boot_a') === 2 && nameCount(boot, 'boot_b') === 2, 'both A/B entries kept');

// Empty selection drops every partition block but keeps the shell.
const none = filterScatterXml(scatter, new Set());
ok(blockCount(none) === 0, 'empty selection removes all blocks');
ok(none.includes('<storage_type name="EMMC">'), 'shell survives empty selection');

console.log(failures === 0 ? 'SCATTER FILTER XML: ALL PASS' : `SCATTER FILTER XML: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
