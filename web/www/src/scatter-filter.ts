/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * Scatter XML partition filtering for WebUSB flashing.
 */

/**
 * Return a copy of a MediaTek scatter XML containing only the selected
 * partition_index elements. All other XML structure is preserved.
 *
 * The XML is treated as text so the same scatter formatting is sent to the
 * core flash path. Each partition block includes its file_name, storage
 * metadata, size and address.
 */
export function filterScatterXml(
    xml: string,
    selectedPartitions: ReadonlySet<string>,
    storageType?: string,
    imageOverrides: ReadonlyMap<string, string> = new Map(),
): string {
    let output = '';
    let cursor = 0;

    const pattern = /<partition_index\b[^>]*>[\s\S]*?<\/partition_index>/gi;
    for (const match of xml.matchAll(pattern)) {
        const block = match[0];
        const start = match.index ?? 0;
        const end = start + block.length;
        const partitionName = /<partition_name(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/partition_name>/i.exec(block)?.[1]?.trim();

        output += xml.slice(cursor, start);
        const before = xml.slice(0, start);
        const storageMatches = [...before.matchAll(/<storage_type\s+name="([^"]+)"\s*>/gi)];
        const blockStorage = storageMatches.at(-1)?.[1]?.toUpperCase();
        const storageMatchesSelected = !storageType || blockStorage === storageType.toUpperCase();
        if (partitionName && selectedPartitions.has(partitionName) && storageMatchesSelected) {
            const override = imageOverrides.get(partitionName);
            output += override
                ? block.replace(/(<file_name>)[\s\S]*?(<\/file_name>)/i, `$1${override}$2`)
                    .replace(/(<is_download>)[\s\S]*?(<\/is_download>)/i, '$1true$2')
                : block;
        }
        cursor = end;
    }

    output += xml.slice(cursor);
    return output;
}
