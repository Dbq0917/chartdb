import React from 'react';
import { FileWarning } from 'lucide-react';
import { ScrollArea } from '@/components/scroll-area/scroll-area';
import type { SQLSkippedStatement } from '@/lib/data/sql-import/common';

interface SqlDeadLetterListProps {
    items: SQLSkippedStatement[];
}

const KIND_LABELS: Record<string, string> = {
    trigger: 'Trigger',
    function: 'Function',
    procedure: 'Procedure',
    event: 'Event',
    policy: 'Policy',
    extension: 'Extension',
    type: 'Type',
};

const kindLabel = (kind: string): string =>
    KIND_LABELS[kind] ?? kind.charAt(0).toUpperCase() + kind.slice(1);

/**
 * Dead-letter manifest for SQL import: every statement that was parsed from
 * the dump but not modelled in the diagram (skipped triggers/functions/...)
 * is listed here with its full original body and exact count.
 */
export const SqlDeadLetterList: React.FC<SqlDeadLetterListProps> = ({
    items,
}) => {
    if (items.length === 0) {
        return null;
    }

    return (
        <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950">
            <div className="flex items-start gap-2 p-3 pb-2 text-amber-800 dark:text-amber-200">
                <FileWarning className="mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1 text-sm">
                    <div className="font-medium">
                        Skipped statements ({items.length})
                    </div>
                    <div className="mt-0.5 text-xs text-amber-700 dark:text-amber-300">
                        These statements are not part of the diagram. Their full
                        bodies are kept below as a dead-letter list.
                    </div>
                </div>
            </div>
            <ScrollArea className="h-fit max-h-56 border-t border-amber-200 dark:border-amber-800">
                <div className="divide-y divide-amber-200 dark:divide-amber-800">
                    {items.map((item, index) => (
                        <div
                            key={`${item.normalizedBody}-${index}`}
                            className="p-3"
                        >
                            <div className="mb-1 flex flex-wrap items-center gap-2">
                                <span className="rounded bg-amber-200/70 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-900 dark:bg-amber-900/60 dark:text-amber-100">
                                    {kindLabel(item.kind)}
                                </span>
                                {item.name ? (
                                    <span className="truncate font-mono text-xs font-medium text-amber-900 dark:text-amber-100">
                                        {item.name}
                                    </span>
                                ) : null}
                                {item.startLine !== undefined &&
                                item.endLine !== undefined ? (
                                    <span className="ml-auto shrink-0 text-[10px] text-amber-700/80 dark:text-amber-300/80">
                                        lines {item.startLine}
                                        {item.endLine !== item.startLine
                                            ? `-${item.endLine}`
                                            : ''}
                                    </span>
                                ) : null}
                                {(item.occurrences ?? 1) > 1 ? (
                                    <span className="shrink-0 rounded bg-amber-200/70 px-1.5 py-0.5 text-[10px] text-amber-900 dark:bg-amber-900/60 dark:text-amber-100">
                                        ×{item.occurrences} occurrences
                                    </span>
                                ) : null}
                            </div>
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-white/70 p-2 font-mono text-[11px] leading-relaxed text-amber-950 dark:bg-black/20 dark:text-amber-50">
                                {item.sql}
                            </pre>
                            <div className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                                {item.reason}
                            </div>
                        </div>
                    ))}
                </div>
            </ScrollArea>
        </div>
    );
};
