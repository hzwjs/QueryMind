import { Check, Copy, Download } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";

export type TableData = { headers: string[]; rows: string[][] };

type Props = {
  title?: string;
  data?: TableData;
  tableRef?: RefObject<HTMLTableElement | null>;
};

function readTable(table: HTMLTableElement): TableData {
  const headers = Array.from(table.tHead?.rows[0]?.cells ?? [], (cell) => cell.innerText.trim());
  const rows = Array.from(table.tBodies[0]?.rows ?? [], (row) =>
    Array.from(row.cells, (cell) => cell.innerText.trim()),
  );
  return { headers, rows };
}

function readData(data: TableData | undefined, tableRef: RefObject<HTMLTableElement | null> | undefined) {
  return data ?? (tableRef?.current ? readTable(tableRef.current) : { headers: [], rows: [] });
}

function tabSeparated({ headers, rows }: TableData) {
  return [headers, ...rows].map((row) => row.join("\t")).join("\n");
}

function csvCell(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

function csv({ headers, rows }: TableData) {
  return [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

function filename(title: string | undefined) {
  const base = (title || "querymind-table").trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .slice(0, 80);
  return `${base || "querymind-table"}.csv`;
}

export function TableActions({ title, data, tableRef }: Props) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(""), 2200);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(tabSeparated(readData(data, tableRef)));
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败，请选择文本复制");
    }
  }

  function exportCsv() {
    const content = `\uFEFF${csv(readData(data, tableRef))}`;
    const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename(title);
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    setFeedback("已导出");
  }

  return <div className="table-actions" data-copy-exclude role="toolbar" aria-label="表格操作">
    <button className="text-action" type="button" onClick={copy} aria-label="复制表格" title="复制表格">
      {feedback === "已复制" ? <Check aria-hidden /> : <Copy aria-hidden />}<span>复制</span>
    </button>
    <button className="text-action" type="button" onClick={exportCsv} aria-label="导出 CSV" title="导出 CSV">
      <Download aria-hidden /><span>导出</span>
    </button>
    <span className="table-action-feedback" role="status" aria-live="polite">{feedback}</span>
  </div>;
}
